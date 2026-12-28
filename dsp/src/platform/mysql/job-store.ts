/**
 * 异步任务的 MySQL 实现：一张表，任务全文（含入参）一行存进去，重启后还在。
 * 对账（listRunning）把上次没跑完的 running 任务交回启动流程：纯读的重跑，含写的标 interrupted 等人工处理。
 */
import type { JobRecord, JobStore } from "../ports.ts";
import type { Db } from "./pool.ts";

export interface MySqlJobStoreOptions {
  db: Db;
  table: string;
}

const ts = (iso: string): string => iso.slice(0, 19).replace("T", " ");

function jobOf(row: Record<string, unknown> | undefined): JobRecord | undefined {
  if (row === undefined) return undefined;
  const json = (value: unknown): Record<string, unknown> => {
    if (typeof value !== "string" || value === "") return {};
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const error = json(row.error_json);
  const result = json(row.result_json);
  return {
    jobId: String(row.job_id),
    serviceId: String(row.service_id),
    version: Number(row.version),
    callerId: String(row.caller_id),
    status: String(row.status) as JobRecord["status"],
    hasWrite: Number(row.has_write) === 1,
    createdAt: String(row.created_at_text),
    inputs: json(row.inputs_json),
    ...(row.started_at_text === null ? {} : { startedAt: String(row.started_at_text) }),
    ...(row.ended_at_text === null ? {} : { endedAt: String(row.ended_at_text) }),
    ...(error.code === undefined ? {} : { error: { code: String(error.code), message: String(error.message) } }),
    ...(result.runId === undefined ? {} : { result: { runId: String(result.runId), elapsedMs: Number(result.elapsedMs), truncated: result.truncated === true } }),
  };
}

export function createMySqlJobStore(options: MySqlJobStoreOptions): JobStore {
  const { db, table } = options;
  return {
    async put(job) {
      await db.query(
        `INSERT INTO ${table} (job_id, service_id, version, caller_id, status, has_write, inputs_json, created_at_text, started_at_text, ended_at_text, error_json, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          job.jobId, job.serviceId, job.version, job.callerId, job.status, job.hasWrite ? 1 : 0,
          JSON.stringify(job.inputs ?? {}), job.createdAt,
          job.startedAt === undefined ? null : ts(job.startedAt),
          job.endedAt === undefined ? null : ts(job.endedAt),
          job.error === undefined ? null : JSON.stringify(job.error),
          job.result === undefined ? null : JSON.stringify(job.result),
          ts(job.createdAt),
        ],
      );
    },
    async get(jobId) {
      const rows = (await db.query(`SELECT * FROM ${table} WHERE job_id = ?`, [jobId])).rows;
      return jobOf(rows[0]);
    },
    async update(jobId, patch) {
      const sets: string[] = [];
      const values: unknown[] = [];
      const set = (column: string, value: unknown): void => {
        sets.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.status !== undefined) set("status", patch.status);
      if (patch.startedAt !== undefined) set("started_at_text", ts(patch.startedAt));
      if (patch.endedAt !== undefined) set("ended_at_text", ts(patch.endedAt));
      if (patch.error !== undefined) set("error_json", JSON.stringify(patch.error));
      if (patch.result !== undefined) set("result_json", JSON.stringify(patch.result));
      if (sets.length === 0) return;
      await db.query(`UPDATE ${table} SET ${sets.join(", ")} WHERE job_id = ?`, [...values, jobId]);
    },
    async listRunning() {
      const rows = (await db.query(`SELECT * FROM ${table} WHERE status = 'running'`)).rows;
      return rows.map(jobOf).filter((job): job is JobRecord => job !== undefined);
    },
  };
}
