// 测试用的流事件工厂：按 pi-ai 的形状造助手消息与事件，不依赖任何提供方。
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream } from "@earendil-works/pi-ai";

type StartEvent = Extract<AssistantMessageEvent, { type: "start" }>;
type DeltaEvent = Extract<AssistantMessageEvent, { type: "text_delta" }>;
type DoneEvent = Extract<AssistantMessageEvent, { type: "done" }>;
type ErrorEvent = Extract<AssistantMessageEvent, { type: "error" }>;

export function assistantMessage(patch: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "openai",
    model: "gpt-test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
    ...patch,
  } as AssistantMessage;
}

export const startEvent = (): StartEvent => ({ type: "start", partial: assistantMessage({ stopReason: "pending" }) });

export const textDelta = (delta: string): DeltaEvent => ({
  type: "text_delta",
  contentIndex: 0,
  delta,
  partial: assistantMessage({ stopReason: "pending" }),
});

export const doneEvent = (): DoneEvent => ({ type: "done", reason: "stop", message: assistantMessage() });

export const errorEvent = (errorMessage: string, reason: "error" | "aborted" = "error"): ErrorEvent => ({
  type: "error",
  reason,
  error: assistantMessage({ stopReason: reason, errorMessage }),
});

export const newStream = (): AssistantMessageEventStream => createAssistantMessageEventStream();

/** 一个一读取就抛错的源流。 */
export function throwingStream(error: Error): AssistantMessageEventStream {
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        throw error;
      },
      return: async () => ({ done: true as const, value: undefined }),
    }),
  } as unknown as AssistantMessageEventStream;
}
