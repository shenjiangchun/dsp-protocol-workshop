/**
 * MySQL 存储的契约测试：规则与内存实现一致，另外覆盖多节点读缓存、并发激活与“重启后仍在”。
 * 设了 DSP_MYSQL_URL 才跑（本机验证时用一个私有的 MySQL 实例），没设整组跳过并在报告里写明原因。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { createCompiler } from "../src/adapters/compiler.ts";
import { DEMO_ENV, DEMO_OWNER, createDemoToolPorts } from "../src/adapters/demo.ts";
import { createFakeRuntimePorts } from "../src/platform/local/memory-ports.ts";
import { createMySqlStores, dspDdl, supportsFractionalSeconds } from "../src/platform/mysql/index.ts";
import { createMySqlScheduleLease } from "../src/platform/mysql/lease-store.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { serviceDetail } from "../src/adapters/console/services.ts";
import { OWNER } from "../src/adapters/console/seed.ts";
import type { MySqlStores } from "../src/platform/mysql/index.ts";
import { createMySqlMonitorStore } from "../src/platform/mysql/monitor-store.ts";
import { createMySqlRegistryStore } from "../src/platform/mysql/registry-store.ts";
import { createRecorder } from "../src/monitor/recorder.ts";
import { SESSION_COOKIE } from "../src/platform/local/memory-ports.ts";
import { hashText } from "../src/runtime-contract.ts";
import type { CallRecord } from "../src/runtime-contract.ts";
import type { ServiceRecord, VersionRecord } from "../src/registry/types.ts";
import { createRuntime } from "../src/adapters/runtime.ts";
import type { Runtime } from "../src/adapters/runtime.ts";

const URL_ = process.env.DSP_MYSQL_URL;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const skip = URL_ === undefined ? "没有设 DSP_MYSQL_URL：跳过 MySQL 契约测试" : false;
const compiler = createCompiler(DEMO_ENV);
const compile = (xml: string): ReturnType<typeof compiler.compile> => compiler.compile(xml);
const XML = readFileSync(new URL("fixtures/protocols/01-json-api.dsp.xml", import.meta.url), "utf8");
const AT = "2026-12-27T00:00:00.000Z";

const service = (id: string, over: Partial<ServiceRecord> = {}): ServiceRecord => ({ id, name: `服务 ${id}`, ownerId: "alice", enabled: false, alias: {}, revision: 0, createdAt: AT, updatedAt: AT, ...over });
const version = (serviceId: string, n: number, over: Partial<VersionRecord> = {}): VersionRecord => ({
  serviceId, version: n, xml: XML, contentHash: hashText(XML), state: "draft", activatable: true, issues: [], createdBy: "alice", createdAt: AT, ...over,
});
const call = (runId: string, startedAt: string, over: Partial<CallRecord> = {}): CallRecord => ({
  runId, serviceId: "s", version: 1, trigger: "api", callerId: "alice", status: "ok", startedAt, endedAt: startedAt, elapsedMs: 12,
  steps: { a: { status: "ok", rows: 2, truncated: false, elapsedMs: 3, attempts: 1 } }, dbCalls: 1, httpCalls: 0, ...over,
});

describe("MySQL 存储", { skip }, () => {
  let stores: MySqlStores;

  before(async () => {
    if (URL_ === undefined) return;
    stores = await createMySqlStores({ url: URL_, compile, cacheTtlMs: 0 });
  });
  after(async () => {
    await stores?.close();
  });
  beforeEach(async () => {
    for (const table of Object.values(stores.tables)) await stores.db.query(`DELETE FROM ${table}`);
  });

  test("建表语句可以重复执行；时间列按数据库版本决定带不带小数秒", async () => {
    const fractional = supportsFractionalSeconds(stores.version);
    for (const statement of dspDdl(stores.tables, { fractional })) await stores.db.query(statement);
    // 同一个实例上可能还有别的库建了同名的表，只看当前库
    const columns = (await stores.db.query(`SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'created_at'`, [stores.tables.service])).rows;
    assert.equal(columns.length, 1);
    // 5.5 的 information_schema 没有 DATETIME_PRECISION，按类型文本判断
    assert.equal(String(columns[0]?.type).includes("(3)"), fractional);
  });

  test("服务：新建、重复新建返回 false、修订号条件写入", async () => {
    const store = stores.registryStore;
    assert.equal(await store.putService(service("a"), 0), true);
    assert.equal(await store.putService(service("a"), 0), false, "已经有这个服务");
    const first = await store.getService("a");
    assert.equal(first?.revision, 1);
    assert.deepEqual(first?.alias, {});
    await assert.rejects(store.putService(service("a", { revision: 7 }), 1), /修订号 7 与条件写入的期望修订号 1 不一致/);
    await assert.rejects(store.putService({ ...service("a", { revision: 5 }) }, 1), /修订号 5 与条件写入的期望修订号 1 不一致/);
    assert.equal(await store.putService(service("a", { revision: 1, enabled: true, activeVersion: 3, alias: { stable: 3 } }), 1), true);
    const second = await store.getService("a");
    assert.equal(second?.revision, 2);
    assert.equal(second?.enabled, true);
    assert.equal(second?.activeVersion, 3);
    assert.deepEqual(second?.alias, { stable: 3 });
    // 用过期的修订号写：不生效，记录不变
    assert.equal(await store.putService(service("a", { revision: 1, enabled: false }), 1), false);
    assert.equal((await store.getService("a"))?.enabled, true);
    assert.equal((await store.listServices()).length, 1);
  });

  test("版本：版本号只增、草稿可覆盖、激活过不可变、同一时间只有一个生效版本", async () => {
    const store = stores.registryStore;
    await assert.rejects(store.putVersion(version("none", 1)), { code: "NOT_FOUND" });
    await store.putService(service("v"), 0);
    await store.putVersion(version("v", 1));
    await store.putVersion(version("v", 3));
    await assert.rejects(store.putVersion(version("v", 2)), /版本号只能递增/);
    await store.putVersion(version("v", 4));
    await store.putVersion(version("v", 3));
    await assert.rejects(store.putVersion(version("v", 3, { state: "retired" })), /从未激活过/);
    await store.putVersion(version("v", 3));
    assert.equal((await store.getVersion("v", 3))?.state, "draft", "草稿可以被覆盖");
    await assert.rejects(store.putVersion(version("v", 5, { state: "active" })), /必须是草稿/);
    await store.putVersion(version("v", 3, { state: "active" }));
    await assert.rejects(store.putVersion(version("v", 3, { state: "active", activatable: false })), /内容不可变/);
    await assert.rejects(store.putVersion(version("v", 3, { state: "draft" })), /不能改回草稿/);
    await assert.rejects(store.putVersion(version("v", 4, { state: "active" })), /已有生效版本 3/, "v3 还生效时 v4 不能激活");
    await store.putVersion(version("v", 3, { state: "retired" }));
    await store.putVersion(version("v", 4, { state: "active", review: { reviewerId: "bob", contentHash: hashText(XML), at: AT } }));
    const list = await store.listVersions("v");
    assert.deepEqual(list.map((r) => [r.version, r.state]), [[1, "draft"], [3, "retired"], [4, "active"]]);
    assert.deepEqual((await store.getVersion("v", 4))?.review, { reviewerId: "bob", contentHash: hashText(XML), at: AT });
  });

  test("读出的版本带重新编译的计划，编译有问题时没有计划", async () => {
    const store = stores.registryStore;
    await store.putService(service("p"), 0);
    await store.putVersion(version("p", 1));
    await store.putVersion(version("p", 2, { xml: "<protocol", contentHash: hashText("<protocol"), activatable: false, issues: [{ code: "XML_PARSE", message: "语法错误" }] }));
    const good = await store.getVersion("p", 1);
    assert.ok(good?.plan !== undefined);
    assert.ok(good.plan.stepIndex.summary !== undefined, "计划是按协议重新编译出来的");
    assert.equal(good.xml, XML);
    const bad = await store.getVersion("p", 2);
    assert.equal(bad?.plan, undefined);
    assert.deepEqual(bad?.issues, [{ code: "XML_PARSE", message: "语法错误" }]);
  });

  test("事务：读得到本事务刚写的，抛错整体回滚", async () => {
    const store = stores.registryStore;
    await assert.rejects(
      store.transaction(async () => {
        await store.putService(service("tx"), 0);
        assert.equal((await store.getService("tx"))?.revision, 1);
        await store.putVersion(version("tx", 1));
        assert.equal((await store.listVersions("tx")).length, 1);
        throw new Error("故意失败");
      }),
      /故意失败/,
    );
    assert.equal(await store.getService("tx"), undefined);
    assert.equal((await store.listVersions("tx")).length, 0);
    await store.transaction(async () => {
      await store.putService(service("tx"), 0);
      await store.putVersion(version("tx", 1));
      // 嵌套的事务沿用外层的事务
      await store.transaction(async () => store.putVersion(version("tx", 2)));
    });
    assert.equal((await store.listVersions("tx")).length, 2);
  });

  test("多节点读缓存：别的节点改了，过了有效期才读到；本节点自己写，立刻读到", async () => {
    let clock = 0;
    const slow = createMySqlRegistryStore({ db: stores.db, tables: stores.tables, compile, cacheTtlMs: 60_000, now: () => clock });
    const other = createMySqlRegistryStore({ db: stores.db, tables: stores.tables, compile, cacheTtlMs: 0 });
    await other.putService(service("c"), 0);
    assert.equal((await slow.getService("c"))?.enabled, false);
    await other.putService(service("c", { revision: 1, enabled: true }), 1);
    assert.equal((await slow.getService("c"))?.enabled, false, "读缓存里还是旧值");
    clock = 60_001;
    assert.equal((await slow.getService("c"))?.enabled, true, "过了有效期读到别的节点的修改");
    await slow.putService(service("mine"), 0);
    assert.equal((await slow.getService("mine"))?.revision, 1, "本节点自己写的立刻读到");
  });

  test("并发：两个事务同时激活同一个服务的两个版本，只有一个成功", async () => {
    const store = stores.registryStore;
    await store.putService(service("race"), 0);
    await store.putVersion(version("race", 1));
    await store.putVersion(version("race", 2));
    const results = await Promise.allSettled([store.putVersion(version("race", 1, { state: "active" })), store.putVersion(version("race", 2, { state: "active" }))]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected");
    assert.equal(rejected?.reason?.code, "CONFLICT");
    assert.equal((await store.listVersions("race")).filter((r) => r.state === "active").length, 1);
  });

  test("调用记录：追加、按条件查询、最新的在前、清理；只保留约定的字段", async () => {
    const store = stores.monitorStore;
    await store.append({ ...call("r1", "2026-12-27T01:00:00.250Z"), rawRows: [[1, 2]] } as CallRecord);
    await store.append(call("r2", "2026-12-27T02:00:00.000Z", { status: "error", errorCode: "CONFLICT", callerServiceId: "parent", cached: true }));
    await store.append(call("r3", "2026-12-27T03:00:00.500Z", { callerId: "bob" }));
    const all = await store.query({});
    assert.deepEqual(all.map((r) => r.runId), ["r3", "r2", "r1"]);
    assert.equal("rawRows" in (all[2] ?? {}), false, "多出来的字段（原始行）不会留下");
    assert.deepEqual(all[0]?.steps.a, { status: "ok", rows: 2, truncated: false, elapsedMs: 3, attempts: 1 });
    assert.deepEqual((await store.query({ status: "error" })).map((r) => [r.runId, r.errorCode, r.cached, r.callerServiceId]), [["r2", "CONFLICT", true, "parent"]]);
    assert.deepEqual((await store.query({ callerId: "bob" })).map((r) => r.runId), ["r3"]);
    assert.deepEqual((await store.query({ from: "2026-12-27T10:30:00+08:00" })).map((r) => r.runId), ["r3"], "带时区的下界（含）");
    assert.deepEqual((await store.query({ to: "2026-12-27T02:00:00.000Z" })).map((r) => r.runId), ["r1"], "上界（不含）");
    assert.deepEqual((await store.query({ from: "不是时间" })), []);
    assert.equal((await store.query({ limit: 2 })).length, 2);
    assert.equal(await store.purgeBefore("2026-12-27T02:00:00.000Z"), 1);
    assert.deepEqual((await store.query({})).map((r) => r.runId), ["r3", "r2"]);
  });

  test("审计：追加后最新的在前、按服务与类型过滤；写失败要能被调用方等到", async () => {
    const store = stores.monitorStore;
    await store.appendAudit({ type: "save", serviceId: "a", actorId: "alice", at: "2026-12-27T01:00:00.000Z" });
    await store.appendAudit({ type: "disable", serviceId: "b", actorId: "alice", at: "2026-12-27T02:00:00.000Z", version: 2, detail: { reason: "测试" } });
    await store.appendAudit({ type: "activate", serviceId: "a", actorId: "root", at: "2026-12-27T03:00:00.000Z" });
    assert.deepEqual((await store.listAudit({ serviceId: "a" })).map((e) => e.type), ["activate", "save"]);
    assert.deepEqual(await store.listAudit({ type: "disable" }), [{ type: "disable", serviceId: "b", actorId: "alice", at: "2026-12-27T02:00:00.000Z", version: 2, detail: { reason: "测试" } }]);
    assert.equal((await store.listAudit({ limit: 1 })).length, 1);
    const noTable = createMySqlMonitorStore({ db: stores.db, tables: { ...stores.tables, audit: "no_such_audit_table" } });
    await assert.rejects(async () => noTable.appendAudit({ type: "save", serviceId: "a", actorId: "alice", at: AT }), /存储读写失败/);
    assert.throws(() => store.appendAudit({ type: "save", serviceId: "a", actorId: "alice", at: "不是时间" }), /不是合法的时间/);
  });

  test("定时租约：同一次触发只有一个节点拿得到；过期之后才能被别的节点拿走", async () => {
    const lease = stores.scheduleLease;
    assert.equal(await lease.acquire("job@1", "a", 60_000), true);
    assert.equal(await lease.acquire("job@1", "b", 60_000), false, "已经被 a 拿走");
    assert.equal(await lease.acquire("job@1", "a-again", 60_000), false, "同一个节点再来一次也拿不到：每次触发带一个新的凭据");
    await sleep(5);
    assert.equal(await lease.acquire("job@1", "a", 60_000), false, "连凭据都一样也拿不到：过期时间对不上");
    assert.equal(await lease.acquire("job@2", "b", 60_000), true, "别的触发不受影响");
    const held = (await stores.db.query(`SELECT holder, expires_at_ms FROM ${stores.tables.lease} WHERE lease_key = ?`, ["job@1"])).rows[0];
    assert.equal(held?.holder, "a");
    assert.ok(typeof held?.expires_at_ms === "number" && held.expires_at_ms > Date.now());
    // 过期之后（时钟往前拨两分钟）
    const later = createMySqlScheduleLease({ db: stores.db, table: stores.tables.lease, now: () => Date.now() + 120_000 });
    assert.equal(await later.acquire("job@1", "c", 60_000), true, "过期了就能被拿走");
    assert.equal((await stores.db.query(`SELECT holder FROM ${stores.tables.lease} WHERE lease_key = ?`, ["job@1"])).rows[0]?.holder, "c");
    assert.equal(await lease.acquire("job@1", "a", 60_000), false, "c 的租约还没过期");
  });

  test("定时租约：八个节点同时抢同一次触发，只有一个拿得到", async () => {
    const outcomes = await Promise.all(Array.from({ length: 8 }, (_, index) => stores.scheduleLease.acquire("race@1", `node-${index}`, 60_000)));
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.equal((await stores.db.query(`SELECT COUNT(*) AS n FROM ${stores.tables.lease}`)).rows[0]?.n, 1);
  });

  test("控制台接上 MySQL：第一次启动种演示数据，重启之后服务都还在、不再种一遍，模板照样登记", async () => {
    if (URL_ === undefined) return;
    const first = await createConsoleState({ mysql: { url: URL_ }, history: false });
    const seeded = await first.runtime.registry.listServices();
    assert.equal(seeded.length, 5);
    assert.equal(first.storage, "mysql");
    await first.platform.close();
    // 重启：新的连接、新的缓存
    const second = await createConsoleState({ mysql: { url: URL_ }, history: false });
    try {
      const again = await second.runtime.registry.listServices();
      assert.deepEqual(again.map((service) => service.id).sort(), seeded.map((service) => service.id).sort());
      assert.equal(second.templates.size, 3, "规则版智能体要认得这些服务");
      const brief = await serviceDetail(second, OWNER, "sales.region.brief");
      assert.ok(brief !== undefined && brief.steps.length > 0, "生效版本的计划按协议重新编译出来了");
      assert.equal(brief?.expose.some((expose) => expose.kind === "schedule"), true);
      const summary = await serviceDetail(second, OWNER, "sales.region.summary");
      assert.equal(summary?.version, 2, "版本历史还在");
    } finally {
      await second.platform.close();
    }
  });

  test("运行期接上 MySQL：保存、激活、调用之后重开一份存储，服务、调用记录与审计都还在", async () => {
    const path = /<api\s+method="GET"\s+path="([^"]+)"/.exec(XML)?.[1] ?? "";
    assert.notEqual(path, "");
    const fake = createFakeRuntimePorts();
    const build = (s: MySqlStores): Runtime =>
      createRuntime({
        ports: {
          registryStore: s.registryStore, monitorStore: s.monitorStore, cache: fake.cache, rateLimiter: fake.rateLimiter, auth: fake.authenticator,
          artifacts: fake.artifacts, jobStore: fake.jobStore, scheduler: fake.scheduler, recorder: createRecorder({ store: s.monitorStore }), tools: createDemoToolPorts(),
        },
        compiler,
        policy: { anonymousAllowed: false },
      });
    const request = { method: "GET", path, query: {}, headers: {}, cookies: { [SESSION_COOKIE]: "demo-token" } };
    const first = build(stores);
    const saved = await first.save({ xml: XML, actor: DEMO_OWNER });
    assert.equal(saved.issues.length, 0);
    await first.activate(saved.serviceId, saved.version, DEMO_OWNER);
    assert.equal((await first.handle(request)).status, 200);
    await first.recorder.flush();
    assert.equal((await first.calls()).length, 1);
    assert.deepEqual((await first.audit()).map((e) => e.type), ["activate", "save"]);

    // 重开：新的存储实例、新的进程内缓存，库里有什么就读到什么
    const reopened = await createMySqlStores({ url: URL_ ?? "", compile, cacheTtlMs: 0 });
    try {
      const second = build(reopened);
      const active = await second.registry.resolveActive(saved.serviceId);
      assert.equal(active.version.version, saved.version);
      assert.ok(active.plan !== undefined, "重开之后计划按协议重新编译出来");
      assert.equal((await second.handle(request)).status, 200);
      await second.recorder.flush();
      assert.equal((await second.calls()).length, 2, "调用记录是追加的");
      assert.deepEqual((await second.audit()).map((e) => e.type), ["activate", "save"], "审计事件只追加，不重复");
      const now = Date.now();
      assert.equal((await second.stats({ from: new Date(now - 3_600_000).toISOString(), to: new Date(now + 3_600_000).toISOString() })).calls, 2);
    } finally {
      await reopened.close();
    }
  });
});
