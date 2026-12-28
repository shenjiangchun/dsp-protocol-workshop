import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_QUEUE_LIMIT,
  computeStats,
  createMemoryMonitorStore,
  createRecorder,
  monthlyCutoff,
  purgeMonthly,
  quantile,
  sanitizeRecord,
} from "../src/monitor/index.ts";
import type { AuditQuery, CallQuery, MonitorStore } from "../src/monitor/index.ts";
import type { AuditEvent, CallRecord } from "../src/runtime-contract.ts";

let seq = 0;

function rec(over: Partial<CallRecord> = {}): CallRecord {
  seq++;
  return {
    runId: `r${seq}`,
    serviceId: "sales",
    version: 1,
    trigger: "api",
    callerId: "alice",
    status: "ok",
    startedAt: "2026-12-26T02:00:00.000Z",
    endedAt: "2026-12-26T02:00:00.010Z",
    elapsedMs: 10,
    steps: { rows: { status: "ok", rows: 2, truncated: false, elapsedMs: 8, attempts: 1 } },
    dbCalls: 1,
    httpCalls: 0,
    ...over,
  };
}

/** 记下查询条件的存储，可以在追加时失败。 */
function spyStore(failFor?: (r: CallRecord) => boolean, failAudit = false) {
  const inner = createMemoryMonitorStore();
  const queries: CallQuery[] = [];
  const audits: AuditEvent[] = [];
  const store: MonitorStore = {
    append: (record) => (failFor?.(record) ? Promise.reject(new Error("写入失败")) : inner.append(record)),
    query: (q) => (queries.push(q), inner.query(q)),
    purgeBefore: (iso) => inner.purgeBefore(iso),
    appendAudit: (event) => {
      if (failAudit) throw new Error("审计库不可用");
      audits.push(event);
    },
    listAudit: (q?: AuditQuery) => inner.listAudit(q),
  };
  return { store, inner, queries, audits };
}

describe("调用记录：异步、尽力而为", () => {
  test("record 立即返回；flush 之后记录写进了存储，字段完整", async () => {
    const { store, inner } = spyStore();
    const recorder = createRecorder({ store });
    recorder.record(rec({ runId: "first", dbCalls: 3, httpCalls: 1 }));
    assert.equal(recorder.pending(), 1);
    assert.equal(inner.size(), 0);
    await recorder.flush();
    assert.equal(inner.size(), 1);
    assert.deepEqual(await inner.query({}), [rec({ runId: "first", dbCalls: 3, httpCalls: 1 })]);
  });

  test("不存原始行：产物、样本、凭据都不会留下，步骤只留运行信息", async () => {
    const { store, inner } = spyStore();
    const recorder = createRecorder({ store });
    const leaky = {
      ...rec(),
      outputs: { rows: { rows: [{ name: "张三", phone: "13800000000" }] } },
      credentials: { dsp_session: "secret-token" },
      steps: {
        rows: { status: "ok", rows: 1, truncated: false, elapsedMs: 3, attempts: 1, sample: [{ name: "张三" }] },
      },
    } as unknown as CallRecord;
    recorder.record(leaky);
    await recorder.flush();
    const [stored] = await inner.query({});
    const text = JSON.stringify(stored);
    for (const secret of ["张三", "13800000000", "secret-token", "sample", "outputs", "credentials"]) {
      assert.ok(!text.includes(secret), `调用记录不应含 ${secret}`);
    }
    assert.deepEqual(stored?.steps, { rows: { status: "ok", rows: 1, truncated: false, elapsedMs: 3, attempts: 1 } });
  });

  test("sanitizeRecord 只保留约定的字段", () => {
    const clean = sanitizeRecord({ ...rec(), extra: "x", trace: {} } as CallRecord & { extra: string; trace: object });
    assert.deepEqual(Object.keys(clean).sort(), ["callerId", "dbCalls", "elapsedMs", "endedAt", "httpCalls", "runId", "serviceId", "startedAt", "status", "steps", "trigger", "version"]);
    assert.deepEqual(
      Object.keys(sanitizeRecord(rec({ errorCode: "RATE", cached: true, callerServiceId: "b" }))).sort(),
      ["cached", "callerId", "callerServiceId", "dbCalls", "elapsedMs", "endedAt", "errorCode", "httpCalls", "runId", "serviceId", "startedAt", "status", "steps", "trigger", "version"],
    );
  });

  test("调试运行不写调用记录", async () => {
    const { store, inner } = spyStore();
    const recorder = createRecorder({ store });
    recorder.record(rec({ trigger: "debug" }));
    assert.equal(recorder.pending(), 0);
    await recorder.flush();
    assert.equal(inner.size(), 0);
  });

  test("队列满时丢弃并计数，先进来的保留", async () => {
    const { store, inner } = spyStore();
    const recorder = createRecorder({ store, queueLimit: 5 });
    for (let i = 0; i < 12; i++) recorder.record(rec({ runId: `r${i}` }));
    assert.equal(recorder.dropped(), 7);
    assert.equal(recorder.pending(), 5);
    await recorder.flush();
    assert.equal(recorder.pending(), 0);
    assert.deepEqual((await inner.query({ limit: 100 })).map((r) => r.runId).sort(), ["r0", "r1", "r2", "r3", "r4"]);
  });

  test("队列上限默认 1000", async () => {
    const { store, inner } = spyStore();
    assert.equal(DEFAULT_QUEUE_LIMIT, 1000);
    const recorder = createRecorder({ store });
    for (let i = 0; i < 1500; i++) recorder.record(rec());
    assert.equal(recorder.dropped(), 500);
    await recorder.flush();
    assert.equal(inner.size(), 1000);
  });

  test("写入失败不抛，计入 failed；成功的照常写入", async () => {
    const { store, inner } = spyStore((r) => r.runId === "r2");
    const recorder = createRecorder({ store });
    recorder.record(rec({ runId: "r1" }));
    recorder.record(rec({ runId: "r2" }));
    recorder.record(rec({ runId: "r3" }));
    await recorder.flush();
    assert.equal(recorder.failed(), 1);
    assert.equal(recorder.pending(), 0);
    assert.deepEqual((await inner.query({})).map((r) => r.runId).sort(), ["r1", "r3"]);
  });

  test("整个存储都写不了：记录器照常工作", async () => {
    const broken: MonitorStore = {
      append: () => Promise.reject(new Error("审计库不可用")),
      query: async () => [],
      purgeBefore: async () => 0,
      appendAudit: () => undefined,
      listAudit: async () => [],
    };
    const recorder = createRecorder({ store: broken });
    recorder.record(rec());
    await recorder.flush();
    assert.equal(recorder.failed(), 1);
  });

  test("flush 等待全部写完：超过一批的量也全部落盘", async () => {
    const { store, inner } = spyStore();
    const recorder = createRecorder({ store, queueLimit: 1000 });
    for (let i = 0; i < 350; i++) recorder.record(rec());
    await recorder.flush();
    assert.equal(inner.size(), 350);
  });

  test("记录器出错不影响调用方：record 从不抛出", () => {
    const recorder = createRecorder({ store: spyStore(() => true).store });
    assert.doesNotThrow(() => recorder.record(rec()));
  });
});

describe("审计事件：同步写，失败即抛", () => {
  test("audit 返回时事件已经写进存储；缺时间时补上", () => {
    const { store, audits } = spyStore();
    const recorder = createRecorder({ store, now: () => new Date("2026-12-26T02:00:00.000Z") });
    recorder.audit({ type: "activate", serviceId: "sales", version: 1, actorId: "alice" });
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0], { type: "activate", serviceId: "sales", version: 1, actorId: "alice", at: "2026-12-26T02:00:00.000Z" });
    recorder.audit({ type: "disable", serviceId: "sales", actorId: "alice", at: "2026-12-26T03:00:00.000Z" });
    assert.equal(audits[1]?.at, "2026-12-26T03:00:00.000Z");
  });

  test("写失败即抛：调用方据此拒绝操作，事件没有写进去", () => {
    const { store } = spyStore(undefined, true);
    const recorder = createRecorder({ store });
    assert.throws(() => recorder.audit({ type: "disable", serviceId: "sales", actorId: "alice" }), /审计库不可用/);
  });

  test("listAudit 按服务与类型过滤，最新的在前", async () => {
    const store = createMemoryMonitorStore();
    store.appendAudit({ type: "save", serviceId: "a", actorId: "alice", at: "2026-12-26T01:00:00.000Z" });
    store.appendAudit({ type: "disable", serviceId: "b", actorId: "alice", at: "2026-12-26T02:00:00.000Z" });
    store.appendAudit({ type: "activate", serviceId: "a", actorId: "root", at: "2026-12-26T03:00:00.000Z" });
    assert.deepEqual((await store.listAudit({ serviceId: "a" })).map((e) => e.type), ["activate", "save"]);
    assert.deepEqual((await store.listAudit({ type: "disable" })).map((e) => e.serviceId), ["b"]);
    assert.equal((await store.listAudit({ limit: 1 })).length, 1);
    assert.equal(store.auditSize(), 3);
  });
});

describe("调用记录：查询", () => {
  test("按服务、调用者、状态、错误码、时间范围过滤；开始时间新的在前；默认最多 100 条", async () => {
    const store = createMemoryMonitorStore();
    await store.append(rec({ runId: "a1", serviceId: "sales", callerId: "alice", startedAt: "2026-12-26T02:00:00.000Z" }));
    await store.append(rec({ runId: "a2", serviceId: "sales", callerId: "bob", status: "error", errorCode: "RATE", startedAt: "2026-12-26T03:00:00.000Z" }));
    await store.append(rec({ runId: "a3", serviceId: "orders", callerId: "alice", status: "error", errorCode: "INPUT", startedAt: "2026-12-26T04:00:00.000Z" }));
    await store.append(rec({ runId: "a4", serviceId: "orders", callerId: "system", status: "cancelled", startedAt: "2026-12-26T05:00:00.000Z" }));

    assert.deepEqual((await store.query({ serviceId: "sales" })).map((r) => r.runId), ["a2", "a1"]);
    assert.deepEqual((await store.query({ callerId: "alice" })).map((r) => r.runId), ["a3", "a1"]);
    assert.deepEqual((await store.query({ status: "error" })).map((r) => r.runId), ["a3", "a2"]);
    assert.deepEqual((await store.query({ errorCode: "INPUT" })).map((r) => r.runId), ["a3"]);
    assert.deepEqual((await store.query({ from: "2026-12-26T02:30:00.000Z", to: "2026-12-26T04:30:00.000Z" })).map((r) => r.runId), ["a3", "a2"]);
    assert.deepEqual((await store.query({ limit: 2 })).map((r) => r.runId), ["a4", "a3"]);
    assert.deepEqual(await store.query({ serviceId: "ghost" }), []);
  });

  test("时间比较按时间先后，不受 ISO 写法影响", async () => {
    const store = createMemoryMonitorStore();
    await store.append(rec({ runId: "x1", startedAt: "2026-12-26T02:00:00Z" }));
    await store.append(rec({ runId: "x2", startedAt: "2026-12-26T01:59:00Z" }));
    assert.deepEqual((await store.query({ from: "2026-12-26T02:00:00.000Z" })).map((r) => r.runId), ["x1"]);
    assert.deepEqual((await store.query({ to: "2026-12-26T02:00:00.000Z" })).map((r) => r.runId), ["x2"]);
  });

  test("同一条记录查询出来是副本", async () => {
    const store = createMemoryMonitorStore();
    await store.append(rec({ steps: { rows: { status: "ok", rows: 1, truncated: false, elapsedMs: 1, attempts: 1 } } }));
    const first = (await store.query({}))[0];
    assert.ok(first);
    first.steps.rows && (first.steps.rows.rows = 999);
    assert.equal((await store.query({}))[0]?.steps.rows?.rows, 1);
  });
});

describe("调用监控：统计", () => {
  const at = (minute: number, second = 0): string => `2026-12-26T02:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
  const atHour = (hour: number, minute: number, second = 0): string => `2026-12-26T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
  const records: CallRecord[] = [
    rec({ serviceId: "sales", elapsedMs: 10, startedAt: at(5) }),
    rec({ serviceId: "sales", status: "error", errorCode: "RATE", elapsedMs: 20, startedAt: at(35) }),
    rec({ serviceId: "orders", elapsedMs: 30, startedAt: at(50) }),
    rec({ serviceId: "sales", elapsedMs: 40, startedAt: atHour(3, 10) }),
    rec({ serviceId: "sales", status: "cancelled", elapsedMs: 5, startedAt: atHour(3, 20) }),
    rec({ serviceId: "orders", status: "error", errorCode: "INPUT", elapsedMs: 100, startedAt: atHour(4, 0) }),
    rec({ serviceId: "orders", elapsedMs: 999, startedAt: atHour(5, 0) }),
    rec({ serviceId: "orders", elapsedMs: 999, startedAt: atHour(1, 59) }),
  ];
  const query = { from: "2026-12-26T02:00:00.000Z", to: "2026-12-26T05:00:00.000Z" };

  test("分位数：最近邻秩法", () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.equal(quantile(values, 0.5), 10);
    assert.equal(quantile(values, 0.95), 19);
    assert.equal(quantile(values, 0.9), 18);
    assert.equal(quantile(values, 0), 1);
    assert.equal(quantile(values, 1), 20);
    assert.equal(quantile([], 0.5), null);
    assert.deepEqual([quantile([10, 20, 30], 0.5), quantile([10, 20, 30], 0.95)], [20, 30]);
    assert.equal(quantile([7], 0.95), 7);
    assert.throws(() => quantile(values, 1.5), RangeError);
  });

  test("按时间分桶的调用量与错误数、P50 与 P95；范围外的记录不算", () => {
    const stats = computeStats(records, query);
    assert.deepEqual(
      stats.buckets.map((b) => [b.start, b.end, b.calls, b.errors, b.p50Ms, b.p95Ms]),
      [
        ["2026-12-26T02:00:00.000Z", "2026-12-26T03:00:00.000Z", 3, 1, 20, 30],
        ["2026-12-26T03:00:00.000Z", "2026-12-26T04:00:00.000Z", 2, 0, 5, 40],
        ["2026-12-26T04:00:00.000Z", "2026-12-26T05:00:00.000Z", 1, 1, 100, 100],
      ],
    );
    assert.deepEqual(
      { calls: stats.calls, errors: stats.errors, errorRate: stats.errorRate, p50Ms: stats.p50Ms, p95Ms: stats.p95Ms, bucket: stats.bucket, from: stats.from, to: stats.to },
      { calls: 6, errors: 2, errorRate: 1 / 3, p50Ms: 20, p95Ms: 100, bucket: "hour", from: query.from, to: query.to },
    );
  });

  test("按错误码分布；取消没有错误码时按状态计", () => {
    assert.deepEqual(computeStats(records, query).byCode, { RATE: 1, INPUT: 1, cancelled: 1 });
  });

  test("按服务排行：调用量多的在前，并列时按标识", () => {
    assert.deepEqual(computeStats(records, query).byService, [
      { serviceId: "sales", calls: 4, errors: 1, errorRate: 0.25, p50Ms: 10, p95Ms: 40 },
      { serviceId: "orders", calls: 2, errors: 1, errorRate: 0.5, p50Ms: 30, p95Ms: 100 },
    ]);
  });

  test("只看一个服务", () => {
    const stats = computeStats(records, { ...query, serviceId: "orders" });
    assert.equal(stats.calls, 2);
    assert.deepEqual(stats.byService.map((s) => s.serviceId), ["orders"]);
    assert.deepEqual(stats.byCode, { INPUT: 1 });
  });

  test("没有调用的时间段：桶里是 0，分位数是空", () => {
    const stats = computeStats(records, { from: "2026-12-26T06:00:00.000Z", to: "2026-12-26T08:00:00.000Z" });
    assert.deepEqual(stats.buckets.map((b) => [b.calls, b.errors, b.errorRate, b.p50Ms, b.p95Ms]), [
      [0, 0, 0, null, null],
      [0, 0, 0, null, null],
    ]);
    assert.deepEqual([stats.calls, stats.errorRate, stats.p50Ms, stats.p95Ms, stats.byCode, stats.byService], [0, 0, null, null, {}, []]);
  });

  test("按分钟分桶；起点不对齐时从所在的整分钟开始", () => {
    const stats = computeStats(records, { from: "2026-12-26T02:34:30.000Z", to: "2026-12-26T02:36:30.000Z", bucket: "minute" });
    assert.deepEqual(
      stats.buckets.map((b) => [b.start, b.calls]),
      [
        ["2026-12-26T02:34:00.000Z", 0],
        ["2026-12-26T02:35:00.000Z", 1],
        ["2026-12-26T02:36:00.000Z", 0],
      ],
    );
  });

  test("按天分桶按上海时间划分一天", () => {
    const lateNight = [rec({ startedAt: "2026-12-26T17:00:00.000Z" }), rec({ startedAt: "2026-12-26T15:59:59.000Z" })];
    const stats = computeStats(lateNight, { from: "2026-12-25T16:00:00.000Z", to: "2026-12-27T16:00:00.000Z", bucket: "day" });
    assert.deepEqual(
      stats.buckets.map((b) => [b.start, b.calls]),
      [
        ["2026-12-25T16:00:00.000Z", 1],
        ["2026-12-26T16:00:00.000Z", 1],
      ],
    );
    const utc = computeStats(lateNight, { from: "2026-12-25T00:00:00.000Z", to: "2026-12-28T00:00:00.000Z", bucket: "day", tzOffsetMs: 0 });
    assert.equal(utc.buckets[1]?.calls, 2);
  });

  test("时间范围不合法：报错", () => {
    assert.throws(() => computeStats(records, { from: "2026-12-27T00:00:00.000Z", to: query.from }), RangeError);
    assert.throws(() => computeStats(records, { from: "昨天", to: query.to }), RangeError);
    assert.throws(() => computeStats(records, { from: "2020-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", bucket: "minute" }), RangeError);
  });
});

describe("调用记录：清理", () => {
  test("purgeBefore 删除开始时间早于截止时间的记录，返回删除的条数", async () => {
    const store = createMemoryMonitorStore();
    await store.append(rec({ runId: "old", startedAt: "2026-01-01T00:00:00.000Z" }));
    await store.append(rec({ runId: "edge", startedAt: "2026-06-01T00:00:00.000Z" }));
    await store.append(rec({ runId: "new", startedAt: "2026-12-26T00:00:00.000Z" }));
    assert.equal(await store.purgeBefore("2026-06-01T00:00:00.000Z"), 1);
    assert.deepEqual((await store.query({})).map((r) => r.runId), ["new", "edge"]);
    assert.equal(await store.purgeBefore("2020-01-01T00:00:00.000Z"), 0);
  });

  test("按月清理：保留天数之前的整月删除，截止日所在的月份整个保留", async () => {
    // 往前 90 天是 9 月 27 日：9 月 1 日（上海时间）之前的记录删除
    assert.equal(monthlyCutoff(new Date("2026-12-26T02:00:00.000Z"), 90), "2026-08-31T16:00:00.000Z");
    // 往前 10 天是 12 月 16 日：本月整个保留，只删 11 月及以前
    assert.equal(monthlyCutoff(new Date("2026-12-26T02:00:00.000Z"), 10), "2026-11-30T16:00:00.000Z");
    assert.equal(monthlyCutoff(new Date("2026-12-26T02:00:00.000Z"), 0), "2026-11-30T16:00:00.000Z");
    assert.throws(() => monthlyCutoff(new Date(), -1), RangeError);

    const store = createMemoryMonitorStore();
    await store.append(rec({ runId: "aug", startedAt: "2026-08-31T15:59:59.000Z" }));
    await store.append(rec({ runId: "sep", startedAt: "2026-08-31T16:00:00.000Z" }));
    await store.append(rec({ runId: "dec", startedAt: "2026-12-26T00:00:00.000Z" }));
    assert.equal(await purgeMonthly(store, 90, new Date("2026-12-26T02:00:00.000Z")), 1);
    assert.deepEqual((await store.query({})).map((r) => r.runId).sort(), ["dec", "sep"]);
  });
});
