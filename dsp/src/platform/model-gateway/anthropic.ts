/**
 * Anthropic Messages 线路：POST {base}/v1/messages，密钥放 x-api-key，流式事件以 type 区分。
 * 平台的中转网关默认走的就是这一套。
 */
import { count, feed, field, isRecord } from "./wire.ts";
import type { Collector, RecordOf, Wire } from "./wire.ts";

const event = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  const message = field(value, "message");
  const delta = field(value, "delta");
  switch (value.type) {
    case "message_start":
      if (typeof field(message, "model") === "string") collector.model = field(message, "model") as string;
      collector.tokensIn = count(field(field(message, "usage"), "input_tokens"));
      break;
    case "content_block_delta":
      if (field(delta, "type") === "text_delta" && typeof field(delta, "text") === "string") collector.addText(field(delta, "text") as string);
      else if (field(delta, "type") === "thinking_delta" && typeof field(delta, "thinking") === "string") collector.addThinking(field(delta, "thinking") as string);
      break;
    case "message_delta":
      if (typeof field(delta, "stop_reason") === "string") collector.stopReason = field(delta, "stop_reason") as string;
      collector.tokensOut = count(field(field(value, "usage"), "output_tokens")) || collector.tokensOut;
      break;
    case "error":
      throw collector.errorOf(field(value, "error"));
    case "message_stop":
      collector.stopped = true;
      break;
    default:
      break;
  }
};

/** 非流式的一次性应答。网关偶尔拿 200 包一个错误体回来，先拦下。 */
const whole = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  collector.throwIfErrorBody(value);
  if (typeof value.model === "string") collector.model = value.model;
  if (typeof value.stop_reason === "string") collector.stopReason = value.stop_reason;
  collector.tokensIn = count(field(field(value, "usage"), "input_tokens"));
  collector.tokensOut = count(field(field(value, "usage"), "output_tokens"));
  const blocks = field(value, "content");
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") collector.addText(block.text);
      else if (isRecord(block) && block.type === "thinking" && typeof block.thinking === "string") collector.addThinking(block.thinking);
    }
  }
  collector.stopped = true;
};

export const ANTHROPIC_WIRE: Wire = {
  path: "/v1/messages",
  headers: (apiKey, version) => ({ "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": version }),
  body: (input) => {
    const body: RecordOf = {
      model: input.model,
      max_tokens: input.maxTokens,
      temperature: input.temperature,
      stream: true,
      messages: input.messages,
    };
    // 思考默认关掉：思考的 token 也算在输出上限里
    if (!input.thinking) body.thinking = { type: "disabled" };
    if (input.system !== undefined && input.system !== "") body.system = input.system;
    return body;
  },
  data: feed(event),
  whole,
};
