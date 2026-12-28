/**
 * 调用记录存储的内存实现，以及按月清理的算法。本机开发与测试用；生产换成 MySQL 实现（SQL 聚合）。
 *
 * 追加记录时只保留 CallRecord 的字段：步骤信息只留运行信息（状态、行数、是否截断、耗时、尝试次数），
 * 样本与原始行一律丢弃。
 */
import type { StepMeta } from "../core/types.ts";
import type { AuditEvent, CallRecord } from "../runtime-contract.ts";
import type { AuditQuery, CallQuery, MonitorStore } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 上海时间相对 UTC 的偏移。按月清理以它划分月份。 */
export const DEFAULT_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
const DEFAULT_QUERY_LIMIT = 100;

function sanitizeStep(meta: StepMeta): StepMeta {
  return {
    status: meta.status,
    rows: meta.rows ?? null,
    truncated: meta.truncated === true,
    elapsedMs: meta.elapsedMs ?? 0,
    attempts: meta.attempts ?? 1,
  };
}

/** 只保留约定的字段。传入的对象里多出来的东西（产物、样本、凭据）都不会留下。 */
export function sanitizeRecord(rec: CallRecord): CallRecord {
  const steps: Record<string, StepMeta> = {};
  for (const [stepId, meta] of Object.entries(rec.steps ?? {})) steps[stepId] = sanitizeStep(meta);
  const out: CallRecord = {
    runId: rec.runId,
    serviceId: rec.serviceId,
    version: rec.version,
    trigger: rec.trigger,
    callerId: rec.callerId,
    status: rec.status,
    startedAt: rec.startedAt,
    endedAt: rec.endedAt,
    elapsedMs: rec.elapsedMs,
    steps,
    dbCalls: rec.dbCalls ?? 0,
    httpCalls: rec.httpCalls ?? 0,
  };
  if (rec.errorCode !== undefined) out.errorCode = rec.errorCode;
  if (rec.cached === true) out.cached = true;
  if (rec.callerServiceId !== undefined) out.callerServiceId = rec.callerServiceId;
  return out;
}

/**
 * 按月清理的截止时间：now 往前 retentionDays 天，取那一天所在月份的 1 号零点（按 tzOffsetMs 的当地时间）。
 * 这个月及之后的记录全部保留，之前的整月删除。
 */
export function monthlyCutoff(now: Date, retentionDays: number, tzOffsetMs = DEFAULT_TZ_OFFSET_MS): string {
  if (!Number.isFinite(retentionDays) || retentionDays < 0) throw new RangeError("保留天数必须是非负数");
  const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  const local = new Date(cutoff.getTime() + tzOffsetMs);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - tzOffsetMs).toISOString();
}

/** 删除 retentionDays 天之前那些整月的记录，返回删除的条数。 */
export async function purgeMonthly(store: MonitorStore, retentionDays: number, now: Date = new Date()): Promise<number> {
  return store.purgeBefore(monthlyCutoff(now, retentionDays));
}

export interface MemoryMonitorStore extends MonitorStore {
  /** 现有的调用记录条数。 */
  size(): number;
  /** 现有的审计事件条数。 */
  auditSize(): number;
}

export function createMemoryMonitorStore(): MemoryMonitorStore {
  const records: CallRecord[] = [];
  const audits: AuditEvent[] = [];

  return {
    async append(rec) {
      records.push(sanitizeRecord(rec));
    },

    async query(q) {
      const limit = q.limit ?? DEFAULT_QUERY_LIMIT;
      const from = q.from === undefined ? undefined : Date.parse(q.from);
      const to = q.to === undefined ? undefined : Date.parse(q.to);
      return records
        .filter((rec) => {
          const ms = Date.parse(rec.startedAt);
          return (
            (q.serviceId === undefined || rec.serviceId === q.serviceId) &&
            (q.callerId === undefined || rec.callerId === q.callerId) &&
            (q.status === undefined || rec.status === q.status) &&
            (q.errorCode === undefined || rec.errorCode === q.errorCode) &&
            (from === undefined || (Number.isNaN(ms) === false && ms >= from)) &&
            (to === undefined || (Number.isNaN(ms) === false && ms < to))
          );
        })
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
        .slice(0, Math.max(0, limit))
        // 返回副本：调用方改了查询结果，不会动到存储里的记录。
        .map(sanitizeRecord);
    },

    async purgeBefore(isoTime) {
      const kept = records.filter((rec) => rec.startedAt >= isoTime);
      const removed = records.length - kept.length;
      records.length = 0;
      records.push(...kept);
      return removed;
    },

    appendAudit(event) {
      audits.push({ ...event });
    },

    async listAudit(q = {}) {
      const limit = q.limit ?? DEFAULT_QUERY_LIMIT;
      return audits
        .filter((event) => (q.serviceId === undefined || event.serviceId === q.serviceId) && (q.type === undefined || event.type === q.type))
        .slice(-Math.max(0, limit))
        .reverse()
        .map((event) => ({ ...event }));
    },

    size() {
      return records.length;
    },

    auditSize() {
      return audits.length;
    },
  };
}
