/**
 * 调用监控的类型：记录存储端口、记录器。
 */
import type { AuditEvent, CallRecord, CallStatus } from "../runtime-contract.ts";

export type { AuditEvent, CallRecord, CallStatus };

/** 写审计时给的事件：时间可以不给，记录器会补上当前时间。 */
export type AuditInput = Omit<AuditEvent, "at"> & { at?: string };

export interface CallQuery {
  serviceId?: string;
  callerId?: string;
  status?: CallStatus;
  errorCode?: string;
  /** ISO 时间，含。 */
  from?: string;
  /** ISO 时间，不含。 */
  to?: string;
  /** 最多返回多少条，默认 100。 */
  limit?: number;
}

export interface AuditQuery {
  serviceId?: string;
  type?: AuditEvent["type"];
  limit?: number;
}

/**
 * 调用记录的存储端口。
 * 调用记录的追加是异步的；审计事件是同步写，失败必须抛出，调用方据此拒绝操作。
 */
export interface MonitorStore {
  /** 追加一条调用记录。只保留记录的字段，不保留任何原始行。 */
  append(rec: CallRecord): Promise<void>;
  /** 按条件查询，按开始时间倒序。 */
  query(q: CallQuery): Promise<CallRecord[]>;
  /** 删除开始时间早于 isoTime 的记录，返回删除的条数。 */
  purgeBefore(isoTime: string): Promise<number>;
  /** 追加一条审计事件。内存实现同步完成；MySQL 实现返回 Promise，注册表会等它写完才确认操作。写失败必须抛出或拒绝。 */
  appendAudit(event: AuditEvent): void | Promise<void>;
  /** 按条件查询，最新的在前。 */
  listAudit(q?: AuditQuery): Promise<AuditEvent[]>;
}

/**
 * 记录器：追加调用记录是异步、尽力而为的；审计事件同步写，失败即抛。
 * 同时满足注册表要的 AuditSink 与网关要的 CallRecorderPort。
 */
export interface Recorder {
  /** 追加一条调用记录。队列满时丢弃并计数。调试运行不记。 */
  record(rec: CallRecord): void;
  /** 等队列里的记录全部写完。 */
  flush(): Promise<void>;
  /** 因为队列满而丢弃的条数。 */
  dropped(): number;
  /** 写入失败的条数。 */
  failed(): number;
  /** 还在队列里没写的条数。 */
  pending(): number;
  /** 写一条审计事件，写失败即抛（内存实现）或拒绝（MySQL 实现）。 */
  audit(event: AuditInput): void | Promise<void>;
}
