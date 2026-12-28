// 命令账本的类型：所有模型运行都是命令。这里只有数据形状与状态集合，不含行为。

export type CommandSource = "user" | "api" | "system";

/**
 * 投递方式。
 * next_turn：等会话空闲后开始新一轮，进收件箱排队。
 * steer：当前这一轮的工具执行完后注入，不进收件箱，必须有正在进行的运行。
 * follow_up：等智能体本来要停下时才注入，其余同 steer。
 */
export type DeliveryMode = "next_turn" | "steer" | "follow_up";

export type CommandStatus =
  | "accepted"
  | "queued"
  | "dispatching"
  | "running"
  | "delivered"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired"
  | "interrupted";

export const TERMINAL_STATUSES: ReadonlySet<CommandStatus> = new Set<CommandStatus>([
  "completed",
  "failed",
  "cancelled",
  "expired",
  "interrupted",
]);

/**
 * 允许的状态迁移。终态没有任何出边：一条命令一旦结束就不可改写。
 * dispatching 与 delivered 可以退回 queued：转向没被消费就被中止时，召回成暂停的下一轮条目。
 * accepted 直接到 dispatching 只用于转向与跟进（它们不进收件箱）；下一轮命令必须先 queued。
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<CommandStatus, readonly CommandStatus[]>> = {
  accepted: ["queued", "dispatching", "failed", "cancelled", "expired", "interrupted"],
  queued: ["dispatching", "cancelled", "expired", "failed", "interrupted"],
  dispatching: ["running", "delivered", "completed", "queued", "failed", "cancelled", "expired", "interrupted"],
  running: ["completed", "failed", "cancelled", "interrupted"],
  delivered: ["completed", "queued", "failed", "cancelled", "interrupted"],
  completed: [],
  failed: [],
  cancelled: [],
  expired: [],
  interrupted: [],
};

export function canTransition(from: CommandStatus, to: CommandStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** 每个状态对应的事件类型。 */
export const STATUS_EVENT: Readonly<Record<CommandStatus, CommandEventType>> = {
  accepted: "command_accepted",
  queued: "command_queued",
  dispatching: "command_dispatching",
  running: "command_running",
  delivered: "command_delivered",
  completed: "command_completed",
  failed: "command_failed",
  cancelled: "command_cancelled",
  expired: "command_expired",
  interrupted: "command_interrupted",
};

/** 已认证的主体。适配器必须以这个主体访问平台，不得换成服务账号。 */
export interface Subject {
  subjectId: string;
  /** 租户标识。平台没有租户概念时留空：隔离靠主体与角色。 */
  tenantId?: string;
  roles: readonly string[];
}

/**
 * 一次运行的预算。三项各自独立，没给出的那一项不限。
 * 来源有三处（平台硬上限、会话缺省、命令上的覆盖），最终按各项取最严，见 run/budget.ts。
 */
export interface RunBudget {
  /** 最多多少次模型调用（轮次）。 */
  maxTurns?: number;
  /** 最多用多少 token：每次模型调用的输入与输出之和，按调用累加。 */
  maxTokens?: number;
  /** 最长跑多久，毫秒。 */
  maxDurationMs?: number;
}

export interface CommandInput {
  sessionId: string;
  content: string;
  /** 同一会话内唯一。重复提交返回原回执，不重复执行。 */
  idempotencyKey: string;
  subject: Subject;
  /** 缺省为 next_turn。 */
  delivery?: DeliveryMode;
  /** 缺省为 user。 */
  source?: CommandSource;
  /** 过期时间，毫秒时间戳。出队时已过期则标记 expired，不执行。 */
  expiresAt?: number;
  traceId?: string;
  /** 这条命令的运行预算覆盖。只能比会话缺省与平台硬上限更严，不能更松。 */
  budget?: RunBudget;
}

export interface CommandRecord {
  commandId: string;
  sessionId: string;
  content: string;
  idempotencyKey: string;
  subject: Subject;
  delivery: DeliveryMode;
  source: CommandSource;
  traceId?: string;
  status: CommandStatus;
  /** 每次状态变化加一。条件写入用它防止并发改写。 */
  revision: number;
  acceptedAt: number;
  queuedAt?: number;
  expiresAt?: number;
  /** next_turn 命令所属的运行。 */
  runId?: string;
  /** steer 与 follow_up 附着的运行。 */
  attachedRunId?: string;
  /** 命令上的运行预算覆盖；没有就是沿用会话缺省与平台硬上限。 */
  budget?: RunBudget;
  errorCode?: string;
  errorMessage?: string;
}

/** 预算判定的结果：哪一项用完了、上限是多少、实际用了多少。写在事件里，读模型据此说明“为什么停”。 */
export interface BudgetVerdict {
  /** turns 轮次；tokens 词元；time 时长。 */
  kind: "turns" | "tokens" | "time";
  limit: number;
  used: number;
}

export type CommandEventType =
  | "command_accepted"
  | "command_queued"
  | "command_dispatching"
  | "command_running"
  | "command_delivered"
  | "command_completed"
  | "command_failed"
  | "command_cancelled"
  | "command_expired"
  | "command_interrupted"
  | "run_started"
  | "run_finished"
  | "run_budget_exhausted"
  | "session_state";

export interface SessionControlState {
  sessionId: string;
  runtime: "idle" | "running";
  activeCommandId?: string;
  activeRunId?: string;
  queueLength: number;
  lastErrorCode?: string;
}

export interface CommandEvent {
  /** 会话内单调递增，由存储分配。 */
  cursor: number;
  type: CommandEventType;
  sessionId: string;
  timestamp: number;
  commandId?: string;
  runId?: string;
  attachedRunId?: string;
  status?: CommandStatus;
  revision?: number;
  errorCode?: string;
  errorMessage?: string;
  idempotencyKey?: string;
  source?: CommandSource;
  delivery?: DeliveryMode;
  acceptedAt?: number;
  /** 正文的开头一小段，供界面预览；不放全文。 */
  preview?: string;
  state?: SessionControlState;
  /** 只在 run_budget_exhausted 事件上：这次运行是被哪一项预算停下的。 */
  budget?: BudgetVerdict;
}

export interface DispatchReceipt {
  accepted: true;
  commandId: string;
  sessionId: string;
  status: CommandStatus;
  /** next_turn 命令在收件箱里的位置，从 1 开始。 */
  queuePosition?: number;
  runId?: string;
  attachedRunId?: string;
  idempotent?: boolean;
}

export interface CancelReceipt {
  accepted: true;
  sessionId: string;
  status: "cancelled" | "idle" | "interrupted";
  commandId?: string;
  runId?: string;
  cancelledQueued: number;
}

export type CommandErrorCode =
  | "INVALID_INPUT"
  | "SESSION_NOT_FOUND"
  /** 会话暂时起不来（例如读会话时存储不可用）：命令留在队首，可以重试。 */
  | "SESSION_UNAVAILABLE"
  | "SESSION_BUSY"
  | "SESSION_QUEUE_FULL"
  | "STEER_REQUIRES_RUNNING_SESSION"
  | "FOLLOW_UP_REQUIRES_RUNNING_SESSION"
  | "DELIVERY_FAILED"
  | "NOT_FOUND"
  | "STALE_REVISION"
  | "ILLEGAL_TRANSITION"
  | "SHUTTING_DOWN"
  | "STORE_FAILURE";

export class CommandError extends Error {
  readonly code: CommandErrorCode;
  constructor(code: CommandErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CommandError";
    this.code = code;
  }
}

export function isCommandError(value: unknown): value is CommandError {
  return value instanceof CommandError;
}

/** 幂等键的查找键：同一会话内唯一。 */
export function submissionKey(sessionId: string, idempotencyKey: string): string {
  return JSON.stringify([sessionId, idempotencyKey]);
}

export const PREVIEW_CHARS = 80;

export function previewOf(content: string): string {
  return content.length > PREVIEW_CHARS ? content.slice(0, PREVIEW_CHARS) + "…" : content;
}
