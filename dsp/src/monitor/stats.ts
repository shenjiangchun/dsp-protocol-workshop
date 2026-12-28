/**
 * 调用监控的统计：按时间分桶的调用量与错误数、P50 与 P95 耗时（最近邻秩法）、按错误码分布、按服务排行。
 * 内存实现直接对记录做计算；MySQL 实现用 SQL 聚合，口径以这里为准。
 *
 * 两种用法：
 *   computeStats(records, query)        一批记录一次算完；
 *   createStatsAccumulator(query)       分几批喂给同一个累加器，最后取 result()。时间范围大、记录要分段读取时用（见 collect.ts）。
 * 两者的结果逐项相同：计数与分位数都不依赖记录的顺序。
 */
import type { CallRecord } from "../runtime-contract.ts";
import { DEFAULT_TZ_OFFSET_MS } from "./store.ts";

export type BucketSize = "minute" | "hour" | "day";

const BUCKET_MS: Readonly<Record<BucketSize, number>> = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
const MAX_BUCKETS = 5000;

export interface StatsQuery {
  /** ISO 时间，含。 */
  from: string;
  /** ISO 时间，不含。 */
  to: string;
  /** 分桶粒度，默认 hour。 */
  bucket?: BucketSize;
  serviceId?: string;
  /** 按天分桶时用来划分“一天”的时区偏移，默认上海时间。 */
  tzOffsetMs?: number;
  /** 只统计顶层的对外调用：被别的服务嵌套调用的记录（带 callerServiceId）不算。不给时全部统计。 */
  topLevelOnly?: boolean;
}

export interface Latency {
  /** 没有调用时为 null。 */
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface BucketStats extends Latency {
  /** ISO 时间，含。 */
  start: string;
  /** ISO 时间，不含。 */
  end: string;
  calls: number;
  errors: number;
  /** 错误数除以调用数；没有调用时为 0。 */
  errorRate: number;
}

export interface ServiceStats extends Latency {
  serviceId: string;
  calls: number;
  errors: number;
  errorRate: number;
}

export interface StatsResult extends Latency {
  from: string;
  to: string;
  bucket: BucketSize;
  calls: number;
  errors: number;
  errorRate: number;
  /** 命中缓存的调用次数（cached 为 true 的记录数），与 calls 同口径。 */
  cached: number;
  /** 时间上连续的桶，没有调用的桶里是 0。 */
  buckets: BucketStats[];
  /** 按错误码计数的分布。没有错误码的失败（例如取消）按状态计。 */
  byCode: Record<string, number>;
  /** 按调用量从多到少排行。 */
  byService: ServiceStats[];
}

interface Summary extends Latency {
  calls: number;
  errors: number;
  errorRate: number;
}

/** 一组记录的累计：计数与全部耗时值（分位数要排序，得留着）。 */
interface Tally {
  calls: number;
  errors: number;
  cached: number;
  elapsed: number[];
}

/**
 * 最近邻秩法：排序后取第 ceil(q × N) 个（从 1 数起）。没有数据时返回 null。
 */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  if (!(q >= 0 && q <= 1)) throw new RangeError("分位数必须在 0 到 1 之间");
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length)));
  return sorted[rank - 1] ?? null;
}

const newTally = (): Tally => ({ calls: 0, errors: 0, cached: 0, elapsed: [] });

function addTally(tally: Tally, rec: CallRecord): void {
  tally.calls += 1;
  if (rec.status === "error") tally.errors += 1;
  if (rec.cached === true) tally.cached += 1;
  tally.elapsed.push(rec.elapsedMs);
}

/** 不带缓存计数的汇总：按服务与按桶的形状历来如此，不加字段。 */
function summaryOf(tally: Tally): Summary {
  return { calls: tally.calls, errors: tally.errors, errorRate: tally.calls === 0 ? 0 : tally.errors / tally.calls, p50Ms: quantile(tally.elapsed, 0.5), p95Ms: quantile(tally.elapsed, 0.95) };
}

const codeOf = (rec: CallRecord): string => rec.errorCode ?? rec.status;

function toMs(iso: string, name: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`${name} 不是有效的 ISO 时间：${iso}`);
  return ms;
}

export interface StatsAccumulator {
  /** 喂一批记录。范围外与不属于所选服务的记录自动跳过，可以整批喂进来。 */
  add(records: readonly CallRecord[]): void;
  /** 到目前为止的统计结果。可以多次调用。 */
  result(): StatsResult;
}

/**
 * 一个时间范围的统计累加器。建的时候就校验范围与桶数（不合法直接抛 RangeError）。
 * 每条记录落到“总计、所在的服务、所在的桶”三个格子里各记一次。
 */
export function createStatsAccumulator(query: StatsQuery): StatsAccumulator {
  const from = toMs(query.from, "from");
  const to = toMs(query.to, "to");
  if (to < from) throw new RangeError("to 不能早于 from");
  const bucket = query.bucket ?? "hour";
  const bucketMs = BUCKET_MS[bucket];
  const offset = bucket === "day" ? (query.tzOffsetMs ?? DEFAULT_TZ_OFFSET_MS) : 0;

  // 桶的边界对齐到整点；按天时对齐到当地零点（当地比 UTC 快 offset 毫秒，当地零点是 UTC 的零点减 offset）。
  const first = Math.floor((from + offset) / bucketMs) * bucketMs - offset;
  const count = Math.ceil((to - first) / bucketMs);
  if (count > MAX_BUCKETS) {
    throw new RangeError(`时间范围太大：会分成 ${count} 个桶，最多 ${MAX_BUCKETS} 个；换更大的分桶粒度`);
  }

  const total = newTally();
  const byService = new Map<string, Tally>();
  const byBucket: Tally[] = Array.from({ length: count }, newTally);
  const byCode: Record<string, number> = {};

  return {
    add(records) {
      for (const rec of records) {
        const ms = Date.parse(rec.startedAt);
        if (Number.isNaN(ms) || ms < from || ms >= to) continue;
        if (query.serviceId !== undefined && rec.serviceId !== query.serviceId) continue;
        if (query.topLevelOnly === true && rec.callerServiceId !== undefined) continue;
        addTally(total, rec);
        let service = byService.get(rec.serviceId);
        if (service === undefined) {
          service = newTally();
          byService.set(rec.serviceId, service);
        }
        addTally(service, rec);
        // 范围内的记录一定落在某个桶里（桶从 first 铺到 to）；夹一下以防万一
        const index = Math.min(count - 1, Math.max(0, Math.floor((ms - first) / bucketMs)));
        const slot = byBucket[index];
        if (slot !== undefined) addTally(slot, rec);
        if (rec.status !== "ok") {
          const code = codeOf(rec);
          byCode[code] = (byCode[code] ?? 0) + 1;
        }
      }
    },
    result() {
      const services: ServiceStats[] = [...byService.entries()]
        .map(([serviceId, tally]) => ({ serviceId, ...summaryOf(tally) }))
        .sort((a, b) => b.calls - a.calls || a.serviceId.localeCompare(b.serviceId));
      const buckets: BucketStats[] = byBucket.map((tally, index) => {
        const start = first + index * bucketMs;
        return { start: new Date(start).toISOString(), end: new Date(start + bucketMs).toISOString(), ...summaryOf(tally) };
      });
      const { errorRate, p50Ms, p95Ms } = summaryOf(total);
      return { from: query.from, to: query.to, bucket, calls: total.calls, errors: total.errors, errorRate, p50Ms, p95Ms, cached: total.cached, buckets, byCode, byService: services };
    },
  };
}

/** 对一段时间内的记录做统计。 */
export function computeStats(records: readonly CallRecord[], query: StatsQuery): StatsResult {
  const accumulator = createStatsAccumulator(query);
  accumulator.add(records);
  return accumulator.result();
}
