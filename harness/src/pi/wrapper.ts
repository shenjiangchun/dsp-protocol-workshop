// 会话包装：把 pi-coding-agent 的 AgentSession 适配成内核认识的 AgentSessionLike。
// 照 Piora 的 session-wrapper，只保留服务端需要的部分：
// - 整轮结束以 session.prompt 的 promise 落定为准，不看第一个结束事件；
// - 转向与跟进的“被消费”用 SDK 自己的信号判定：一条用户消息开始、文本与排队的消息一致；
//   没被消费的留在会话队列里会漏进下一轮，所以运行结束时清队列，并通知路由召回；
// - 模型回退留在同一次运行里：换模型之后用一条说明让模型接着做；
// - 运行被什么打断（取消、审阅拒绝、预算用完）记在这里，落账时由 classifyRunOutcome 归类。
// - 每次模型调用开始、结束时把进度报给路由（turn_start / turn_end 事件），路由据此检查预算：
//   SDK 没有在两轮之间停下的钩子，超限时路由中止会话，这里与取消走同一条路。

import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ReviewController } from "../gate/review.ts";
import { runWithModelFallback, type FallbackHost, type FallbackModel, type FallbackNotice } from "../recovery/fallback.ts";
import { classifyRunOutcome, type AbortReason } from "../recovery/outcome.ts";
import type { AgentSessionLike, RunOutcome, SessionQueueInput, SessionRunInput, SteerDisposition, TokenUsage } from "../session/session-like.ts";

/** 会话级的模型回退配置：候选从哪里来、开关与切换通知。 */
export interface SessionFallbackOptions {
  enabled?: () => boolean;
  /** 此刻可用的候选模型，按目录顺序。每次切换之前重新读取。 */
  candidates: () => Promise<Model<Api>[]>;
  onSwitch?: (from: string, to: string, attempt: number) => void;
}

export interface WrapperOptions {
  session: AgentSession;
  reviews: ReviewController;
  /** 模型回退。不给出就不回退：失败原样结束这一轮。 */
  fallback?: SessionFallbackOptions;
}

interface Attached {
  input: SessionQueueInput;
  consumed: boolean;
}

interface MessageLike {
  role?: string;
  stopReason?: string;
  content?: unknown;
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } => Boolean(block) && (block as { type?: string }).type === "text")
    .map((block) => block.text)
    .join("\n");
};

const asFallbackModel = (model: Model<Api> | undefined): FallbackModel | undefined =>
  model ? { provider: model.provider, id: model.id, contextWindow: model.contextWindow, input: model.input } : undefined;

/**
 * pi-ai 的 Usage 把缓存命中与缓存写入从 input 里拆出来了（input 只算没命中缓存的那部分）。
 * 预算说的“输入”是模型实际读到的全部：三项相加，缓存命中的提示词也是花掉的 token。
 */
const usageOf = (usage: { input: number; output: number; cacheRead: number; cacheWrite: number }): TokenUsage => ({
  input: usage.input + usage.cacheRead + usage.cacheWrite,
  output: usage.output,
});
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export class SessionWrapper implements AgentSessionLike {
  private readonly options: WrapperOptions;
  private readonly attached: Attached[] = [];
  private activeRunId: string | undefined;
  private abortReason: AbortReason | undefined;
  private abortDetail: string | undefined;
  /** 当前这次运行的输入：报轮次进度时要用它的 onTurn。 */
  private current: SessionRunInput | undefined;

  constructor(options: WrapperOptions) {
    this.options = options;
  }

  get inner(): AgentSession {
    return this.options.session;
  }

  isRunning(): boolean {
    return this.activeRunId !== undefined;
  }

  getActiveRunId(): string | undefined {
    return this.activeRunId;
  }

  async prompt(input: SessionRunInput): Promise<RunOutcome> {
    const session = this.options.session;
    this.activeRunId = input.runId;
    this.current = input;
    this.abortReason = undefined;
    this.abortDetail = undefined;
    // 这一轮的授权只从宿主登记：命令正文与来源，不从对话记录里推断。
    this.options.reviews.admit({ source: input.source, text: input.content }, true);
    const start = session.agent.state.messages.length;
    const onAbort = () => void session.abort().catch(() => undefined);
    input.signal.addEventListener("abort", onAbort, { once: true });
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => this.observe(event));
    try {
      await this.execute(input);
    } finally {
      unsubscribe();
      input.signal.removeEventListener("abort", onAbort);
      this.activeRunId = undefined;
      this.current = undefined;
      await this.settleAttached();
    }
    const messages = session.agent.state.messages.slice(start);
    return classifyRunOutcome({ messages, abortReason: this.abortReason, abortDetail: this.abortDetail }) ?? { kind: "completed" };
  }

  async steer(input: SessionQueueInput): Promise<SteerDisposition> {
    return this.deliver(input, "steer");
  }

  async followUp(input: SessionQueueInput): Promise<SteerDisposition> {
    return this.deliver(input, "follow_up");
  }

  /** 路由取消运行或停掉超预算的运行时调用。门禁已经记下拒绝原因的话保留它。 */
  async abort(reason: string): Promise<void> {
    if (this.abortReason === undefined) this.abortReason = reason === "cancelled" ? "cancelled" : reason === "budget" ? "budget" : "shutdown";
    await this.options.session.abort();
  }

  /** 门禁的审阅模型拒绝之后调用：停掉当前运行，并把原因记下来。 */
  stop(detail: string): void {
    this.abortReason = "tool_review_denied";
    this.abortDetail = detail;
    void this.options.session.abort().catch(() => undefined);
  }

  private async execute(input: SessionRunInput): Promise<void> {
    const session = this.options.session;
    const run = async (admitted: () => void): Promise<void> => {
      admitted();
      await session.prompt(input.content);
    };
    if (!this.options.fallback) {
      await run(() => undefined);
      return;
    }
    await runWithModelFallback({
      host: this.fallbackHost(),
      run,
      failure: () => this.lastAssistantError(),
      enabled: this.options.fallback.enabled,
      onSwitch: this.options.fallback.onSwitch,
      assertActive: () => {
        if (this.activeRunId !== input.runId) throw new Error(`运行 ${input.runId} 已不在进行`);
      },
    });
  }

  private async deliver(input: SessionQueueInput, kind: "steer" | "follow_up"): Promise<SteerDisposition> {
    if (this.activeRunId === undefined || this.activeRunId !== input.expectedRunId) {
      throw new Error(`运行 ${input.expectedRunId} 已不在进行`);
    }
    const item: Attached = { input, consumed: false };
    this.attached.push(item);
    const disposition = kind === "steer" ? await this.options.session.steer(input.content) : await this.options.session.followUp(input.content);
    if (disposition === "handled") {
      item.consumed = true;
      await input.onConsumed();
    }
    return disposition;
  }

  /** 与 SDK 判定“排队的消息已送达”用同一个信号：一条用户消息开始，文本与排队的消息一致。 */
  private observe(event: AgentSessionEvent): void {
    if (event.type === "turn_start") {
      // 一次模型调用要开始了。路由如果判定轮次超限，会在这里面同步中止会话：这一次调用不再发出。
      this.current?.onTurn?.({ phase: "start" });
      return;
    }
    if (event.type === "turn_end") {
      const usage = event.message.role === "assistant" ? event.message.usage : undefined;
      this.current?.onTurn?.({ phase: "end", usage: usageOf(usage ?? ZERO_USAGE) });
      return;
    }
    if (event.type !== "message_start" || event.message.role !== "user") return;
    const text = textOf(event.message.content);
    const item = this.attached.find((entry) => !entry.consumed && entry.input.content === text);
    if (!item) return;
    item.consumed = true;
    void item.input.onConsumed().catch(() => undefined);
  }

  /** 运行结束时：没被消费的转向与跟进通知路由召回，并把会话队列清空，免得漏进下一轮。 */
  private async settleAttached(): Promise<void> {
    const pending = this.attached.filter((item) => !item.consumed);
    this.attached.length = 0;
    for (const item of pending) await item.input.onCancelled().catch(() => undefined);
    if (this.options.session.pendingMessageCount > 0) this.options.session.clearQueue();
  }

  /** 这一轮最后一条助手消息；它带着错误时就是这一轮的失败。按对象身份判断是不是新的失败。 */
  private lastAssistantError(): unknown {
    const last = this.options.session.agent.state.messages.at(-1) as MessageLike | undefined;
    return last?.role === "assistant" && last.stopReason === "error" ? last : undefined;
  }

  private fallbackHost(): FallbackHost {
    const session = this.options.session;
    const options = this.options.fallback!;
    return {
      current: () => asFallbackModel(session.model),
      candidates: async () => (await options.candidates()).flatMap((model) => asFallbackModel(model) ?? []),
      switchTo: async (target) => {
        const model = (await options.candidates()).find((item) => item.provider === target.provider && item.id === target.id);
        if (!model) throw new Error(`model ${target.id} not found`);
        await session.setModel(model);
      },
      contextTokens: () => session.getContextUsage()?.tokens ?? undefined,
      requiresImages: () =>
        session.agent.state.messages.some(
          (message) => "content" in message && Array.isArray(message.content) && message.content.some((block: { type?: string }) => block.type === "image"),
        ),
      sendNotice: (notice, triggerTurn) => this.sendNotice(notice, triggerTurn),
    };
  }

  private sendNotice(notice: FallbackNotice, triggerTurn: boolean): Promise<void> {
    return this.options.session.sendCustomMessage(
      { customType: "keel-model-fallback", content: notice.content, display: false, details: { from: notice.from, to: notice.to, attempt: notice.attempt } },
      { triggerTurn },
    );
  }
}
