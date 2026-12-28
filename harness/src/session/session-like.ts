// harness 对一个智能体会话的全部要求。pi-coding-agent 的会话由包装层适配成这个形状；
// 测试用假实现。内核核心只认识这个接口，不认识 SDK。
import type { CommandSource, Subject } from "../command/types.ts";

export type RunOutcomeKind = "completed" | "failed" | "cancelled" | "interrupted" | "budget_exhausted";

export interface RunOutcome {
  kind: RunOutcomeKind;
  errorCode?: string;
  errorMessage?: string;
}

/** 一次模型调用的用量。输入把缓存命中与缓存写入都算上：模型实际读到的都算输入。 */
export interface TokenUsage {
  input: number;
  output: number;
}

/**
 * 会话向路由报告的进度：每次模型调用开始时一次、结束时一次（带用量）。
 * 路由据此检查预算，超限时中止这次运行。SDK 没有在两轮之间停下的钩子，信号只能从会话的事件里来。
 */
export type RunTurn = { phase: "start" } | { phase: "end"; usage: TokenUsage };

export interface SessionRunInput {
  content: string;
  commandId: string;
  runId: string;
  subject: Subject;
  /** 命令的来源：门禁据此判断这一轮有没有用户的直接授权。 */
  source: CommandSource;
  traceId?: string;
  /** 运行被取消时触发。 */
  signal: AbortSignal;
  /** 每次模型调用前后调用。同步调用，路由在里面只做判定与中止，不阻塞会话。 */
  onTurn?: (turn: RunTurn) => void;
}

export interface SessionQueueInput {
  content: string;
  /** 只在这个运行仍在进行时投递。 */
  expectedRunId: string;
  /** 消息被注入对话时调用。 */
  onConsumed: () => Promise<void>;
  /** 消息没被消费就被丢弃时调用。 */
  onCancelled: () => Promise<void>;
}

export type SteerDisposition = "queued" | "handled";

export interface AgentSessionLike {
  isRunning(): boolean;
  /** 当前运行的标识；空闲时返回 undefined。 */
  getActiveRunId(): string | undefined;
  /** 开始新一轮。返回的 promise 落定才算这一轮真正结束。 */
  prompt(input: SessionRunInput): Promise<RunOutcome>;
  steer(input: SessionQueueInput): Promise<SteerDisposition>;
  followUp(input: SessionQueueInput): Promise<SteerDisposition>;
  abort(reason: string): Promise<void>;
}
