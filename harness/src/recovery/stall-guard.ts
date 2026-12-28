// 模型请求的停顿看门狗。
// 连接可能静默死掉（休眠之后的半开套接字、吞掉流的代理），传输层的超时发现不了每一种。
// 这里包住模型运行时的 streamSimple：
// - 在 firstEventTimeoutMs 之内没有收到第一个事件：按超时失败；
// - 数据开始流动之后，idleTimeoutMs 之内没有新事件：同样按超时失败；
// - 对方没有收到取消却发出 aborted，或者流不声不响地结束：按断流失败。
// 合成失败的文字里故意带上 timed out 或 interrupted，让 SDK 的自动重试和模型回退
// 把它归为服务方可用性故障并自行恢复，而不是一直挂着。
// 照 Piora 的 model-stall-guard，去掉它的遥测日志，换成 onNote 回调。
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { errorMessage } from "./classify.ts";

export interface StallConfig {
  /** 从请求开始到收到第一个事件的上限；0 表示不设。 */
  firstEventTimeoutMs: number;
  /** 数据开始流动之后，相邻两个事件之间的上限；0 表示不设。 */
  idleTimeoutMs: number;
}

export const DEFAULT_STALL_CONFIG: StallConfig = {
  firstEventTimeoutMs: 180_000,
  idleTimeoutMs: 120_000,
};

export type StallNoteKind = "user-abort" | "first-event-timeout" | "idle-timeout" | "stream-interrupted" | "transport-error";

/** 看门狗拦下了什么。供遥测与运行记录使用，不影响请求本身。 */
export interface StallNote {
  kind: StallNoteKind;
  elapsedMs: number;
  timeoutMs?: number;
  errorCode?: string;
  errorMessage?: string;
}

export function stallTimeoutMessage(kind: "first-event" | "idle", timeoutMs: number): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return kind === "first-event"
    ? `Model request timed out: the provider sent no response data within ${seconds} seconds. The connection or provider may be stalled; the request can be retried.`
    : `Model request timed out: the response stream stopped sending data for ${seconds} seconds. The connection may have died silently; the request can be retried.`;
}

export function streamInterruptedMessage(): string {
  return "Model response stream was interrupted: connection error — the provider closed the stream before finishing the response. The request can be retried.";
}

interface StreamOptionsLike {
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface ModelRuntimeLike {
  streamSimple: (model: unknown, context: unknown, options?: StreamOptionsLike) => AssistantMessageEventStream;
}

interface ModelIdentity {
  api?: unknown;
  provider?: unknown;
  id?: unknown;
}

export interface StallGuardOptions {
  model?: unknown;
  /** 看门狗自己的中止器：超时时用它中止底层请求。 */
  controller: AbortController;
  /** 调用方的中止信号：它触发时按取消处理，不按超时。 */
  userSignal?: AbortSignal;
  firstEventTimeoutMs: number;
  idleTimeoutMs: number;
  now?: () => number;
  onNote?: (note: StallNote) => void;
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 把一次超时、断流或取消做成一条普通的助手错误事件：SDK 的重试与回退只认这个形状。 */
function failureEvent(
  reason: "error" | "aborted",
  errorMessage: string,
  context: { model?: unknown; partial?: AssistantMessage },
  now: number,
): AssistantMessageEvent {
  const identity = context.model as ModelIdentity | undefined;
  const message: AssistantMessage = {
    role: "assistant",
    content: context.partial?.content ?? [],
    api: (context.partial?.api ?? identity?.api) as AssistantMessage["api"],
    provider: (context.partial?.provider ?? identity?.provider) as AssistantMessage["provider"],
    model: context.partial?.model ?? (identity?.id as string | undefined) ?? "",
    usage: context.partial?.usage ?? emptyUsage(),
    stopReason: reason,
    errorMessage,
    timestamp: now,
  };
  return { type: "error", reason, error: message };
}

function isTerminal(event: AssistantMessageEvent): boolean {
  return event.type === "done" || event.type === "error";
}

function isUpstreamAbortedEvent(event: AssistantMessageEvent): boolean {
  return event.type === "error" && (event.reason === "aborted" || event.error.stopReason === "aborted");
}

function isAbortLikeError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /\b(?:aborted|request was aborted|operation was aborted|signal is aborted)\b/i.test(error.message));
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : undefined;
}

/**
 * 让源流经过看门狗转发。停顿时中止底层请求，调用方收到一条可重试的失败事件，
 * 而不是提供方原本会给出的中止错误。
 */
export function guardAssistantStream(source: AssistantMessageEventStream, options: StallGuardOptions): AssistantMessageEventStream {
  const guarded = createAssistantMessageEventStream();
  const { controller, userSignal, onNote } = options;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let settled = false;
  let partial: AssistantMessage | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopReading: (() => void) | undefined;

  const clear = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  // 不带值的字段不写进去：遥测与记录拿到的是紧凑的对象。
  const note = (kind: StallNoteKind, extra: Omit<StallNote, "kind" | "elapsedMs"> = {}): void => {
    const fields = Object.fromEntries(Object.entries(extra).filter(([, value]) => value !== undefined));
    onNote?.({ kind, elapsedMs: now() - startedAt, ...fields });
  };

  const settleWith = (event: AssistantMessageEvent): void => {
    if (settled) return;
    settled = true;
    clear();
    userSignal?.removeEventListener("abort", onAbort);
    guarded.push(event);
    guarded.end();
    stopReading?.();
    stopReading = undefined;
  };

  function onAbort(): void {
    if (settled) return;
    note("user-abort");
    settleWith(failureEvent("aborted", "Request stopped before completion.", { model: options.model, partial }, now()));
    controller.abort();
  }

  const fire = (kind: "first-event-timeout" | "idle-timeout"): void => {
    if (settled) return;
    if (userSignal?.aborted) {
      onAbort();
      return;
    }
    const timeoutMs = kind === "first-event-timeout" ? options.firstEventTimeoutMs : options.idleTimeoutMs;
    note(kind, { timeoutMs });
    const message = stallTimeoutMessage(kind === "first-event-timeout" ? "first-event" : "idle", timeoutMs);
    settleWith(failureEvent("error", message, { model: options.model, partial }, now()));
    controller.abort();
  };

  const arm = (kind: "first-event-timeout" | "idle-timeout", ms: number): void => {
    clear();
    if (settled || ms <= 0) return;
    timer = setTimeout(() => fire(kind), ms);
  };

  const interrupt = (): void => {
    note("stream-interrupted");
    settleWith(failureEvent("error", streamInterruptedMessage(), { model: options.model, partial }, now()));
  };

  userSignal?.addEventListener("abort", onAbort, { once: true });
  if (userSignal?.aborted) {
    onAbort();
    return guarded;
  }
  arm("first-event-timeout", options.firstEventTimeoutMs);

  void (async () => {
    const iterator = source[Symbol.asyncIterator]();
    try {
      while (!settled) {
        // 每次读取只保留自己的 resolver：让所有事件去竞逐同一个挂起的 promise，会为每个增量都留下一份反应。
        const next = await new Promise<IteratorResult<AssistantMessageEvent>>((resolve, reject) => {
          stopReading = () => resolve({ done: true, value: undefined });
          Promise.resolve(iterator.next()).then(resolve, reject);
        });
        stopReading = undefined;
        if (settled) return;
        if (next.done) break;
        const event = next.value;
        if ("partial" in event && event.partial) partial = event.partial;
        if (isTerminal(event)) {
          // 提供方或代理可能在没有取消的情况下发出 aborted：转成可重试的断流，让重试与回退接手。
          if (!userSignal?.aborted && isUpstreamAbortedEvent(event)) {
            note("stream-interrupted", { errorMessage: event.type === "error" ? event.error.errorMessage : undefined });
            settleWith(failureEvent("error", streamInterruptedMessage(), { model: options.model, partial }, now()));
            return;
          }
          settleWith(event);
          return;
        }
        guarded.push(event);
        arm("idle-timeout", options.idleTimeoutMs);
      }
      // 规矩的提供方总会以 done 或 error 结束。流对象不声不响地结束时必须明确失败，不能让 result() 一直挂着。
      interrupt();
    } catch (error) {
      if (settled) return;
      if (userSignal?.aborted) {
        onAbort();
      } else if (isAbortLikeError(error)) {
        // 底层请求被对方中止（不是看门狗超时触发的）：按断流处理。
        interrupt();
      } else {
        note("transport-error", { errorCode: errorCodeOf(error), errorMessage: errorMessage(error) });
        settleWith(failureEvent("error", errorMessage(error), { model: options.model, partial }, now()));
      }
    } finally {
      // 提供方可能无视中止、让 next() 一直挂着：不要让转发任务等它收拾残局。
      try {
        void iterator.return?.().catch(() => undefined);
      } catch {
        // 尽力而为的清理。
      }
    }
  })();

  return guarded;
}

const installed = new WeakSet<object>();

/**
 * 给模型运行时装上看门狗：之后它的每一次 streamSimple 都经过 guardAssistantStream。
 * 每个运行时只装一次；返回是否装上了。
 */
export function installStallGuard(
  runtime: object,
  config: StallConfig | (() => StallConfig) = DEFAULT_STALL_CONFIG,
  onNote?: (note: StallNote) => void,
): boolean {
  if (runtime === null || typeof runtime !== "object" || installed.has(runtime)) return false;
  const holder = runtime as { streamSimple?: unknown };
  const original = holder.streamSimple;
  if (typeof original !== "function") return false;
  installed.add(runtime);
  const bound = (original as ModelRuntimeLike["streamSimple"]).bind(runtime);
  holder.streamSimple = (model: unknown, context: unknown, options?: StreamOptionsLike) => {
    const { firstEventTimeoutMs, idleTimeoutMs } = typeof config === "function" ? config() : config;
    const userSignal = options?.signal;
    if (userSignal?.aborted) {
      const cancelled = createAssistantMessageEventStream();
      cancelled.push(failureEvent("aborted", "Request stopped before completion.", { model }, Date.now()));
      cancelled.end();
      return cancelled;
    }
    const controller = new AbortController();
    const signal = userSignal ? AbortSignal.any([userSignal, controller.signal]) : controller.signal;
    const source = bound(model, context, { ...options, signal });
    return guardAssistantStream(source, { model, controller, userSignal, firstEventTimeoutMs, idleTimeoutMs, onNote });
  };
  return true;
}
