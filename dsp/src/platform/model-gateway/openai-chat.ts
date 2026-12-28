/**
 * OpenAI Chat Completions 线路：POST {base}/v1/chat/completions，密钥放 Authorization: Bearer。
 * 系统提示词是 messages 里第一条 role 为 system 的消息；流式分片的正文在 choices[].delta.content，
 * 用量要带 stream_options.include_usage 才给，在最后一个 choices 为空的分片里；data: [DONE] 收尾。
 */
import { count, feed, field, isRecord } from "./wire.ts";
import type { Collector, Wire } from "./wire.ts";

/** 停止原因说成 anthropic 的叫法（下游只认 max_tokens）；对不上的原样带回。 */
const stopReasonOf = (finish: string): string => (finish === "stop" ? "end_turn" : finish === "length" ? "max_tokens" : finish);

/** 消息正文：规范里是字符串（或 null）；内容分片的数组也认，只取文本。 */
const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") text += part.text;
  }
  return text;
};

const usageOf = (collector: Collector, usage: unknown): void => {
  if (!isRecord(usage)) return;
  const tokensIn = count(field(usage, "prompt_tokens"));
  const tokensOut = count(field(usage, "completion_tokens"));
  if (tokensIn > 0) collector.tokensIn = tokensIn;
  if (tokensOut > 0) collector.tokensOut = tokensOut;
};

const event = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  // 网关在流里报错：分片上直接带 error
  if (value.error !== undefined) throw collector.errorOf(value.error);
  if (typeof value.model === "string") collector.model = value.model;
  const choices = value.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      const text = textOf(field(field(choice, "delta"), "content"));
      if (text !== "") collector.addText(text);
      const finish = field(choice, "finish_reason");
      if (typeof finish === "string" && finish !== "") collector.stopReason = stopReasonOf(finish);
    }
  }
  usageOf(collector, value.usage);
};

/** 非流式的一次性应答；错误体也长这样，先拦下。 */
const whole = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  collector.throwIfErrorBody(value);
  if (typeof value.model === "string") collector.model = value.model;
  const choices = value.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (!isRecord(choice)) continue;
      const text = textOf(field(field(choice, "message"), "content"));
      if (text !== "") collector.addText(text);
      const finish = field(choice, "finish_reason");
      if (typeof finish === "string" && finish !== "") collector.stopReason = stopReasonOf(finish);
    }
  }
  usageOf(collector, value.usage);
  collector.stopped = true;
};

export const OPENAI_CHAT_WIRE: Wire = {
  path: "/v1/chat/completions",
  headers: (apiKey) => ({ "content-type": "application/json", authorization: `Bearer ${apiKey}` }),
  body: (input) => ({
    model: input.model,
    messages: [...(input.system === undefined || input.system === "" ? [] : [{ role: "system", content: input.system }]), ...input.messages],
    // 不用 max_completion_tokens：兼容 OpenAI 写法的网关对它的支持参差，max_tokens 哪里都认
    max_tokens: input.maxTokens,
    temperature: input.temperature,
    stream: true,
    // 不带这一项，流式应答里就没有用量
    stream_options: { include_usage: true },
  }),
  data: feed(event),
  whole,
};
