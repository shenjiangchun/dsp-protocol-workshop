import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ScheduledJob, SchedulerPort } from "../src/platform/ports.ts";
import type { Plan } from "../src/protocol/plan.ts";
import { Registry } from "../src/registry/registry.ts";
import { createMemoryRegistryStore } from "../src/registry/store.ts";
import type { AuditSink as RegistryAuditSink } from "../src/registry/types.ts";
import { hashText } from "../src/runtime-contract.ts";
import type { TestRunner } from "../src/runtime-contract.ts";
import {
  ADMIN,
  ALICE,
  BOB,
  REVIEWER,
  FakeCompiler,
  api,
  expectDspError,
  makeFacts,
  makeParam,
  makePlan,
  makeStep,
  mcp,
  xmlOf,
} from "./runtime-helpers.ts";

interface HarnessOptions {
  runTests?: TestRunner;
  sandboxVerified?: boolean;
  audit?: RegistryAuditSink;
  schedule?: { port: SchedulerPort; buildJob: (info: { expose: { cron: string; tz: string } }) => ScheduledJob };
  /** 候选覆盖（决策 D173）：依赖候选预跑用；测试里传假实现记录调用。 */
  catalog?: { setCandidate(serviceId: string, plan: Plan, version: number): void; clearCandidate(serviceId: string): void };
}

/** 默认的跑用例：记录跑过的计划，全部通过。 */
function harness(options: HarnessOptions = {}) {
  const store = createMemoryRegistryStore();
  const compiler = new FakeCompiler();
  const tested: Plan[] = [];
  const runTests: TestRunner =
    options.runTests ??
    (async (plan) => {
      tested.push(plan);
      return { ok: true, results: plan.tests.map((testCase) => ({ name: testCase.name, ok: true })) };
    });
  const registry = new Registry({
    store,
    compiler,
    runTests,
    sandboxVerified: options.sandboxVerified,
    audit: options.audit,
    schedule: options.schedule,
    catalog: options.catalog,
    now: () => new Date("2026-12-26T01:00:00.000Z"),
  });
  return { store, compiler, registry, tested };
}

function recordingScheduler() {
  const jobs = new Map<string, ScheduledJob>();
  const port: SchedulerPort = {
    schedule: (job) => void jobs.set(job.id, job),
    cancel: (id) => void jobs.delete(id),
  };
  const buildJob = (info: { expose: { cron: string; tz: string } }): ScheduledJob => ({
    id: "这个标识会被注册表改写",
    cron: info.expose.cron,
    tz: info.expose.tz,
    fire: () => undefined,
  });
  return { jobs, schedule: { port, buildJob } };
}

const months = () => makeParam("months", "integer", { defaultValue: "12", range: "1,24" });
const items = () => ({ name: "items", from: "rows" as const, as: "inline" as const });

/** 服务 a 的第一版。 */
const planA1 = (): Plan =>
  makePlan({ protocolId: "a", inputs: [months()], outputs: [items()], expose: [api("/v1/a")] });

/** 与第一版兼容的第二版：多了一个步骤，入参与输出不变。 */
const planA2 = (): Plan =>
  makePlan({
    protocolId: "a",
    inputs: [months()],
    nodes: [makeStep("rows"), makeStep("extra", "expr")],
    outputs: [items()],
    expose: [api("/v1/a")],
  });

/** 与第一版不兼容的第二版：去掉了入参 months，新增必填入参 bizDate。 */
const planABreaking = (): Plan =>
  makePlan({ protocolId: "a", inputs: [makeParam("bizDate", "date", { required: true })], outputs: [items()], expose: [api("/v1/a")] });

/** 依赖 a 的服务 b：经别名 stable 调用。 */
const planB1 = (): Plan =>
  makePlan({
    protocolId: "b",
    nodes: [makeStep("base", "protocol", { body: { kind: "protocol", call: { id: "a", alias: "stable" }, renderArgs: () => ({}) } })],
    outputs: [{ name: "items", from: "base", as: "inline" }],
    expose: [api("/v1/b"), mcp("b_items")],
  });

/** 保存并激活服务 a 的第一版，负责人是 alice。 */
async function activateA1(h: ReturnType<typeof harness>): Promise<void> {
  h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
  await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
  await h.registry.activate("a", 1, ALICE);
}

const states = async (h: ReturnType<typeof harness>, serviceId: string): Promise<Array<[number, string]>> =>
  (await h.registry.listVersions(serviceId)).map((v) => [v.version, v.state]);

describe("注册表：保存", () => {
  test("第一次保存创建服务记录：负责人是保存人，版本 1，未激活，写入审计", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), { plan: planA1(), name: "各大区销售汇总" });
    const result = await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });

    assert.deepEqual(result, { serviceId: "a", version: 1, activatable: true, issues: [], warnings: [] });
    const service = await h.registry.get("a");
    assert.ok(service);
    assert.equal(service.ownerId, "alice");
    assert.equal(service.name, "各大区销售汇总");
    assert.equal(service.enabled, false);
    assert.equal(service.activeVersion, undefined);
    const [version] = await h.registry.listVersions("a");
    assert.equal(version?.state, "draft");
    assert.equal(version?.createdBy, "alice");
    assert.equal(version?.contentHash, hashText(xmlOf("a", "1")));
    assert.equal(version?.plan?.protocolId, "a");
    assert.deepEqual(h.registry.auditLog().map((e) => [e.type, e.version, e.actorId]), [["save", 1, "alice"]]);
  });

  test("编译有错误：存为不可激活的草稿并带回问题列表，不能激活", async () => {
    const h = harness();
    const errors = [{ code: "SEMANTIC" as const, message: "步骤 rows 引用了未登记的表", path: "flow/step[@id='rows']" }];
    h.compiler.add(xmlOf("a", "1"), { errors });
    const result = await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    assert.equal(result.activatable, false);
    assert.deepEqual(result.issues, errors);
    assert.equal((await h.registry.getVersion("a", 1))?.plan, undefined);

    const err = await expectDspError(() => h.registry.activate("a", 1, ALICE), "SEMANTIC", /编译有问题/);
    assert.match(JSON.stringify(err.detail), /未登记的表/);
  });

  test("协议事实标记为不可激活：activatable 为 false，问题列表里有原因", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), {
      plan: makePlan({ protocolId: "a", facts: makeFacts({ hasWrite: true, activation: "forbidden", activationReasons: ["含写操作"] }) }),
    });
    const result = await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    assert.equal(result.activatable, false);
    assert.deepEqual(result.issues.map((issue) => issue.message), ["含写操作"]);
  });

  test("编译告警不阻断保存，随结果返回", async () => {
    const h = harness();
    const warnings = [{ code: "SEMANTIC" as const, message: "formula 关联的两侧来自同一个数据源" }];
    h.compiler.add(xmlOf("a", "1"), { plan: planA1(), warnings });
    const result = await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    assert.equal(result.activatable, true);
    assert.deepEqual(result.warnings, warnings);
  });

  test("之后只有负责人与管理员能保存新版本", async () => {
    const h = harness();
    await activateA1(h);
    await expectDspError(() => h.registry.save({ xml: xmlOf("a", "2"), actor: BOB }), "FORBIDDEN", /负责人或管理员/);
    assert.deepEqual(await states(h, "a"), [[1, "active"]]);
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ADMIN });
    assert.deepEqual(await states(h, "a"), [[1, "active"], [2, "draft"]]);
  });

  test("未激活的草稿被新草稿覆盖：版本号不变，内容更新，审计人换成保存人", async () => {
    const h = harness();
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    const second = await h.registry.save({ xml: xmlOf("a", "1b"), actor: ADMIN });
    assert.equal(second.version, 1);
    const versions = await h.registry.listVersions("a");
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.xml, xmlOf("a", "1b"));
    assert.equal(versions[0]?.createdBy, "root");
  });

  test("已有激活过的版本时，保存产生新的版本号", async () => {
    const h = harness();
    await activateA1(h);
    const second = await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    assert.equal(second.version, 2);
    assert.deepEqual(await states(h, "a"), [[1, "active"], [2, "draft"]]);
  });

  test("读不出服务标识：INPUT，不创建任何服务", async () => {
    const h = harness();
    await expectDspError(() => h.registry.save({ xml: "<protocol/>", actor: ALICE }), "INPUT", /服务标识/);
    assert.deepEqual(await h.registry.listServices(), []);
  });

  test("读不出服务标识但指定了服务标识：按指定的保存为草稿", async () => {
    const h = harness();
    const result = await h.registry.save({ xml: "<protocol/>", actor: ALICE, serviceId: "broken" });
    assert.deepEqual([result.serviceId, result.activatable], ["broken", false]);
  });

  test("指定的服务标识与协议 id 不一致：INPUT；空协议：INPUT", async () => {
    const h = harness();
    await expectDspError(() => h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE, serviceId: "b" }), "INPUT", /不一致/);
    await expectDspError(() => h.registry.save({ xml: "   ", actor: ALICE }), "INPUT", /为空/);
  });
});

describe("注册表：激活", () => {
  test("版本或服务不存在：NOT_FOUND", async () => {
    const h = harness();
    await activateA1(h);
    await expectDspError(() => h.registry.activate("a", 9, ALICE), "NOT_FOUND", /版本不存在/);
    await expectDspError(() => h.registry.activate("ghost", 1, ALICE), "NOT_FOUND", /服务不存在/);
  });

  test("没有验收用例：不能激活，说明“激活前至少需要一个验收用例”", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), { plan: makePlan({ protocolId: "a", tests: [] }) });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    await expectDspError(() => h.registry.activate("a", 1, ALICE), "SEMANTIC", /激活前至少需要一个验收用例/);
    assert.equal((await h.registry.get("a"))?.activeVersion, undefined);
  });

  test("验收用例未全部通过：不能激活，错误里列出失败的用例", async () => {
    const h = harness({ runTests: async () => ({ ok: false, results: [{ name: "默认用例", ok: false, message: "行数为 0" }] }) });
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    const err = await expectDspError(() => h.registry.activate("a", 1, ALICE), "SEMANTIC", /验收用例未全部通过/);
    assert.deepEqual(err.detail, { failures: ["默认用例：行数为 0"] });
    assert.deepEqual(await states(h, "a"), [[1, "draft"]]);
  });

  test("跑用例时抛错：按未通过处理", async () => {
    const h = harness({ runTests: async () => Promise.reject(new Error("数据源连接超时")) });
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    const err = await expectDspError(() => h.registry.activate("a", 1, ALICE), "SEMANTIC", /未全部通过/);
    assert.match(JSON.stringify(err.detail), /数据源连接超时/);
  });

  test("激活成功：指针、启用状态、别名、版本状态一起变，写审计", async () => {
    const h = harness();
    await activateA1(h);
    const service = await h.registry.get("a");
    assert.equal(service?.activeVersion, 1);
    assert.equal(service?.enabled, true);
    assert.deepEqual(service?.alias, { stable: 1 });
    assert.deepEqual(await states(h, "a"), [[1, "active"]]);
    assert.equal(h.tested.length, 1);
    assert.deepEqual(h.registry.auditLog().map((e) => [e.type, e.version, e.actorId]), [["save", 1, "alice"], ["activate", 1, "alice"]]);
  });

  test("激活资格不满足时不会去跑用例", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    await expectDspError(() => h.registry.activate("a", 1, BOB), "FORBIDDEN", /负责人或管理员/);
    assert.equal(h.tested.length, 0);
  });

  test("重复激活当前生效版本：什么都不做，也不再跑用例", async () => {
    const h = harness();
    await activateA1(h);
    const result = await h.registry.activate("a", 1, ALICE);
    assert.equal(result.switched, true);
    assert.equal(result.switched === true && result.alreadyActive, true);
    assert.equal(h.tested.length, 1);
    assert.equal(h.registry.auditLog().filter((e) => e.type === "activate").length, 1);
  });

  test("已激活的版本不可变：通过存储改写被拒，同样的内容再存一次会得到新版本", async () => {
    const h = harness();
    await activateA1(h);
    const active = await h.registry.getVersion("a", 1);
    assert.ok(active);
    await expectDspError(() => h.store.putVersion({ ...active, xml: "偷改" }), "CONFLICT", /不可变/);
    assert.equal((await h.registry.getVersion("a", 1))?.contentHash, active.contentHash);

    const again = await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    assert.equal(again.version, 2);
    assert.deepEqual(await states(h, "a"), [[1, "active"], [2, "draft"]]);
  });
});

describe("注册表：第二人激活与评审", () => {
  const XML = xmlOf("s", "1");
  const secretPlan = (): Plan => makePlan({ protocolId: "s", facts: makeFacts({ risk: "confidential", activation: "second-person", activationReasons: ["密级为机密"] }), expose: [api("/v1/s")] });

  test("机密级版本：创建人不能激活，评审角色可以；评审记录绑定内容哈希", async () => {
    const h = harness();
    h.compiler.add(XML, { plan: secretPlan() });
    await h.registry.save({ xml: XML, actor: ALICE });
    await expectDspError(() => h.registry.activate("s", 1, ALICE), "FORBIDDEN", /激活人不能是创建人/);
    await expectDspError(() => h.registry.activate("s", 1, BOB), "FORBIDDEN", /dsp-reviewer/);

    const result = await h.registry.activate("s", 1, REVIEWER);
    assert.equal(result.switched, true);
    const record = await h.registry.getVersion("s", 1);
    assert.equal(record?.state, "active");
    assert.equal(record?.review?.reviewerId, "reviewer");
    assert.equal(record?.review?.contentHash, hashText(XML));
  });

  test("不需要第二人的版本：激活后不写评审记录", async () => {
    const h = harness();
    await activateA1(h);
    assert.equal((await h.registry.getVersion("a", 1))?.review, undefined);
  });

  test("评审绑定内容哈希：内容与评审时不一致，评审失效", async () => {
    const h = harness();
    h.compiler.add(XML, { plan: secretPlan() });
    await h.registry.save({ xml: XML, actor: ALICE });
    const draft = await h.registry.getVersion("s", 1);
    assert.ok(draft);
    // 草稿在评审之后被改过：评审还绑在旧内容上。
    await h.store.putVersion({ ...draft, review: { reviewerId: "reviewer", contentHash: "评审时的旧哈希", at: "2026-12-25T00:00:00.000Z" } });
    await expectDspError(() => h.registry.activate("s", 1, REVIEWER), "FORBIDDEN", /评审已失效/);
    assert.deepEqual(await states(h, "s"), [[1, "draft"]]);
  });

  test("含写操作的版本须第二人激活：创建人自己激活不了，管理员作第二人可激活（决策 D132）", async () => {
    const h = harness();
    h.compiler.add(xmlOf("w", "1"), { plan: makePlan({ protocolId: "w", facts: makeFacts({ hasWrite: true }) }) });
    await h.registry.save({ xml: xmlOf("w", "1"), actor: ALICE });
    const err = await expectDspError(() => h.registry.activate("w", 1, ALICE), "FORBIDDEN", /创建人/);
    assert.match(err.message, /激活人不能是创建人/);
    assert.equal((await h.registry.activate("w", 1, ADMIN)).switched, true, "管理员作第二人可激活");
  });

  test("含脚本：沙箱未通过时不能激活；通过后须第二人", async () => {
    const scriptPlan = (): Plan => makePlan({ protocolId: "p", facts: makeFacts({ usesScript: true }) });
    const locked = harness();
    locked.compiler.add(xmlOf("p", "1"), { plan: scriptPlan() });
    await locked.registry.save({ xml: xmlOf("p", "1"), actor: ALICE });
    await expectDspError(() => locked.registry.activate("p", 1, ADMIN), "SEMANTIC", /沙箱/);

    const open = harness({ sandboxVerified: true });
    open.compiler.add(xmlOf("p", "1"), { plan: scriptPlan() });
    await open.registry.save({ xml: xmlOf("p", "1"), actor: ALICE });
    await expectDspError(() => open.registry.activate("p", 1, ALICE), "FORBIDDEN", /创建人/);
    assert.equal((await open.registry.activate("p", 1, ADMIN)).switched, true);
  });
});

describe("注册表：升级", () => {
  test("不兼容的升级不切换：返回破坏性变更，当前生效版本不动，新版本标成待确认", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("a", "2"), { plan: planABreaking() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });

    const result = await h.registry.activate("a", 2, ALICE);
    const breaking = ["入参「months」在新版中被移除", "新版新增了必填入参「bizDate」"];
    assert.deepEqual(result, { switched: false, version: 2, reason: "incompatible", breaking });

    const service = await h.registry.get("a");
    assert.equal(service?.activeVersion, 1);
    assert.equal(service?.enabled, true);
    assert.deepEqual(service?.alias, { stable: 1 });
    assert.deepEqual(await states(h, "a"), [[1, "active"], [2, "draft"]]);
    const v2 = await h.registry.getVersion("a", 2);
    assert.deepEqual(v2?.pending, { breaking, at: "2026-12-26T01:00:00.000Z", by: "alice", contentHash: hashText(xmlOf("a", "2")) });
    const upgrade = h.registry.auditLog().find((e) => e.type === "upgrade");
    assert.equal(JSON.stringify(upgrade?.detail), JSON.stringify({ switched: false, reason: "incompatible", breaking }));
  });

  test("不兼容的升级经显式确认后切换，并重跑依赖方的验收用例", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("b", "1"), { plan: planB1() });
    await h.registry.save({ xml: xmlOf("b", "1"), actor: BOB });
    await h.registry.activate("b", 1, BOB);
    h.compiler.add(xmlOf("a", "2"), { plan: planABreaking() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await h.registry.activate("a", 2, ALICE);
    h.tested.length = 0;

    const result = await h.registry.activate("a", 2, ALICE, { acceptBreaking: true });
    assert.equal(result.switched, true);
    assert.ok(result.switched === true);
    assert.equal(result.compatible, false);
    assert.equal(result.previousVersion, 1);
    assert.deepEqual(result.dependents.map((d) => d.serviceId), ["b"]);
    assert.deepEqual(result.retested, [{ serviceId: "b", ok: true, failures: [] }]);
    assert.equal((await h.registry.get("a"))?.activeVersion, 2);
    assert.deepEqual(await states(h, "a"), [[1, "retired"], [2, "active"]]);
    assert.equal((await h.registry.getVersion("a", 2))?.pending, undefined);
    assert.deepEqual(h.tested.map((plan) => plan.protocolId), ["a", "b"]);
  });

  test("兼容的升级：测试通过后在同一事务里切换，并保持启用", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("b", "1"), { plan: planB1() });
    await h.registry.save({ xml: xmlOf("b", "1"), actor: BOB });
    await h.registry.activate("b", 1, BOB);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });

    const result = await h.registry.activate("a", 2, ALICE);
    assert.ok(result.switched === true);
    assert.equal(result.compatible, true);
    assert.equal(result.previousVersion, 1);
    assert.deepEqual(result.retested, []);
    const service = await h.registry.get("a");
    assert.equal(service?.activeVersion, 2);
    assert.equal(service?.enabled, true);
    assert.deepEqual(service?.alias, { stable: 2 });
    assert.deepEqual(await states(h, "a"), [[1, "retired"], [2, "active"]]);
    // 用别名 stable 的依赖方拿到的是新版本
    assert.equal((await h.registry.resolveByAlias("a", "stable")).version.version, 2);
    assert.equal(h.registry.auditLog().filter((e) => e.type === "upgrade").length, 1);
  });

  test("被禁用的服务做兼容升级：指针切换，但保持禁用", async () => {
    const h = harness();
    await activateA1(h);
    await h.registry.disable("a", ALICE);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    const result = await h.registry.activate("a", 2, ALICE);
    assert.ok(result.switched === true);
    const service = await h.registry.get("a");
    assert.equal(service?.activeVersion, 2);
    assert.equal(service?.enabled, false);
  });

  test("激活过程中草稿被改写：CONFLICT，不切换", async () => {
    let registry: Registry | undefined;
    const h = harness({
      runTests: async (plan) => {
        if (plan.nodes.length === 2) await registry?.save({ xml: xmlOf("a", "2b"), actor: ADMIN });
        return { ok: true, results: [{ name: "默认用例", ok: true }] };
      },
    });
    registry = h.registry;
    await activateA1(h);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await expectDspError(() => h.registry.activate("a", 2, ALICE), "CONFLICT", /被修改/);
    assert.equal((await h.registry.get("a"))?.activeVersion, 1);
    assert.equal((await h.registry.getVersion("a", 2))?.xml, xmlOf("a", "2b"));
  });
});

describe("注册表：禁用与启用", () => {
  test("禁用：返回依赖方，版本与定义保留；之后调用报 CONFLICT 并说明依赖已禁用", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("b", "1"), { plan: planB1() });
    await h.registry.save({ xml: xmlOf("b", "1"), actor: BOB });
    await h.registry.activate("b", 1, BOB);
    assert.deepEqual((await h.registry.dependentsOf("a")).map((d) => [d.serviceId, d.version, d.enabled]), [["b", 1, true]]);

    const result = await h.registry.disable("a", ALICE);
    assert.deepEqual(result.dependents.map((d) => d.serviceId), ["b"]);
    assert.equal(result.service.enabled, false);
    assert.equal(result.service.activeVersion, 1);
    assert.deepEqual(await states(h, "a"), [[1, "active"]]);
    await expectDspError(() => h.registry.resolveActive("a"), "CONFLICT", /依赖已禁用/);
    await expectDspError(() => h.registry.resolveByAlias("a", "stable"), "CONFLICT", /依赖已禁用/);
    await expectDspError(() => h.registry.resolveVersion("a", 1), "CONFLICT", /依赖已禁用/);
    const disable = h.registry.auditLog().find((e) => e.type === "disable");
    assert.equal(disable?.actorId, "alice");
    assert.equal(JSON.stringify(disable?.detail), JSON.stringify({ dependents: ["b"] }));
  });

  test("用别名 stable 的依赖方：依赖禁用期间拿不到版本，启用后拿到的仍是它的生效版本", async () => {
    const h = harness();
    await activateA1(h);
    await h.registry.disable("a", ALICE);
    await expectDspError(() => h.registry.resolveByAlias("a", "stable"), "CONFLICT");
    await h.registry.enable("a", ALICE);
    const resolved = await h.registry.resolveByAlias("a", "stable");
    assert.equal(resolved.version.version, 1);
    assert.equal(resolved.alias, "stable");
    assert.deepEqual(h.registry.auditLog().map((e) => e.type), ["save", "activate", "disable", "enable"]);
  });

  test("只有负责人与管理员能禁用、启用、回退", async () => {
    const h = harness();
    await activateA1(h);
    await expectDspError(() => h.registry.disable("a", BOB), "FORBIDDEN");
    await expectDspError(() => h.registry.enable("a", BOB), "FORBIDDEN");
    await expectDspError(() => h.registry.rollback("a", BOB), "FORBIDDEN");
    await h.registry.disable("a", ADMIN);
    assert.equal((await h.registry.get("a"))?.enabled, false);
  });

  test("重复禁用是幂等的；没有生效版本时不能启用", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    await expectDspError(() => h.registry.enable("a", ALICE), "CONFLICT", /没有生效版本/);
    await h.registry.activate("a", 1, ALICE);
    await h.registry.disable("a", ALICE);
    await h.registry.disable("a", ALICE);
    assert.equal(h.registry.auditLog().filter((e) => e.type === "disable").length, 1);
  });
});

describe("注册表：回退", () => {
  test("兼容升级之后可以回退到上一个版本，启用状态保持", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await h.registry.activate("a", 2, ALICE);

    const result = await h.registry.rollback("a", ALICE);
    assert.deepEqual(result, { version: 1, previousVersion: 2, dependents: [] });
    const service = await h.registry.get("a");
    assert.equal(service?.activeVersion, 1);
    assert.equal(service?.enabled, true);
    assert.deepEqual(service?.alias, { stable: 1 });
    assert.deepEqual(await states(h, "a"), [[1, "active"], [2, "retired"]]);
    assert.equal(h.registry.auditLog().at(-1)?.type, "rollback");
    // 决策 D170：再回退一次 = 撤销上一次回退，回到 v2
    assert.equal((await h.registry.rollback("a", ALICE)).version, 2);
  });

  test("回退到切换前不兼容的版本时报错并列候选", async () => {
    const h = harness();
    await activateA1(h);
    // v2 多了一个必填入参：相对 v1 不兼容，显式确认后切换。
    h.compiler.add(xmlOf("a", "2"), { plan: makePlan({ protocolId: "a", inputs: [months(), makeParam("region", "enum", { required: true })], expose: [api("/v1/a")] }) });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await h.registry.activate("a", 2, ALICE, { acceptBreaking: true });
    // v3 的契约与 v1 相同：相对 v2 不兼容，显式确认后切换。
    h.compiler.add(xmlOf("a", "3"), { plan: makePlan({ protocolId: "a", inputs: [months()], nodes: [makeStep("rows"), makeStep("extra", "expr")], expose: [api("/v1/a")] }) });
    await h.registry.save({ xml: xmlOf("a", "3"), actor: ALICE });
    await h.registry.activate("a", 3, ALICE, { acceptBreaking: true });

    // 决策 D170：撤销上次发布的默认目标是 v2，但 v2 与当前版本不兼容——报错并列候选，不静默挑一个。
    await expectDspError(() => h.registry.rollback("a", ALICE), "CONFLICT", /不能回退到切换前的版本 v2：与当前版本的入参或输出不兼容/);
    assert.deepEqual(await states(h, "a"), [[1, "retired"], [2, "retired"], [3, "active"]]);
  });

  test("回退到切换前的版本验收不通过时报错", async () => {
    let failTwoNodes = false;
    const h = harness({
      runTests: async (plan) => {
        const ok = !failTwoNodes || plan.nodes.length !== 2;
        return { ok, results: [{ name: "默认用例", ok }] };
      },
    });
    await activateA1(h);
    const three = makePlan({ protocolId: "a", inputs: [months()], nodes: [makeStep("rows"), makeStep("extra", "expr"), makeStep("more", "expr")], expose: [api("/v1/a")] });
    for (const [tag, plan] of [["2", planA2()], ["3", three]] as const) {
      h.compiler.add(xmlOf("a", tag), { plan });
      await h.registry.save({ xml: xmlOf("a", tag), actor: ALICE });
      await h.registry.activate("a", Number(tag), ALICE);
    }
    assert.equal((await h.registry.get("a"))?.activeVersion, 3);
    failTwoNodes = true;
    // 决策 D170：默认目标是 v2（切换前的版本），验收不通过时报错，不再越过它去选 v1
    await expectDspError(() => h.registry.rollback("a", ALICE), "CONFLICT", /不能回退到切换前的版本 v2：验收用例未全部通过/);
  });

  test("撤销上次发布：默认回到切换前的上一版本，不按版本号往下找（评审 P1-13）", async () => {
    const h = harness();
    await activateA1(h);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await h.registry.activate("a", 2, ALICE);
    h.compiler.add(xmlOf("a", "3"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "3"), actor: ALICE });
    await h.registry.activate("a", 3, ALICE);
    // v3 → 回退到 v2（切换前的版本）
    assert.equal((await h.registry.rollback("a", ALICE)).version, 2);
    h.compiler.add(xmlOf("a", "4"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "4"), actor: ALICE });
    await h.registry.activate("a", 4, ALICE);
    // 按版本号往下找会先选中 v3（刚放弃的版本）；撤销上次发布应回到 v2
    assert.equal((await h.registry.rollback("a", ALICE)).version, 2);
    assert.deepEqual(await states(h, "a"), [[1, "retired"], [2, "active"], [3, "retired"], [4, "retired"]]);
  });
});

describe("注册表：运行期解析", () => {
  test("resolveActive：没有生效版本或服务不存在时 NOT_FOUND", async () => {
    const h = harness();
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    await expectDspError(() => h.registry.resolveActive("a"), "NOT_FOUND", /没有生效版本/);
    await expectDspError(() => h.registry.resolveActive("ghost"), "NOT_FOUND", /服务不存在/);
  });

  test("resolveByAlias：不存在的别名 NOT_FOUND；resolveVersion：草稿不能调用", async () => {
    const h = harness();
    await activateA1(h);
    await expectDspError(() => h.registry.resolveByAlias("a", "release"), "NOT_FOUND", /没有别名/);
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await expectDspError(() => h.registry.resolveVersion("a", 2), "NOT_FOUND", /还没有激活/);
    await expectDspError(() => h.registry.resolveVersion("a", 9), "NOT_FOUND", /版本不存在/);
    assert.equal((await h.registry.resolveVersion("a", 1)).plan.protocolId, "a");
    assert.equal((await h.registry.resolveActive("a")).version.version, 1);
  });

  test("dependentsOf：扫描全部生效版本里控制结构内的步骤，不含自身", async () => {
    const h = harness();
    await activateA1(h);
    const call = (id: string): Plan =>
      makePlan({
        protocolId: id,
        nodes: [
          {
            kind: "choose",
            path: "flow/choose",
            branches: [{ test: () => true, body: [makeStep("inner", "protocol", { body: { kind: "protocol", call: { id: "a", version: 1 }, renderArgs: () => ({}) } })] }],
            otherwise: [makeStep("base", "protocol", { body: { kind: "protocol", call: { id: "a", alias: "stable" }, renderArgs: () => ({}) } })],
          },
        ],
        outputs: [{ name: "items", from: "base", as: "inline" }],
      });
    h.compiler.add(xmlOf("b", "1"), { plan: call("b") });
    await h.registry.save({ xml: xmlOf("b", "1"), actor: BOB });
    await h.registry.activate("b", 1, BOB);
    h.compiler.add(xmlOf("c", "1"), { plan: call("c") });
    await h.registry.save({ xml: xmlOf("c", "1"), actor: BOB });
    await h.registry.activate("c", 1, BOB);
    await h.registry.disable("c", BOB);

    assert.deepEqual((await h.registry.dependentsOf("a")).map((d) => [d.serviceId, d.enabled]), [["b", true], ["c", false]]);
    assert.deepEqual(await h.registry.dependentsOf("b"), []);
  });
});

describe("注册表：审计与定时", () => {
  test("审计写入失败：保存与激活都被拒绝，状态没有变化", async () => {
    const h = harness({ audit: { audit: async () => Promise.reject(new Error("审计库不可用")) } });
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    await assert.rejects(h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE }), /审计库不可用/);
    assert.equal(await h.registry.get("a"), undefined);

    const ok = harness();
    await activateA1(ok);
    const failing = new Registry({
      store: ok.store,
      compiler: ok.compiler,
      runTests: async () => ({ ok: true, results: [{ name: "默认用例", ok: true }] }),
      audit: { audit: async () => Promise.reject(new Error("审计库不可用")) },
    });
    ok.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    await ok.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await assert.rejects(failing.activate("a", 2, ALICE), /审计库不可用/);
    assert.equal((await ok.registry.get("a"))?.activeVersion, 1);
    assert.deepEqual(await states(ok, "a"), [[1, "active"], [2, "draft"]]);
  });

  test("审计同步抛错：禁用被拒绝", async () => {
    let fail = false;
    const h = harness({
      audit: {
        audit: () => {
          if (fail) throw new Error("磁盘已满");
        },
      },
    });
    await activateA1(h);
    fail = true;
    await assert.rejects(h.registry.disable("a", ALICE), /磁盘已满/);
    assert.equal((await h.registry.get("a"))?.enabled, true);
  });

  test("带定时触发的版本：激活时登记，禁用时取消，启用时再登记，切换时换成新版本的任务", async () => {
    const scheduler = recordingScheduler();
    const h = harness({ schedule: scheduler.schedule });
    const scheduled = (): Plan =>
      makePlan({ protocolId: "a", expose: [{ kind: "schedule", cron: "0 7 * * 1", tz: "Asia/Shanghai", args: [] }] });
    h.compiler.add(xmlOf("a", "1"), { plan: scheduled() });
    await h.registry.save({ xml: xmlOf("a", "1"), actor: ALICE });
    await h.registry.activate("a", 1, ALICE);
    assert.deepEqual([...scheduler.jobs.keys()], ["a@1#0"]);
    assert.equal(scheduler.jobs.get("a@1#0")?.id, "a@1#0");

    await h.registry.disable("a", ALICE);
    assert.equal(scheduler.jobs.size, 0);
    await h.registry.enable("a", ALICE);
    assert.deepEqual([...scheduler.jobs.keys()], ["a@1#0"]);

    h.compiler.add(xmlOf("a", "2"), { plan: scheduled() });
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    await h.registry.activate("a", 2, ALICE);
    assert.deepEqual([...scheduler.jobs.keys()], ["a@2#0"]);
  });

  test("没有定时触发的版本不登记任何任务", async () => {
    const scheduler = recordingScheduler();
    const h = harness({ schedule: scheduler.schedule });
    await activateA1(h);
    assert.equal(scheduler.jobs.size, 0);
  });
});

describe("激活时带上看过的内容哈希", () => {
  test("草稿被重新保存（同一个版本号、内容换了）：带旧的哈希来激活被拦下（CONFLICT），换成新的哈希就能激活", async () => {
    const h = harness();
    h.compiler.add(xmlOf("a", "1"), { plan: planA1() });
    h.compiler.add(xmlOf("a", "2"), { plan: planA2() });
    const seen = xmlOf("a", "1");
    await h.registry.save({ xml: seen, actor: ALICE });
    // 别人（或智能体）在同一个草稿上又保存了一次：版本号还是 1，内容变了
    await h.registry.save({ xml: xmlOf("a", "2"), actor: ALICE });
    const current = await h.store.getVersion("a", 1);
    assert.equal(current?.version, 1);
    assert.notEqual(current?.contentHash, hashText(seen));
    await expectDspError(() => h.registry.activate("a", 1, ALICE, { expectedHash: hashText(seen) }), "CONFLICT", /内容在你确认之后变了/);
    assert.equal((await h.store.getVersion("a", 1))?.state, "draft", "被拦下时什么都没改");
    const result = await h.registry.activate("a", 1, ALICE, { expectedHash: hashText(xmlOf("a", "2")) });
    assert.equal(result.switched, true);
    assert.equal((await h.store.getVersion("a", 1))?.state, "active");
  });

  test("哈希对得上时已经生效的版本仍回 alreadyActive，不再跑用例", async () => {
    const h = harness();
    await activateA1(h);
    const record = await h.store.getVersion("a", 1);
    const again = await h.registry.activate("a", 1, ALICE, { expectedHash: record?.contentHash });
    assert.equal(again.switched, true);
    assert.equal("alreadyActive" in again && again.alreadyActive, true);
    assert.deepEqual(h.tested.map((plan) => plan.protocolId), ["a"]);
  });
});

describe("注册表：依赖候选预跑（决策 D173）", () => {
  const depCall = () => makeStep("call", "protocol", { body: { kind: "protocol", call: { id: "base" }, renderArgs: () => ({}) } });

  test("依赖方在候选版本上验收失败时阻止切换，通过后放行", async () => {
    const calls: Array<[string, string, unknown?]> = [];
    let failDep = false;
    const h = harness({
      runTests: async (plan) => {
        const ok = !(failDep && plan.protocolId === "dep");
        return { ok, results: [{ name: "默认用例", ok }] };
      },
      catalog: {
        setCandidate: (serviceId, plan, version) => void calls.push(["set", serviceId, version]),
        clearCandidate: (serviceId) => void calls.push(["clear", serviceId]),
      },
    });
    // base v1 生效
    h.compiler.add(xmlOf("base", "1"), { plan: makePlan({ protocolId: "base", inputs: [months()], outputs: [items()], expose: [api("/v1/base")] }) });
    await h.registry.save({ xml: xmlOf("base", "1"), actor: ALICE });
    await h.registry.activate("base", 1, ALICE);
    // dep v1 生效，依赖 base（protocol 步骤）
    h.compiler.add(xmlOf("dep", "1"), { plan: makePlan({ protocolId: "dep", inputs: [months()], nodes: [depCall()], outputs: [items()], expose: [api("/v1/dep")] }) });
    await h.registry.save({ xml: xmlOf("dep", "1"), actor: ALICE });
    await h.registry.activate("dep", 1, ALICE);
    // base v2 兼容升级，但 dep 在候选版本上验收失败
    const base2 = makePlan({ protocolId: "base", inputs: [months()], nodes: [makeStep("rows"), makeStep("extra", "expr")], outputs: [items()], expose: [api("/v1/base")] });
    h.compiler.add(xmlOf("base", "2"), { plan: base2 });
    await h.registry.save({ xml: xmlOf("base", "2"), actor: ALICE });
    failDep = true;
    await expectDspError(() => h.registry.activate("base", 2, ALICE), "SEMANTIC", /依赖候选预跑未通过/);
    assert.equal((await h.registry.get("base"))?.activeVersion, 1);
    assert.ok(calls.some((call) => call[0] === "set" && call[1] === "base" && call[2] === 2), "候选覆盖被设置");
    assert.ok(calls.some((call) => call[0] === "clear" && call[1] === "base"), "候选覆盖被清除");
    // 依赖方恢复后切换成功
    failDep = false;
    const result = await h.registry.activate("base", 2, ALICE);
    assert.equal(result.switched, true);
    assert.equal((await h.registry.get("base"))?.activeVersion, 2);
  });

  test("没有依赖方时不设置候选覆盖", async () => {
    const calls: string[] = [];
    const h = harness({
      catalog: {
        setCandidate: (serviceId) => void calls.push(`set:${serviceId}`),
        clearCandidate: (serviceId) => void calls.push(`clear:${serviceId}`),
      },
    });
    await activateA1(h);
    assert.deepEqual(calls, []);
  });
});
