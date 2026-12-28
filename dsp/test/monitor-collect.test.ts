// 大范围统计不截断（monitor/stats.ts 的累加器与 monitor/collect.ts 的分段读取）。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectStats } from "../src/monitor/collect.ts";
import type { StatsSource } from "../src/monitor/collect.ts";
import { createMemoryMonitorStore } from "../src/monitor/store.ts";
import { computeStats, createStatsAccumulator } from "../src/monitor/stats.ts";
import type { StatsQuery } from "../src/monitor/stats.ts";
import type { CallQuery, CallRecord } from "../src/monitor/types.ts";

const T0 = Date.parse("2026-12-20T00:00:00.000Z");

/** 第 index 条记录：开始时间错开 offsetMs，落在第 index % 10 个小时里。 */
function rec(index: number, extra: Partial<CallRecord> = {}): CallRecord {
  const startedAt = T0 + (index % 10) * 3_600_000 + Math.floor(index / 10) * 1_000;
  const elapsedMs = 50 + (index % 7) * 10;
  const record: CallRecord = {
    runId: `r${index}`, serviceId: index % 3 === 0 ? "sales" : "orders", version: 1, trigger: "api", callerId: "bob",
    status: index % 11 === 0 ? "error" : "ok", startedAt: new Date(startedAt).toISOString(), endedAt: new Date(startedAt + elapsedMs).toISOString(),
    elapsedMs, steps: {}, dbCalls: 1, httpCalls: 0,
  };
  if (index % 11 === 0) record.errorCode = "INPUT";
  if (index % 5 === 0) record.cached = true;
  if (index % 4 === 0) record.callerServiceId = "brief";
  return { ...record, ...extra };
}

const QUERY: StatsQuery = { from: new Date(T0).toISOString(), to: new Date(T0 + 10 * 3_600_000).toISOString(), bucket: "hour" };

/** 假的存储：按开始时间倒序、尊重 limit，并数一数读了几次。 */
function fakeStore(records: readonly CallRecord[]): StatsSource & { reads: CallQuery[] } {
  const store = {
    reads: [] as CallQuery[],
    async query(q: CallQuery) {
      store.reads.push(q);
      const from = q.from === undefined ? undefined : Date.parse(q.from);
      const to = q.to === undefined ? undefined : Date.parse(q.to);
      return records
        .filter((record) => (q.serviceId === undefined || record.serviceId === q.serviceId) && (from === undefined || Date.parse(record.startedAt) >= from) && (to === undefined || Date.parse(record.startedAt) < to))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
        .slice(0, Math.max(0, q.limit ?? 100));
    },
  };
  return store;
}

describe("统计：累加器", () => {
  it("分几批喂、打乱顺序，结果与一次算完逐项相同", () => {
    const records = Array.from({ length: 300 }, (_, index) => rec(index));
    const once = computeStats(records, QUERY);
    const accumulator = createStatsAccumulator(QUERY);
    const shuffled = [...records].sort(() => Math.random() - 0.5);
    for (let i = 0; i < shuffled.length; i += 37) accumulator.add(shuffled.slice(i, i + 37));
    assert.deepEqual(accumulator.result(), once);
    // result() 可以反复调用，不会重复累计
    assert.deepEqual(accumulator.result(), once);
  });

  it("缓存命中次数单独计数；只统计对外调用时嵌套调用的记录不算", () => {
    const records = Array.from({ length: 40 }, (_, index) => rec(index));
    const all = computeStats(records, QUERY);
    assert.equal(all.cached, records.filter((record) => record.cached === true).length);
    const top = computeStats(records, { ...QUERY, topLevelOnly: true });
    const outer = records.filter((record) => record.callerServiceId === undefined);
    assert.equal(top.calls, outer.length);
    assert.equal(top.cached, outer.filter((record) => record.cached === true).length);
    assert.ok(top.calls < all.calls, "嵌套调用的记录被排除");
    assert.equal(top.byService.reduce((sum, item) => sum + item.calls, 0), top.calls);
    assert.equal(top.buckets.reduce((sum, bucket) => sum + bucket.calls, 0), top.calls);
    assert.equal(computeStats([], QUERY).cached, 0);
    // 按服务的形状不变：不带 cached
    assert.deepEqual(Object.keys(all.byService[0] ?? {}).sort(), ["serviceId", "calls", "errors", "errorRate", "p50Ms", "p95Ms"].sort());
  });

  it("范围与桶数在建累加器时就校验", () => {
    assert.throws(() => createStatsAccumulator({ from: QUERY.to, to: QUERY.from }), RangeError);
    assert.throws(() => createStatsAccumulator({ from: "昨天", to: QUERY.to }), RangeError);
    assert.throws(() => createStatsAccumulator({ from: "2020-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", bucket: "minute" }), RangeError);
  });
});

describe("统计：分段读取", () => {
  it("记录比一次读取的上限多：劈开时间窗分几次读，总数、分位数、分桶都与读完全部记录相同", async () => {
    const records = Array.from({ length: 2_500 }, (_, index) => rec(index));
    const store = fakeStore(records);
    const result = await collectStats(store, QUERY, { limit: 1_000 });
    assert.equal(result.calls, 2_500);
    assert.deepEqual(result, computeStats(records, QUERY));
    // 第一次读满 → 劈成两半，各 1_250 条又读满 → 再劈成四个 625 条的窗口；共 1 + 2 + 4 = 7 次
    assert.equal(store.reads.length, 7);
    assert.equal(store.reads[0]?.limit, 1_000);
    const span = (q: CallQuery): number => Date.parse(q.to ?? "") - Date.parse(q.from ?? "");
    // 先读左半再读右半：第二次读的是前五个小时
    assert.deepEqual([store.reads[1]?.from, store.reads[1]?.to], [QUERY.from, new Date(T0 + 5 * 3_600_000).toISOString()]);
    // 两半、四个 quarter 首尾相接、不重不漏
    const windowsOf = (hours: number): Array<[string, string]> => store.reads.filter((q) => span(q) === hours * 3_600_000).map((q) => [q.from ?? "", q.to ?? ""] as [string, string]).sort();
    assert.deepEqual(windowsOf(5), [[QUERY.from, new Date(T0 + 5 * 3_600_000).toISOString()], [new Date(T0 + 5 * 3_600_000).toISOString(), QUERY.to]]);
    assert.deepEqual(windowsOf(2.5), [
      [QUERY.from, new Date(T0 + 2.5 * 3_600_000).toISOString()],
      [new Date(T0 + 2.5 * 3_600_000).toISOString(), new Date(T0 + 5 * 3_600_000).toISOString()],
      [new Date(T0 + 5 * 3_600_000).toISOString(), new Date(T0 + 7.5 * 3_600_000).toISOString()],
      [new Date(T0 + 7.5 * 3_600_000).toISOString(), QUERY.to],
    ]);
  });

  it("没读满就是全部：只读一次；总数恰好等于上限时多半一次，结果仍正确", async () => {
    const records = Array.from({ length: 300 }, (_, index) => rec(index));
    const store = fakeStore(records);
    assert.deepEqual(await collectStats(store, QUERY, { limit: 1_000 }), computeStats(records, QUERY));
    assert.equal(store.reads.length, 1);
    const exact = fakeStore(records);
    assert.deepEqual(await collectStats(exact, QUERY, { limit: 300 }), computeStats(records, QUERY));
    assert.equal(exact.reads.length, 3);
    assert.deepEqual(await collectStats(fakeStore([]), QUERY, { limit: 10 }), computeStats([], QUERY));
  });

  it("只看一个服务、只看对外调用：筛选条件交给存储，嵌套调用的记录在累加时排除", async () => {
    const records = Array.from({ length: 600 }, (_, index) => rec(index));
    const store = fakeStore(records);
    const result = await collectStats(store, { ...QUERY, serviceId: "orders", topLevelOnly: true }, { limit: 100 });
    assert.ok(store.reads.every((q) => q.serviceId === "orders"));
    assert.deepEqual(result, computeStats(records, { ...QUERY, serviceId: "orders", topLevelOnly: true }));
    assert.equal(result.calls, records.filter((record) => record.serviceId === "orders" && record.callerServiceId === undefined).length);
  });

  it("同一毫秒里的记录超过上限，窗口没法再劈：报错，不悄悄少算", async () => {
    const sameMs = Array.from({ length: 12 }, (_, index) => rec(index, { startedAt: new Date(T0 + 1_000).toISOString() }));
    await assert.rejects(collectStats(fakeStore(sameMs), QUERY, { limit: 10 }), RangeError);
  });

  it("上限与范围不合法：还没读就报错", async () => {
    const store = fakeStore([]);
    await assert.rejects(collectStats(store, QUERY, { limit: 0 }), RangeError);
    await assert.rejects(collectStats(store, QUERY, { limit: 1.5 }), RangeError);
    await assert.rejects(collectStats(store, { from: QUERY.to, to: QUERY.from }, { limit: 10 }), RangeError);
    assert.equal(store.reads.length, 0);
  });

  it("内存存储：30 天、每天上千条，分段读与一次读完全部记录的结果相同", async () => {
    const store = createMemoryMonitorStore();
    const records = Array.from({ length: 3_000 }, (_, index) => rec(index));
    for (const record of records) await store.append(record);
    const limit = 700;
    const result = await collectStats(store, QUERY, { limit });
    assert.equal(result.calls, 3_000);
    assert.deepEqual(result, computeStats(records, QUERY));
    assert.ok((await store.query({ from: QUERY.from, to: QUERY.to, limit })).length === 700, "这个用例里一次读确实读不满全部记录");
  });
});
