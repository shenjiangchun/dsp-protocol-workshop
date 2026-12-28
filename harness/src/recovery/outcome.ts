// 运行结果归类：一次运行落定之后，它是正常完成，还是被什么打断了。
// 区分用户主动取消与干净完成，也区分意料之外的中断：非用户的中止（工具审阅拒绝、运行时关闭）、
// 输出被长度截断、工具批次没执行完、空回复、提供方或传输错误。
// 照 Piora 的 run-outcome，输出内核自己的 RunOutcome：路由把它写进命令账本的终态。

import type { RunOutcome } from "../session/session-like.ts";
import { classifyFailure, type FailureKind } from "./classify.ts";

/** 运行被中止的原因。用户取消之外的中止都算运行没有做完。budget：运行超出了预算。 */
export type AbortReason = "cancelled" | "tool_review_denied" | "shutdown" | "budget";

export interface OutcomeInput {
  /** 这一轮运行期间产生的消息，从运行开始处的下一条起。 */
  messages: readonly unknown[];
  abortReason?: AbortReason;
  abortDetail?: string;
}

const ERROR_CODES: Readonly<Record<FailureKind, string>> = {
  aborted: "MODEL_UPSTREAM_ABORT",
  context_overflow: "MODEL_CONTEXT_OVERFLOW",
  content_filter: "MODEL_CONTENT_FILTERED",
  invalid_request: "MODEL_INVALID_REQUEST",
  auth: "MODEL_UNAUTHORIZED",
  rate_limited: "MODEL_RATE_LIMITED",
  quota_exhausted: "MODEL_QUOTA_EXHAUSTED",
  model_missing: "MODEL_NOT_FOUND",
  server_error: "MODEL_UNAVAILABLE",
  timeout: "MODEL_TIMEOUT",
  stream_interrupted: "MODEL_STREAM_INTERRUPTED",
  transport: "MODEL_TRANSPORT_ERROR",
  unknown: "MODEL_ERROR",
};

interface MessageLike {
  role?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: unknown;
}

function isAssistant(message: unknown): message is MessageLike {
  return typeof message === "object" && message !== null && (message as MessageLike).role === "assistant";
}

function hasVisibleContent(message: MessageLike): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => {
    if (!block || typeof block !== "object") return false;
    const item = block as { type?: string; text?: unknown };
    if (item.type === "text") return typeof item.text === "string" && item.text.trim().length > 0;
    return item.type === "image" || item.type === "toolCall";
  });
}

function hasToolCall(message: MessageLike): boolean {
  return Array.isArray(message.content) && message.content.some((block) => (block as { type?: string } | null)?.type === "toolCall");
}

/** 归类一次运行。返回 undefined 表示正常完成。 */
export function classifyRunOutcome(input: OutcomeInput): RunOutcome | undefined {
  if (input.abortReason === "cancelled") return { kind: "cancelled", errorCode: "CANCELLED", errorMessage: input.abortDetail };
  if (input.abortReason === "tool_review_denied") {
    return { kind: "failed", errorCode: "TOOL_REVIEW_DENIED", errorMessage: input.abortDetail ?? "工具调用被审阅拒绝，运行终止" };
  }
  // 是哪一项预算用完，路由的预算守卫知道；这里只给出笼统的码。
  if (input.abortReason === "budget") return { kind: "budget_exhausted", errorCode: "BUDGET_EXHAUSTED", errorMessage: input.abortDetail ?? "运行超出预算" };
  if (input.abortReason !== undefined) {
    return { kind: "interrupted", errorCode: "RUN_INTERRUPTED", errorMessage: input.abortDetail ?? `运行被中止：${input.abortReason}` };
  }

  let latest: MessageLike | undefined;
  for (let index = input.messages.length - 1; index >= 0; index -= 1) {
    const message = input.messages[index];
    if (isAssistant(message)) {
      latest = message;
      break;
    }
  }
  if (!latest) return undefined;

  if (latest.stopReason === "error") {
    const errorMessage = latest.errorMessage ?? "Model request failed";
    return { kind: "failed", errorCode: ERROR_CODES[classifyFailure({ errorMessage }).kind], errorMessage };
  }
  if (latest.stopReason === "aborted") {
    // 没有取消记录却报中止：多半是对方断开了流。
    return { kind: "failed", errorCode: ERROR_CODES.aborted, errorMessage: latest.errorMessage ?? "模型响应在完成之前被中止" };
  }
  if (latest.stopReason === "length") {
    return { kind: "failed", errorCode: "OUTPUT_TRUNCATED", errorMessage: "回复在达到输出长度上限时被截断，任务没有做完" };
  }

  const tail = input.messages[input.messages.length - 1];
  const tailIsToolResult = typeof tail === "object" && tail !== null && (tail as MessageLike).role === "toolResult";
  if (latest.stopReason === "toolUse" || (tailIsToolResult && hasToolCall(latest))) {
    return { kind: "failed", errorCode: "TOOL_BATCH_TERMINATED", errorMessage: "运行在工具批次执行完之前结束" };
  }
  if (!hasVisibleContent(latest)) {
    return { kind: "failed", errorCode: "MODEL_EMPTY_RESPONSE", errorMessage: "模型返回了空回复" };
  }
  return undefined;
}

export { ERROR_CODES as FAILURE_ERROR_CODES };
