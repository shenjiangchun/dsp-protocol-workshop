// 命令存储的内存实现。用于开发、演示与自动化测试，禁止在生产环境启用。
// 同一条命令的写入串行化；返回的是副本，调用方改不到存储里的数据。
import { staleRevision, type CommandStore, type RunLease, type StatusChange, type StatusCommit } from "./store.ts";
import {
  CommandError,
  STATUS_EVENT,
  TERMINAL_STATUSES,
  submissionKey,
  type CommandEvent,
  type CommandRecord,
} from "./types.ts";

interface SessionJournal {
  cursor: number;
  events: CommandEvent[];
}

export interface MemoryStoreOptions {
  /** 时钟，只用于租约的到期判定。缺省取系统时间；测试里注入它就能确定地走到期。 */
  now?: () => number;
}

export class MemoryCommandStore implements CommandStore {
  private readonly commands = new Map<string, CommandRecord>();
  private readonly journals = new Map<string, SessionJournal>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly leases = new Map<string, RunLease>();
  private readonly now: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  async appendCommand(record: CommandRecord): Promise<void> {
    // 与数据库实现一致：命令标识是主键，重复写入同样拒绝，不覆盖。
    if (this.commands.has(record.commandId)) throw new CommandError("STORE_FAILURE", "同一命令标识的命令已经存在");
    const key = submissionKey(record.sessionId, record.idempotencyKey);
    for (const existing of this.commands.values()) {
      if (submissionKey(existing.sessionId, existing.idempotencyKey) === key) {
        throw new CommandError("STORE_FAILURE", "同一幂等键的命令已经存在");
      }
    }
    this.commands.set(record.commandId, structuredClone(record));
  }

  appendStatus(commandId: string, change: StatusChange): Promise<StatusCommit> {
    return this.serialized(commandId, async () => {
      const current = this.commands.get(commandId);
      if (!current) throw new CommandError("STORE_FAILURE", `命令 ${commandId} 不存在`);
      if (current.revision !== change.expectedRevision) throw staleRevision(commandId);

      // 状态、修订号与事件在一次同步执行里一起更新，中途不会被打断。
      const next: CommandRecord = { ...current, ...change.patch, status: change.status, revision: current.revision + 1 };
      const { timestamp, ...rest } = change.event;
      const journal = this.journalOf(current.sessionId);
      const event: CommandEvent = {
        ...rest,
        type: STATUS_EVENT[change.status],
        sessionId: current.sessionId,
        commandId,
        status: change.status,
        revision: next.revision,
        timestamp,
        cursor: ++journal.cursor,
      };
      journal.events.push(event);
      this.commands.set(commandId, next);
      return { record: structuredClone(next), event: structuredClone(event) };
    });
  }

  async appendEvent(event: Omit<CommandEvent, "cursor">): Promise<CommandEvent> {
    const journal = this.journalOf(event.sessionId);
    const stored: CommandEvent = { ...event, cursor: ++journal.cursor };
    journal.events.push(stored);
    return structuredClone(stored);
  }

  async queryByIdempotencyKey(sessionId: string, idempotencyKey: string): Promise<CommandRecord | undefined> {
    const key = submissionKey(sessionId, idempotencyKey);
    for (const record of this.commands.values()) {
      if (submissionKey(record.sessionId, record.idempotencyKey) === key) return structuredClone(record);
    }
    return undefined;
  }

  async readCommand(commandId: string): Promise<CommandRecord | undefined> {
    const record = this.commands.get(commandId);
    return record ? structuredClone(record) : undefined;
  }

  async loadActiveCommands(sessionId: string): Promise<CommandRecord[]> {
    return [...this.commands.values()]
      .filter((record) => record.sessionId === sessionId && !TERMINAL_STATUSES.has(record.status))
      .sort((a, b) => a.acceptedAt - b.acceptedAt || a.commandId.localeCompare(b.commandId))
      .map((record) => structuredClone(record));
  }

  async readEvents(sessionId: string, afterCursor = 0, limit?: number): Promise<CommandEvent[]> {
    const events = (this.journals.get(sessionId)?.events ?? []).filter((event) => event.cursor > afterCursor);
    return structuredClone(limit === undefined ? events : events.slice(0, limit));
  }

  // 租约的三个操作都没有 await：从读取到写入一口气做完，同一进程里不会被插队。
  // 多个进程共用账本时靠 MySQL 实现的行锁；内存实现只管一个进程。

  async acquireRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<RunLease | undefined> {
    assertTtl(ttlMs);
    const now = this.now();
    const current = this.leases.get(sessionId);
    // 别人持有且没到期：拿不到。到期了，或者本来就是自己持有的，都可以授予。
    if (current && current.expiresAt > now && current.holder !== holder) return undefined;
    const lease: RunLease = { sessionId, commandId, holder, expiresAt: now + ttlMs };
    this.leases.set(sessionId, lease);
    return { ...lease };
  }

  async renewRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<boolean> {
    assertTtl(ttlMs);
    const lease = this.leases.get(sessionId);
    if (!lease || !isHeldBy(lease, commandId, holder) || lease.expiresAt <= this.now()) return false;
    lease.expiresAt = this.now() + ttlMs;
    return true;
  }

  async releaseRun(sessionId: string, commandId: string, holder: string): Promise<boolean> {
    const lease = this.leases.get(sessionId);
    if (!lease || !isHeldBy(lease, commandId, holder)) return false;
    this.leases.delete(sessionId);
    return true;
  }

  async readRunLease(sessionId: string): Promise<RunLease | undefined> {
    const lease = this.leases.get(sessionId);
    return lease ? { ...lease } : undefined;
  }

  /** 测试与诊断用：当前全部记录的只读副本。 */
  snapshot(): CommandRecord[] {
    return structuredClone([...this.commands.values()]);
  }

  private journalOf(sessionId: string): SessionJournal {
    let journal = this.journals.get(sessionId);
    if (!journal) {
      journal = { cursor: 0, events: [] };
      this.journals.set(sessionId, journal);
    }
    return journal;
  }

  /** 同一条命令的写入排队执行；失败的写入不影响后续写入。 */
  private serialized<T>(commandId: string, critical: () => Promise<T>): Promise<T> {
    const run = this.chains.get(commandId) ?? Promise.resolve();
    const next = run.then(critical, critical);
    const tracked = next.catch(() => undefined);
    this.chains.set(commandId, tracked);
    void tracked.then(() => {
      if (this.chains.get(commandId) === tracked) this.chains.delete(commandId);
    });
    return next;
  }
}

/** 租约就是这份记录授予的命令、归这个持有者：两个条件都认，别的命令、别的持有者都不算。 */
function isHeldBy(lease: RunLease, commandId: string, holder: string): boolean {
  return lease.holder === holder && lease.commandId === commandId;
}

function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new CommandError("STORE_FAILURE", `租约时长无效：${String(ttlMs)}`);
}
