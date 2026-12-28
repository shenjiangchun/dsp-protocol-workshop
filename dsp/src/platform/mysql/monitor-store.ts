/**
 * 调用记录与审计事件的 MySQL 实现。
 *
 * - 调用记录只追加；查询与清理按 started_at_ms（毫秒数）比较，不用 DATETIME 列：毫秒数在哪个版本、哪个时区都一样。
 * - 审计事件只追加。写入顺序用自增列 seq 记下来：同一毫秒里的先后也排得出来。写失败要让调用方知道，
 *   所以 appendAudit 返回 Promise，注册表会等它完成才确认操作。
 * - 记录里只保留约定的字段（sanitizeRecord），不含任何原始行与凭据。
 */
import type { DspErrorCode } from "../../core/errors.ts";
import { DspError } from "../../core/errors.ts";
import { sanitizeRecord } from "../../monitor/store.ts";
import type { MonitorStore } from "../../monitor/types.ts";
import type { AuditQuery } from "../../monitor/types.ts";
import type { AuditEvent, CallRecord } from "../../runtime-contract.ts";
import { toMySqlTime, ulid } from "./ddl.ts";
import type { DspTables } from "./ddl.ts";
import type { Db } from "./pool.ts";

export interface MySqlMonitorStoreOptions {
  db: Db;
  tables: DspTables;
  /** 建表时带不带小数秒，与 dspDdl 的 fractional 一致。默认带。 */
  fractional?: boolean;
  now?: () => number;
}

const DEFAULT_QUERY_LIMIT = 100;
const TRIGGER_LABEL: Readonly<Record<string, string>> = { api: "api", mcp: "mcp", schedule: "schedule", debug: "debug" };

function mysqlTimeOrThrow(iso: string, what: string, fractional: boolean): string {
  const text = toMySqlTime(iso, fractional);
  if (text === undefined) throw new DspError({ code: "INPUT", message: `调用记录的${what}不是合法的时间：${iso}` });
  return text;
}

function msOf(iso: string, what: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new DspError({ code: "INPUT", message: `调用记录的${what}不是合法的时间：${iso}` });
  return ms;
}

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/** 行 → 调用记录。可选字段为空就不带上，与内存实现读出来的形状一致。 */
function rowToRecord(row: Record<string, unknown>): CallRecord {
  let steps: Record<string, unknown>;
  try {
    steps = JSON.parse(text(row.steps_json) || "{}") as Record<string, unknown>;
  } catch {
    steps = {};
  }
  const rec: CallRecord = {
    runId: text(row.run_id),
    serviceId: text(row.service_id),
    version: Number(row.version),
    trigger: text(row.trigger_kind) as CallRecord["trigger"],
    callerId: text(row.caller_id),
    status: text(row.status) as CallRecord["status"],
    startedAt: text(row.started_at_text),
    endedAt: text(row.ended_at_text),
    elapsedMs: Number(row.elapsed_ms),
    steps: steps as CallRecord["steps"],
    dbCalls: Number(row.db_calls),
    httpCalls: Number(row.http_calls),
  };
  if (row.error_code !== null && row.error_code !== undefined) rec.errorCode = text(row.error_code) as DspErrorCode;
  if (Number(row.cached) === 1) rec.cached = true;
  if (row.caller_service_id !== null && row.caller_service_id !== undefined) rec.callerServiceId = text(row.caller_service_id);
  return sanitizeRecord(rec);
}

function rowToAudit(row: Record<string, unknown>): AuditEvent {
  const event: AuditEvent = {
    type: text(row.type) as AuditEvent["type"],
    serviceId: text(row.service_id),
    actorId: text(row.actor_id),
    at: text(row.at_text),
  };
  if (row.version !== null && row.version !== undefined) event.version = Number(row.version);
  const detail = text(row.detail_json);
  if (detail !== "") {
    try {
      event.detail = JSON.parse(detail) as AuditEvent["detail"];
    } catch {
      // 诊断数据坏了不影响事件本身
    }
  }
  return event;
}

export function createMySqlMonitorStore(options: MySqlMonitorStoreOptions): MonitorStore {
  const { db, tables } = options;
  const fractional = options.fractional !== false;
  const now = options.now ?? ((): number => Date.now());

  return {
    async append(rec) {
      const clean = sanitizeRecord(rec);
      const startedMs = msOf(clean.startedAt, "开始时间");
      const startedSql = mysqlTimeOrThrow(clean.startedAt, "开始时间", fractional);
      await db.query(
        `INSERT INTO ${tables.call}
           (run_id, service_id, version, trigger_kind, caller_id, status, error_code,
            started_at_text, started_at_ms, ended_at_text, elapsed_ms, cached, caller_service_id,
            db_calls, http_calls, steps_json, started_at, ended_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          clean.runId, clean.serviceId, clean.version, TRIGGER_LABEL[clean.trigger] ?? clean.trigger, clean.callerId, clean.status,
          clean.errorCode ?? null,
          clean.startedAt, startedMs, clean.endedAt, clean.elapsedMs, clean.cached ? 1 : 0,
          clean.callerServiceId ?? null, clean.dbCalls, clean.httpCalls, JSON.stringify(clean.steps),
          startedSql, mysqlTimeOrThrow(clean.endedAt, "结束时间", fractional), startedSql,
        ],
      );
    },

    async query(q) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.serviceId !== undefined) (params.push(q.serviceId), where.push("service_id = ?"));
      if (q.callerId !== undefined) (params.push(q.callerId), where.push("caller_id = ?"));
      if (q.status !== undefined) (params.push(q.status), where.push("status = ?"));
      if (q.errorCode !== undefined) (params.push(q.errorCode), where.push("error_code = ?"));
      if (q.from !== undefined) (params.push(Date.parse(q.from)), where.push("started_at_ms >= ?"));
      if (q.to !== undefined) (params.push(Date.parse(q.to)), where.push("started_at_ms < ?"));
      if (q.from !== undefined && Number.isNaN(Date.parse(q.from))) return [];
      if (q.to !== undefined && Number.isNaN(Date.parse(q.to))) return [];
      const limit = Math.max(0, q.limit ?? DEFAULT_QUERY_LIMIT);
      params.push(limit);
      const sql = `SELECT * FROM ${tables.call}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at_ms DESC, run_id DESC LIMIT ?`;
      return (await db.query(sql, params)).rows.map(rowToRecord);
    },

    async purgeBefore(isoTime) {
      const result = await db.query(`DELETE FROM ${tables.call} WHERE started_at_ms < ?`, [msOf(isoTime, "截止时间")]);
      return result.affectedRows;
    },

    appendAudit(event) {
      const detail = event.detail === undefined ? null : JSON.stringify(event.detail);
      return db
        .query(
          `INSERT INTO ${tables.audit} (id, type, service_id, actor_id, version, at_text, at_ms, detail_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            ulid(now()), event.type, event.serviceId, event.actorId, event.version ?? null, event.at, msOf(event.at, "发生时间"), detail,
            mysqlTimeOrThrow(event.at, "发生时间", fractional),
          ],
        )
        .then(() => undefined);
    },

    async listAudit(q: AuditQuery = {}) {
      const where: string[] = [];
      const params: unknown[] = [];
      if (q.serviceId !== undefined) (params.push(q.serviceId), where.push("service_id = ?"));
      if (q.type !== undefined) (params.push(q.type), where.push("type = ?"));
      params.push(Math.max(0, q.limit ?? DEFAULT_QUERY_LIMIT));
      const rows = (
        await db.query(
          `SELECT type, service_id, actor_id, version, at_text, detail_json FROM ${tables.audit}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`,
          params,
        )
      ).rows;
      return rows.map(rowToAudit);
    },
  };
}

