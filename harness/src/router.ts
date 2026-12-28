// 命令路由：智能体运行的唯一准入路径。
// 所有外部输入先成为命令、先落日志再准入；同一会话先进先出；下一轮投递与运行中转向严格区分；
// 重启后没有存活持有者的运行标记为中断，绝不重放。骨架照 Piora 的 session-message-router，
// 去掉它的单机文件日志、工作流与房间等桌面场景的部分，加上主体与运行作用域。
// 这个文件只做宿主：持有状态、实现状态迁移的唯一出口；准入、执行、恢复分别在 router/ 下。
import { randomUUID } from "node:crypto";
import { commandEvent, describeError, statusEvent, validateCommand } from "./command/record.ts";
import { storeFailure } from "./command/store.ts";
import {
  CommandError,
  TERMINAL_STATUSES,
  canTransition,
  isCommandError,
  submissionKey,
  type CancelReceipt,
  type CommandEvent,
  type CommandInput,
  type CommandRecord,
  type CommandStatus,
  type DispatchReceipt,
  type SessionControlState,
} from "./command/types.ts";
import type { EventHub } from "./events/hub.ts";
import { attach, submitNextTurn } from "./router/admission.ts";
import type { AdmissionContext, ExecutorContext, RecoveryContext, RouterDependencies } from "./router/context.ts";
import { cancel, drain, loseLease, releaseAll } from "./router/executor.ts";
import { DEFAULT_LEASE_RETRY_MS, type LeaseOptions } from "./router/leases.ts";
import { restoreSession } from "./router/recovery.ts";
import { RunRegistry } from "./run/registry.ts";
import { SessionInboxRegistry } from "./session/inbox.ts";

export interface TransitionNote {
  errorCode?: string;
  errorMessage?: string;
}

export class CommandRouter implements AdmissionContext, ExecutorContext, RecoveryContext {
  readonly deps: RouterDependencies;
  readonly inbox: SessionInboxRegistry;
  readonly runs = new RunRegistry();
  /** 进程内见过的全部命令，按命令标识。 */
  readonly known = new Map<string, CommandRecord>();
  readonly byKey = new Map<string, CommandRecord>();
  readonly pending = new Map<string, Promise<DispatchReceipt>>();
  readonly draining = new Map<string, Promise<void>>();
  readonly aborters = new Map<string, AbortController>();
  readonly lastError = new Map<string, string>();
  /** 多节点：租约在别的节点手里的会话，排空的重试定时器。 */
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly hydrated = new Set<string>();
  private readonly restored = new Set<string>();
  private closing = false;

  constructor(deps: RouterDependencies) {
    this.deps = deps;
    this.inbox = new SessionInboxRegistry(deps.limits);
  }

  /** 启用租约时的选项；单节点为 undefined。 */
  get leases(): LeaseOptions | undefined {
    return this.deps.leases;
  }

  // ── 对外接口 ─────────────────────────────────────────────────

  /** 提交一条命令。delivery 缺省为 next_turn；steer 与 follow_up 要求会话正在运行。 */
  async dispatch(input: CommandInput): Promise<DispatchReceipt> {
    this.assertNotClosing();
    validateCommand(input, this.inbox.limits);
    const delivery = input.delivery ?? "next_turn";
    if (delivery === "next_turn") return submitNextTurn(this, { ...input, delivery });
    return attach(this, { ...input, delivery }, delivery);
  }

  /** 给出 commandId 时只取消那一条；否则清空收件箱并中止当前运行。 */
  cancel(sessionId: string, commandId?: string): Promise<CancelReceipt> {
    return cancel(this, sessionId, commandId);
  }

  /**
   * 应用关闭时调用：中止全部活动运行并把它们的命令标记为中断，之后不再接新命令。
   * 收件箱里等待的命令保持原状，重启后由恢复规则重新入队。返回被中断的运行数。
   */
  releaseAll(): Promise<number> {
    return releaseAll(this);
  }

  /** 重启后（或运维需要时）对一个会话应用恢复规则。重复调用是安全的。 */
  async restore(sessionId: string): Promise<void> {
    this.restored.delete(sessionId);
    await this.ensureLoaded(sessionId);
  }

  /** 只读视图。只读存储，不启动会话，也不改动账本。 */
  async state(sessionId: string): Promise<SessionControlState> {
    await this.load(sessionId, false);
    const active = this.runs.activeOf(sessionId);
    const lastErrorCode = this.lastError.get(sessionId);
    return {
      sessionId,
      runtime: active ? "running" : "idle",
      ...(active ? { activeCommandId: active.commandId, activeRunId: active.runId } : {}),
      queueLength: this.inbox.size(sessionId),
      ...(lastErrorCode ? { lastErrorCode } : {}),
    };
  }

  async readCommand(commandId: string): Promise<CommandRecord | undefined> {
    return this.deps.store.readCommand(commandId);
  }

  readEvents(sessionId: string, afterCursor = 0, limit?: number): Promise<CommandEvent[]> {
    return this.deps.store.readEvents(sessionId, afterCursor, limit);
  }

  /** 等全部在途的提交与排空落定。有运行还在进行时不会返回。 */
  async whenIdle(): Promise<void> {
    for (;;) {
      const inFlight = [...this.pending.values(), ...this.draining.values()];
      if (inFlight.length === 0) return;
      await Promise.allSettled(inFlight);
    }
  }

  // ── 各单元共用的宿主能力 ─────────────────────────────────────

  /** 首次触到一个会话时：把它的未结束命令读进内存，并应用一次恢复规则。 */
  ensureLoaded(sessionId: string): Promise<void> {
    if (this.restored.has(sessionId)) return Promise.resolve();
    const inFlight = this.loading.get(sessionId);
    if (inFlight) return inFlight;
    const operation = this.load(sessionId, true).finally(() => {
      if (this.loading.get(sessionId) === operation) this.loading.delete(sessionId);
    });
    this.loading.set(sessionId, operation);
    return operation;
  }

  /** 会话确定不存在时抛 SESSION_NOT_FOUND；其它启动失败归为 SESSION_UNAVAILABLE，调用方可以重试。 */
  async resolveSession(sessionId: string) {
    try {
      return await this.deps.resolveSession(sessionId);
    } catch (error) {
      if (isCommandError(error)) throw error;
      throw new CommandError("SESSION_UNAVAILABLE", `会话 ${sessionId} 暂时不可用：${describeError(error)}`, { cause: error });
    }
  }

  /**
   * 一条运行中的命令现在是否仍然存活。
   * 给出了 isRunLive 时以它为准；缺省看本进程的运行注册表，启用租约时再看账本里的租约：
   * 租约授予的正是这条命令、还没到期、又不是本节点持有的，就是别的节点正在跑它。
   * 本节点持有却不在自己的注册表里的一定是残留（同一个节点标识重启之前留下的），不算存活。
   */
  async isRunLive(record: CommandRecord): Promise<boolean> {
    if (this.deps.isRunLive) return this.deps.isRunLive(record.runId ?? "");
    if (record.runId && this.runs.isCurrent(record.runId)) return true;
    if (!this.deps.leases || !record.runId) return false;
    const lease = await this.deps.store.readRunLease(record.sessionId);
    return lease !== undefined && lease.commandId === record.commandId && lease.expiresAt > this.now() && lease.holder !== this.deps.leases.holder;
  }

  drain(sessionId: string): Promise<void> {
    return drain(this, sessionId);
  }

  /** 租约在别的节点手里：隔一会儿再触发一次排空。关闭之后不再安排。 */
  retryLater(sessionId: string): void {
    if (this.closing || this.retries.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.retries.delete(sessionId);
      void this.drain(sessionId).catch(() => undefined);
    }, this.deps.leases?.retryMs ?? DEFAULT_LEASE_RETRY_MS);
    // 重试不该拖住进程退出。
    timer.unref();
    this.retries.set(sessionId, timer);
  }

  leaseLost(sessionId: string, commandId: string): Promise<void> {
    return loseLease(this, sessionId, commandId);
  }

  async findByKey(sessionId: string, idempotencyKey: string): Promise<CommandRecord | undefined> {
    const cached = this.byKey.get(submissionKey(sessionId, idempotencyKey));
    if (cached) return cached;
    const stored = await this.deps.store.queryByIdempotencyKey(sessionId, idempotencyKey);
    if (stored) this.remember(stored);
    return stored;
  }

  /** 状态迁移的唯一出口：校验迁移、条件写入、落事件、分发。返回存储里的最新记录。 */
  async transition(
    command: CommandRecord,
    status: CommandStatus,
    patch: Partial<CommandRecord> = {},
    note: TransitionNote = {},
  ): Promise<CommandRecord> {
    const base = this.current(command);
    // 终态不可改写：迟到的迁移直接返回当前记录。
    if (TERMINAL_STATUSES.has(base.status)) return base;
    if (!canTransition(base.status, status)) {
      throw new CommandError("ILLEGAL_TRANSITION", `命令 ${base.commandId} 不能从 ${base.status} 变为 ${status}`);
    }
    // 错误码与错误说明随状态一起写入记录：没有说明的迁移把它们清空。
    const fields: Partial<CommandRecord> = { ...patch, errorCode: note.errorCode, errorMessage: note.errorMessage };
    try {
      const { record, event } = await this.deps.store.appendStatus(base.commandId, {
        status,
        patch: fields,
        expectedRevision: base.revision,
        event: commandEvent(statusEvent(status), { ...base, ...fields, status }, this.now(), note),
      });
      this.remember(record);
      this.lastError.delete(base.sessionId);
      // 先落盘、后分发：监听方看到的状态变化一定已经持久化。
      await this.deps.events.deliver(event);
      return record;
    } catch (error) {
      const failure = isCommandError(error) ? error : storeFailure("更新命令状态", error);
      if (failure.code === "STALE_REVISION") {
        // 被并发改写：以存储里的最新记录为准，由调用方决定下一步。
        const latest = await this.deps.store.readCommand(base.commandId);
        if (!latest) throw failure;
        return this.remember(latest);
      }
      this.lastError.set(base.sessionId, failure.code);
      throw failure;
    }
  }

  current(command: CommandRecord): CommandRecord {
    return this.known.get(command.commandId) ?? command;
  }

  remember(command: CommandRecord): CommandRecord {
    this.known.set(command.commandId, command);
    this.byKey.set(submissionKey(command.sessionId, command.idempotencyKey), command);
    return command;
  }

  isClosing(): boolean {
    return this.closing;
  }

  close(): void {
    this.closing = true;
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
  }

  now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  newId(): string {
    return this.deps.newId?.() ?? randomUUID();
  }

  events(): EventHub {
    return this.deps.events;
  }

  // ── 内部 ─────────────────────────────────────────────────────

  private async load(sessionId: string, restore: boolean): Promise<void> {
    if (!this.hydrated.has(sessionId)) {
      for (const record of await this.deps.store.loadActiveCommands(sessionId)) this.remember(record);
      this.hydrated.add(sessionId);
    }
    if (!restore || this.restored.has(sessionId)) return;
    await restoreSession(this, sessionId);
    this.restored.add(sessionId);
  }

  private assertNotClosing(): void {
    if (this.closing) throw new CommandError("SHUTTING_DOWN", "应用正在关闭，不再接受新命令");
  }
}
