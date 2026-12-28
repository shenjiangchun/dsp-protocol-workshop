// 命令存储的接口。内核核心只认识这个接口；它由内存实现、数据库实现或别的存储适配器来实现。
// 实现方必须满足的约定写在每个方法的注释里，契约测试会逐条检查。
import type { CommandEvent, CommandRecord, CommandStatus } from "./types.ts";
import { CommandError } from "./types.ts";

/** 伴随一次状态变化写入的事件内容。标识、状态、修订号与游标由存储补齐。 */
export type StatusEventInput = Omit<
  CommandEvent,
  "cursor" | "sessionId" | "commandId" | "status" | "revision" | "type" | "timestamp"
> & { timestamp: number };

export interface StatusChange {
  status: CommandStatus;
  /** 随状态一起更新的字段。 */
  patch?: Partial<CommandRecord>;
  /** 期望的修订号。存储里的修订号与之不符时必须拒绝写入。 */
  expectedRevision: number;
  /** 与状态变化一起落盘的事件。 */
  event: StatusEventInput;
}

export interface StatusCommit {
  record: CommandRecord;
  event: CommandEvent;
}

/**
 * 会话的运行租约：一个会话同一时刻只授予一个持有者，它在到期之前独占执行这个会话的命令。
 * 多个进程共用一个账本时靠它互斥；进程崩溃之后租约到期，别的节点才能接手。
 */
export interface RunLease {
  sessionId: string;
  /** 租约当前授予的那条命令。 */
  commandId: string;
  /** 持有者，通常是节点标识。 */
  holder: string;
  /** 到期的毫秒时间戳。到达之后（大于等于它）租约失效，别的持有者可以接管。 */
  expiresAt: number;
}

export interface CommandStore {
  /**
   * 写入一条新命令，状态为 accepted。必须在命令被准入（进收件箱、投递）之前完成。
   * 同一幂等键重复写入时抛 STORE_FAILURE。
   */
  appendCommand(record: CommandRecord): Promise<void>;
  /**
   * 条件写入，一次完成三件事：修订号等于 expectedRevision 时更新状态与字段、修订号加一、
   * 追加对应的事件并分配游标。这三件事必须在一个事务里完成，要么都成立要么都不成立。
   * 修订号不符时抛 STALE_REVISION，且不改动任何内容。
   */
  appendStatus(commandId: string, change: StatusChange): Promise<StatusCommit>;
  /** 追加一个不伴随状态变化的事件：分配会话内单调递增的游标并返回。游标必须连续且不重复。 */
  appendEvent(event: Omit<CommandEvent, "cursor">): Promise<CommandEvent>;
  queryByIdempotencyKey(sessionId: string, idempotencyKey: string): Promise<CommandRecord | undefined>;
  readCommand(commandId: string): Promise<CommandRecord | undefined>;
  /** 该会话所有未到终态的命令，按接受时间升序。 */
  loadActiveCommands(sessionId: string): Promise<CommandRecord[]>;
  /** 游标大于 afterCursor（缺省为 0，即全部）的事件，按游标升序。 */
  readEvents(sessionId: string, afterCursor?: number, limit?: number): Promise<CommandEvent[]>;
  /**
   * 拿一个会话的运行租约。这个会话没有租约、已有的租约已到期、或者持有者就是自己时，授予并返回；
   * 别的持有者持有且未到期时返回 undefined。判定与授予必须是一个原子步骤：多个节点同时来拿，只有一个拿得到。
   */
  acquireRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<RunLease | undefined>;
  /**
   * 续期：只有当前的持有者、租约授予的正是这条命令、且还没有到期时才延长，返回 true。
   * 返回 false 意味着租约已经丢了（到期或者被别人接管），持有者必须停手。
   */
  renewRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<boolean>;
  /** 释放：只有当前的持有者释放它持有的那条命令才有效，返回 true；其余情况不改动任何内容，返回 false。 */
  releaseRun(sessionId: string, commandId: string, holder: string): Promise<boolean>;
  /** 这个会话当前的租约；没有就是 undefined。到期与否由调用方按自己的时钟判断。 */
  readRunLease(sessionId: string): Promise<RunLease | undefined>;
}

/** 存储操作失败的统一出口：把实现方的异常归为 STORE_FAILURE，并保留原因。 */
export function storeFailure(operation: string, cause: unknown): CommandError {
  const message = cause instanceof Error ? cause.message : String(cause);
  return new CommandError("STORE_FAILURE", `命令存储在“${operation}”时失败：${message}`, { cause });
}

export function staleRevision(commandId: string): CommandError {
  return new CommandError("STALE_REVISION", `命令 ${commandId} 已被其它写入更新，本次条件写入被拒绝`);
}
