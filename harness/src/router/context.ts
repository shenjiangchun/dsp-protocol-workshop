// 路由内部各单元共用的宿主接口。每个单元只拿到它需要的那一部分，见文件末尾按角色的窄接口。
import type { RunBudget } from "../command/types.ts";
import type { CommandStore } from "../command/store.ts";
import type { CommandInput, CommandRecord, CommandStatus, DispatchReceipt } from "../command/types.ts";
import type { EventHub } from "../events/hub.ts";
import type { RunRegistry } from "../run/registry.ts";
import type { RunMode, RunDelegation } from "../run/scope.ts";
import type { InboxLimits, SessionInboxRegistry } from "../session/inbox.ts";
import type { AgentSessionLike } from "../session/session-like.ts";
import type { LeaseOptions } from "./leases.ts";

export interface RouterDependencies {
  store: CommandStore;
  events: EventHub;
  /** 取得（必要时启动）一个会话。找不到时抛 SESSION_NOT_FOUND。 */
  resolveSession(sessionId: string): Promise<AgentSessionLike>;
  /**
   * 某个运行现在是否仍然存活。给出时以它为准（例如接入方有自己的存活查询）；
   * 缺省看本进程的运行注册表，启用租约时再看账本里的租约：别的节点正在跑的运行也算存活。
   */
  isRunLive?: (runId: string) => Promise<boolean>;
  /**
   * 多节点：给出就启用运行租约——执行一个会话的命令之前先拿它的租约，执行中续租，拿不到就留给持有它的节点；
   * 节点崩溃后租约到期，别的节点接手时先把运行中的命令标成中断，不重放。
   * 不给就是单节点：命令只在本进程里串行执行，重启后运行中的命令一律标记中断。
   */
  leases?: LeaseOptions;
  /** 平台硬上限：任何一次运行的预算都不能超过它。 */
  budgetLimits?: RunBudget;
  /** 会话级的缺省预算。命令上的覆盖只能比它更严。 */
  sessionBudget?: (sessionId: string) => RunBudget | undefined;
  limits?: Partial<InboxLimits>;
  /** 新运行采用的执行模式，缺省为 normal。 */
  mode?: RunMode;
  /**
   * 运行开始时取这个命令的委托凭据（以最终用户身份调用下游用）。
   * 在运行开始的那一刻解析，只进运行作用域，不进账本：命令可能排队很久，提交时留下的凭据会过期。
   */
  delegation?: (command: CommandRecord) => RunDelegation | undefined;
  now?: () => number;
  newId?: () => string;
}

/** 读写命令记录与事件的基础能力。 */
export interface LedgerContext {
  readonly deps: RouterDependencies;
  readonly inbox: SessionInboxRegistry;
  readonly runs: RunRegistry;
  readonly known: Map<string, CommandRecord>;
  isClosing(): boolean;
  now(): number;
  newId(): string;
  events(): EventHub;
  current(command: CommandRecord): CommandRecord;
  remember(command: CommandRecord): void;
  /** 状态迁移的唯一出口：校验迁移、条件写入、落事件、分发。 */
  transition(command: CommandRecord, status: CommandStatus, patch?: Partial<CommandRecord>, note?: { errorCode?: string; errorMessage?: string }): Promise<CommandRecord>;
}

/** 准入单元：把外部输入变成命令并投递。 */
export interface AdmissionContext extends LedgerContext {
  /** 同一幂等键的在途提交。 */
  readonly pending: Map<string, Promise<DispatchReceipt>>;
  readonly byKey: Map<string, CommandRecord>;
  ensureLoaded(sessionId: string): Promise<void>;
  findByKey(sessionId: string, idempotencyKey: string): Promise<CommandRecord | undefined>;
  resolveSession(sessionId: string): Promise<AgentSessionLike>;
  drain(sessionId: string): Promise<void>;
}

/** 执行单元：排空收件箱、启动运行、结算、取消。 */
export interface ExecutorContext extends LedgerContext {
  readonly draining: Map<string, Promise<void>>;
  readonly aborters: Map<string, AbortController>;
  readonly lastError: Map<string, string>;
  /** 启用租约时的选项；单节点为 undefined。 */
  readonly leases?: LeaseOptions;
  ensureLoaded(sessionId: string): Promise<void>;
  resolveSession(sessionId: string): Promise<AgentSessionLike>;
  /** 一条运行中的命令现在是否仍然存活：本进程的运行注册表里有，或者别的节点持有它的租约。持有租约对齐账本时要用。 */
  isRunLive(record: CommandRecord): Promise<boolean>;
  /** 进入关闭状态：之后不再启动新运行。 */
  close(): void;
  /** 租约在别的节点手里：隔一会儿再触发一次排空。关闭之后不再安排。 */
  retryLater(sessionId: string): void;
  /** 运行中发现租约丢了：停掉本节点在这个会话上的运行，账本以存储为准。 */
  leaseLost(sessionId: string, commandId: string): Promise<void>;
}

/** 恢复单元：重启后按规则处理未结束的命令。 */
export interface RecoveryContext extends LedgerContext {
  /** 一条运行中的命令现在是否仍然存活：本进程的运行注册表里有，或者别的节点持有它的租约。 */
  isRunLive(record: CommandRecord): Promise<boolean>;
}

export type { CommandInput, DispatchReceipt };
