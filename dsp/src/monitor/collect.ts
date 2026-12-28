/**
 * 分段读取统计：时间范围里可能有比一次读取上限更多的记录（运行期一次最多读 STATS_QUERY_LIMIT 条）。
 * 截断了事会让 30 天、90 天这种大范围的次数、错误数、趋势都偏小，所以这里分段读：
 *
 *   1. 先把整个范围读一次（limit 条）。没读满，就是全部记录，直接算完。
 *   2. 读满了说明可能被截断：把时间窗对半劈开，两半各读一次；哪一半又读满就继续劈。
 *   3. 读不满的窗口交给同一个累加器（createStatsAccumulator）。计数、分位数、分桶都与一次读完全部记录逐项相同。
 *
 * 读满的那一批直接丢掉不进累加器，所以同一条记录不会被数两遍。窗口窄到 1 毫秒还读满时没法再分，报错而不是悄悄少算。
 * 存储的 query 按开始时间倒序返回，from 含、to 不含，劈开的两个窗口在 mid 处不重不漏。
 */
import { createStatsAccumulator } from "./stats.ts";
import type { StatsQuery, StatsResult } from "./stats.ts";
import type { CallQuery, MonitorStore } from "./types.ts";

/** 统计要读记录时用得到的那一个方法。 */
export type StatsSource = Pick<MonitorStore, "query">;

export interface CollectOptions {
  /** 一次最多读多少条，就是运行期的 STATS_QUERY_LIMIT。 */
  limit: number;
}

export async function collectStats(source: StatsSource, query: StatsQuery, options: CollectOptions): Promise<StatsResult> {
  const { limit } = options;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError("读取上限必须是正整数");
  // 先建累加器：范围与桶数不合法在建的时候就报错，不至于读了一半才发现
  const accumulator = createStatsAccumulator(query);
  const iso = (ms: number): string => new Date(ms).toISOString();
  const pending: Array<[number, number]> = [[Date.parse(query.from), Date.parse(query.to)]];
  const base: CallQuery = { serviceId: query.serviceId, limit };
  while (pending.length > 0) {
    const window = pending.pop();
    if (window === undefined) break;
    const [from, to] = window;
    const records = await source.query({ ...base, from: iso(from), to: iso(to) });
    if (records.length >= limit) {
      if (to - from <= 1) throw new RangeError(`同一毫秒内的调用记录超过了读取上限 ${limit} 条，没法再分段；把时间范围缩小一些`);
      const mid = from + Math.floor((to - from) / 2);
      // 后进先出：右半先压栈，左半先读，读的顺序就是时间从早到晚
      pending.push([mid, to], [from, mid]);
      continue;
    }
    accumulator.add(records);
  }
  return accumulator.result();
}
