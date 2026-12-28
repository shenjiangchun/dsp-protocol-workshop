// 监控的 30 天与 90 天（走真实的 HTTP 接口）：范围参数、按天分桶、大范围下统计不截断、合成历史的时长选项。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { rangeOf } from "../src/adapters/console/monitor.ts";
import type { MonitorView } from "../src/adapters/console/types.ts";
import { DEFAULT_HISTORY_DAYS, historyDaysOf, MAX_HISTORY_DAYS } from "../src/adapters/console/seed.ts";
import { STATS_QUERY_LIMIT } from "../src/adapters/runtime.ts";
import type { CallRecord } from "../src/monitor/types.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("监控：时间范围参数", () => {
  it("range=24h｜7d｜30d｜90d 按档取到当前时刻；30 天、90 天按天分桶，24 小时按小时", () => {
    const before = Date.now();
    const day = rangeOf({ range: "30d" });
    const after = Date.now();
    assert.equal(day.bucket, "day");
    const from = Date.parse(day.from);
    const to = Date.parse(day.to);
    assert.ok(to - from >= 30 * DAY - 1_000 && to - from <= 30 * DAY + 1_000, `30 天：实际 ${(to - from) / DAY} 天`);
    assert.ok(to >= before && to <= after, "到当前时刻");
    assert.equal(rangeOf({ range: "90d" }).bucket, "day");
    assert.ok(Date.parse(rangeOf({ range: "90d" }).to) - Date.parse(rangeOf({ range: "90d" }).from) >= 90 * DAY - 1_000);
    assert.equal(rangeOf({ range: "24h" }).bucket, "hour");
    assert.equal(rangeOf({ range: "7d" }).bucket, "day");
  });

  it("没有 range 时沿用 from、to；都不给是近 7 天；不认识的 range 当作没给；range 优先于 from", () => {
    const now = Date.now();
    const custom = rangeOf({ from: new Date(now - 2 * HOUR).toISOString(), to: new Date(now).toISOString() });
    assert.equal(custom.bucket, "hour");
    assert.equal(Date.parse(custom.from), now - 2 * HOUR);
    const fallback = rangeOf({});
    assert.ok(Math.abs(Date.parse(fallback.from) - (Date.now() - 7 * DAY)) < 1_000);
    assert.equal(fallback.bucket, "day");
    assert.equal(rangeOf({ range: "abc" }).bucket, "day");
    assert.ok(Math.abs(Date.parse(rangeOf({ range: "abc" }).from) - (Date.now() - 7 * DAY)) < 1_000);
    const both = rangeOf({ range: "30d", from: new Date(now - 2 * HOUR).toISOString() });
    assert.ok(Math.abs(Date.parse(both.from) - (Date.now() - 30 * DAY)) < 1_000);
    assert.equal(rangeOf({ from: "昨天" }).bucket, "day", "解析不了的 from 当作没给");
    assert.equal(rangeOf({ range: ["30d", "7d"] }).bucket, "day", "重复给的 range 当作没给，与别的查询参数一致");
    assert.ok(Math.abs(Date.parse(rangeOf({ range: ["30d"] }).from) - (Date.now() - 7 * DAY)) < 1_000);
  });
});

describe("监控：合成的调用历史", () => {
  it("天数：没给是 7 天；给了就用它；不合法直接报错（环境变量 DSP_HISTORY_DAYS 由 platform/config.ts 读，见 platform-config 测试）", () => {
    assert.equal(historyDaysOf(undefined), DEFAULT_HISTORY_DAYS);
    assert.equal(historyDaysOf(90), 90);
    assert.equal(historyDaysOf(MAX_HISTORY_DAYS), MAX_HISTORY_DAYS);
    for (const bad of [0, -1, 1.5, MAX_HISTORY_DAYS + 1, Number.NaN]) assert.throws(() => historyDaysOf(bad), RangeError, String(bad));
  });

  it("默认 7 天的合成结果与显式给 7 天逐条相同；90 天的记录数大约是 7 天的十几倍，且最近 7 天落在 90 天的范围里", async () => {
    const now = new Date("2026-12-27T10:30:00.000Z");
    const week = await createConsoleState({ history: true, now: () => now });
    const explicit = await createConsoleState({ history: true, now: () => now, historyDays: 7 });
    const quarter = await createConsoleState({ history: true, now: () => now, historyDays: 90 });
    const everything = (state: { runtime: { ports: { monitorStore: { query(query: { limit: number }): Promise<CallRecord[]> } } } }): Promise<CallRecord[]> =>
      state.runtime.ports.monitorStore.query({ limit: 1_000_000 });
    const a = await everything(week);
    assert.deepEqual(await everything(explicit), a);
    assert.ok(a.length > 500 && a.length < 5_000, `7 天的记录数 ${a.length}`);
    const all = await everything(quarter);
    const nowMs = Date.parse(now.toISOString());
    const oldest = Date.parse(all.at(-1)?.startedAt ?? "");
    assert.ok(nowMs - oldest > 89 * DAY, "最早的一条在 89 天之前");
    assert.ok(all.length > a.length * 10, `90 天的记录数 ${all.length} 应远多于 7 天的 ${a.length}`);
    // 最旧的一周调用量比最新的一周少：长期缓涨
    const inWeek = (records: readonly CallRecord[], end: number): number => records.filter((record) => Date.parse(record.startedAt) < end && Date.parse(record.startedAt) >= end - 7 * DAY).length;
    assert.ok(inWeek(all, nowMs) > inWeek(all, oldest + 7 * DAY) * 1.1, "最新一周应比最旧一周多出 10% 以上");
    // 命中缓存的记录只出现在能缓存的版本上：各大区销售汇总没配缓存时长，网关不缓存，演示历史里也不能有
    const cachedOf = (id: string): number => all.filter((record) => record.serviceId === id && record.cached === true).length;
    assert.equal(cachedOf("sales.region.summary"), 0, "不缓存的版本没有命中缓存的记录");
    assert.ok(cachedOf("customer.sales.rank") > 0, "配了缓存时长的版本有命中缓存的记录");
    assert.equal(cachedOf("sales.region.brief"), 0, "没配缓存时长的版本不会命中缓存");
  });
});

describe("监控：接口上的 30 天与 90 天", () => {
  let handle: ConsoleHandle;
  let base: string;

  const monitor = async (query: string): Promise<MonitorView> => {
    const response = await fetch(`${base}/console/api/monitor${query}`, { headers: { cookie: "dsp_session=alice-token" } });
    assert.equal(response.status, 200);
    return (await response.json()) as MonitorView;
  };

  before(async () => {
    handle = await startConsole({ port: 0, historyDays: 90 });
    base = handle.url;
  });
  after(async () => {
    await handle.close();
  });

  it("近 90 天：按天分桶，桶数在 90 到 91 之间；指标卡、趋势、服务排行口径一致；比 30 天、7 天都多", async () => {
    const quarter = await monitor("?range=90d");
    assert.equal(quarter.bucket, "day");
    assert.ok(quarter.buckets.length >= 90 && quarter.buckets.length <= 91, `桶数 ${quarter.buckets.length}`);
    assert.ok(quarter.calls > 10_000, `90 天的对外调用 ${quarter.calls}`);
    // hitsRequired：命中缓存只落在配了缓存的排行服务上（约 6% 的调用），24 小时的窗口赶上夜里可能一次都没有，这一档不要求大于 0
    const check = (view: MonitorView, name: string, hitsRequired = true): void => {
      assert.equal(view.calls + view.nestedCalls, view.byService.reduce((sum, item) => sum + item.calls, 0), `${name}：对外 + 嵌套 = 各服务调用之和`);
      assert.equal(view.byService.reduce((sum, item) => sum + item.nested, 0), view.nestedCalls, `${name}：各服务嵌套之和`);
      assert.equal(view.buckets.reduce((sum, bucket) => sum + bucket.calls, 0), view.calls, `${name}：趋势各桶之和 = 对外调用`);
      assert.equal(view.buckets.reduce((sum, bucket) => sum + bucket.errors, 0), view.errors, `${name}：趋势各桶错误之和`);
      assert.ok(view.cacheRate >= 0 && view.cacheRate <= 1 && (!hitsRequired || view.cacheRate > 0), `${name}：缓存命中率 ${view.cacheRate}`);
      assert.ok(view.p50Ms !== null && view.p95Ms !== null && (view.p95Ms ?? 0) >= (view.p50Ms ?? 0));
    };
    check(quarter, "90 天");
    const month = await monitor("?range=30d");
    assert.equal(month.bucket, "day");
    assert.ok(month.buckets.length >= 30 && month.buckets.length <= 31);
    check(month, "30 天");
    const week = await monitor("");
    check(week, "7 天");
    const day = await monitor("?range=24h");
    assert.equal(day.bucket, "hour");
    assert.equal(day.bucket, "hour");
    assert.ok(day.buckets.length >= 24 && day.buckets.length <= 25);
    check(day, "24 小时", false);
    assert.ok(quarter.calls > month.calls && month.calls > week.calls && week.calls > day.calls, [day.calls, week.calls, month.calls, quarter.calls].join(" < "));
    assert.ok(quarter.nestedCalls > 0 && quarter.byService.some((item) => item.nested > 0), "简报嵌套调用汇总的记录单列");
    // 每天一个桶：桶的开始时刻对齐到上海时间零点
    assert.ok(quarter.buckets.every((bucket) => new Date(bucket.start).getUTCHours() === 16 && new Date(bucket.start).getUTCMinutes() === 0));
  });

  it("只看一个服务的 90 天；不认识的 range 当作 7 天；from、to 仍然可用", async () => {
    const one = await monitor("?range=90d&serviceId=sales.region.summary");
    assert.ok(one.byService.every((item) => item.serviceId === "sales.region.summary"));
    assert.ok(one.calls > 5_000);
    assert.equal(one.calls, one.byService.reduce((sum, item) => sum + item.calls, 0) - one.nestedCalls);
    const bogus = await monitor("?range=sometimes");
    assert.ok(bogus.buckets.length >= 7 && bogus.buckets.length <= 8);
    const custom = await monitor(`?from=${encodeURIComponent(new Date(Date.now() - 90 * DAY).toISOString())}`);
    assert.equal(custom.bucket, "day");
    assert.equal(custom.calls + custom.nestedCalls, custom.byService.reduce((sum, item) => sum + item.calls, 0));
  });

  it("记录数超过一次读取的上限（10 万条）时统计不截断：runtime.stats 分段读，总数是对的", async () => {
    const state = await createConsoleState({ history: false });
    const store = state.runtime.ports.monitorStore;
    const total = STATS_QUERY_LIMIT + 20_000;
    const from = Date.parse("2026-11-01T00:00:00.000Z");
    const batch: CallRecord[] = [];
    const flush = async (): Promise<void> => {
      for (const record of batch) await store.append(record);
      batch.length = 0;
    };
    for (let index = 0; index < total; index++) {
      const startedAt = from + Math.floor(index / 100) * 1_000;
      batch.push({
        runId: `x${index}`, serviceId: index % 2 === 0 ? "sales.region.summary" : "sales.region.brief", version: 1, trigger: "api", callerId: "bob",
        status: index % 50 === 0 ? "error" : "ok", startedAt: new Date(startedAt).toISOString(), endedAt: new Date(startedAt + 20).toISOString(), elapsedMs: 20 + (index % 5),
        steps: {}, dbCalls: 1, httpCalls: 0, ...(index % 50 === 0 ? { errorCode: "INPUT" as const } : {}), ...(index % 3 === 0 ? { callerServiceId: "sales.region.brief" } : {}),
      });
      if (batch.length >= 5_000) await flush();
    }
    await flush();
    const query = { from: new Date(from).toISOString(), to: new Date(from + 3 * HOUR).toISOString(), bucket: "day" as const };
    const stats = await state.runtime.stats(query);
    assert.equal(stats.calls, total, "一次只能读 10 万条，分段读之后总数不少");
    assert.equal(stats.byService.reduce((sum, item) => sum + item.calls, 0), total);
    assert.equal(stats.errors, Math.ceil(total / 50));
    const top = await state.runtime.stats({ ...query, topLevelOnly: true });
    assert.ok(top.calls < total, "嵌套调用的记录被排除");
    assert.equal(top.byService.reduce((sum, item) => sum + item.calls, 0), top.calls);
    const narrow = await state.runtime.stats({ from: new Date(from).toISOString(), to: new Date(from + 1_000).toISOString() });
    assert.equal(narrow.calls, 100, "范围小的时候一次读得完");
  });
});
