/**
 * 调用记录、监控指标、审计事件的视图组装。
 */
import type { AuditEvent, CallRecord } from "../../runtime-contract.ts";
import type { ConsoleState } from "./state.ts";
import type { AuditRow, Bucket, CallRow, MonitorView, ServiceStat } from "./types.ts";
import { ERROR_LABEL } from "./views.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** 页面上可选的几档时间范围。 */
export type RangeKey = "24h" | "7d" | "30d" | "90d";

const RANGE_MS: Readonly<Record<RangeKey, number>> = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY, "90d": 90 * DAY };

export const RANGE_KEYS: readonly RangeKey[] = ["24h", "7d", "30d", "90d"];

export const isRangeKey = (value: unknown): value is RangeKey => typeof value === "string" && (RANGE_KEYS as readonly string[]).includes(value);

export interface Range {
  from: string;
  to: string;
  bucket: "hour" | "day";
}

/**
 * 时间范围：range=24h｜7d｜30d｜90d 按档取（到当前时刻）；没有 range 时看 from、to（ISO 时间）；都没有是近 7 天。
 * 跨度超过 36 小时按天分桶，所以 30 天、90 天天然是按天的桶。
 */
export function rangeOf(query: Record<string, string | string[]>): Range {
  const now = Date.now();
  const num = (key: string): number | undefined => {
    const raw = query[key];
    if (raw === undefined) return undefined;
    const ms = Date.parse(String(raw));
    return Number.isNaN(ms) ? undefined : ms;
  };
  const key = isRangeKey(query.range) ? query.range : undefined;
  const fromMs = key === undefined ? num("from") ?? now - 7 * DAY : now - RANGE_MS[key];
  const toMs = key === undefined ? num("to") ?? now : now;
  const bucket: Range["bucket"] = toMs - fromMs > 36 * HOUR ? "day" : "hour";
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), bucket };
}

export async function serviceNames(state: ConsoleState): Promise<Map<string, string>> {
  return new Map((await state.runtime.registry.listServices()).map((service) => [service.id, service.name]));
}

/** 调用记录 → 页面行。步骤的工具名按版本从计划里取，同一个版本只查一次。 */
export async function callRows(state: ConsoleState, records: readonly CallRecord[], names: ReadonlyMap<string, string>): Promise<CallRow[]> {
  const tools = new Map<string, Record<string, string>>();
  for (const key of new Set(records.map((record) => `${record.serviceId}@${record.version}`))) {
    const [serviceId = "", version = "0"] = key.split("@");
    const record = await state.runtime.registry.getVersion(serviceId, Number(version));
    if (record?.plan === undefined) continue;
    tools.set(key, Object.fromEntries(Object.values(record.plan.stepIndex).map((step) => [step.id, step.tool])));
  }
  return records.map((record): CallRow => {
    const row: CallRow = {
      runId: record.runId,
      serviceId: record.serviceId,
      serviceName: names.get(record.serviceId) ?? record.serviceId,
      version: record.version,
      trigger: record.trigger,
      callerId: record.callerId,
      status: record.status,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      elapsedMs: record.elapsedMs,
      steps: Object.entries(record.steps).map(([stepId, meta]) => ({
        stepId, tool: tools.get(`${record.serviceId}@${record.version}`)?.[stepId] ?? "", status: meta.status, rows: meta.rows, truncated: meta.truncated, elapsedMs: meta.elapsedMs,
      })),
      dbCalls: record.dbCalls,
      httpCalls: record.httpCalls,
    };
    if (record.errorCode !== undefined) row.errorCode = record.errorCode;
    if (record.cached !== undefined) row.cached = record.cached;
    if (record.callerServiceId !== undefined) {
      row.callerServiceId = record.callerServiceId;
      row.callerServiceName = names.get(record.callerServiceId) ?? record.callerServiceId;
    }
    return row;
  });
}

/**
 * 监控页的数据：统计指标、错误分布、服务排行、分桶趋势与缓存命中率。嵌套调用不计入总数。
 * 全部从聚合统计里取，不读原始记录：时间范围大到记录数超过一次读取的上限（30 天、90 天）时数字也不会偏小。
 * 口径：次数、错误、缓存、趋势只算对外调用（顶层）；P50、P95、错误分布、服务排行的调用数含嵌套调用。
 */
export async function monitorView(state: ConsoleState, range: Range, serviceId: string | undefined): Promise<MonitorView> {
  const names = await serviceNames(state);
  const scope = serviceId === undefined ? {} : { serviceId };
  const stats = await state.runtime.stats({ from: range.from, to: range.to, bucket: range.bucket, ...scope });
  const top = await state.runtime.stats({ from: range.from, to: range.to, bucket: range.bucket, ...scope, topLevelOnly: true });
  // 每个服务被嵌套调用的次数 = 全部调用 − 对外调用
  const topCalls = new Map(top.byService.map((item) => [item.serviceId, item.calls]));
  return {
    from: range.from,
    to: range.to,
    bucket: range.bucket,
    calls: top.calls,
    nestedCalls: stats.calls - top.calls,
    errors: top.errors,
    errorRate: top.errorRate,
    p50Ms: stats.p50Ms,
    p95Ms: stats.p95Ms,
    cacheRate: top.calls === 0 ? 0 : top.cached / top.calls,
    byCode: Object.entries(stats.byCode)
      .filter(([code]) => code !== "ok")
      .sort((a, b) => b[1] - a[1])
      .map(([code, count]) => ({ code, label: ERROR_LABEL[code] ?? code, count })),
    byService: stats.byService.map((item): ServiceStat => ({ ...item, nested: item.calls - (topCalls.get(item.serviceId) ?? 0), name: names.get(item.serviceId) ?? item.serviceId })).sort((a, b) => b.calls - a.calls),
    // 趋势的柱高只数对外调用，耗时也是对外调用的分位数
    buckets: top.buckets.map((bucket): Bucket => ({ ...bucket })),
    services: [...names.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** 审计事件 → 页面行：服务名与操作人名换成中文名。 */
export function auditRows(state: ConsoleState, events: readonly AuditEvent[], names: ReadonlyMap<string, string>): AuditRow[] {
  const people = new Map(state.users.map((user) => [user.id, user.name]));
  return events.map((event) => ({
    type: event.type,
    serviceId: event.serviceId,
    serviceName: names.get(event.serviceId) ?? event.serviceId,
    ...(event.version === undefined ? {} : { version: event.version }),
    actorId: people.get(event.actorId) ?? event.actorId,
    at: event.at,
    ...(event.detail === undefined ? {} : { detail: event.detail }),
  }));
}
