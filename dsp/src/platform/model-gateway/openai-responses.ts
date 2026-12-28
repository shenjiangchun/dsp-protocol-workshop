/**
 * OpenAI Responses 线路：POST {base}/v1/responses，密钥放 Authorization: Bearer。
 * 系统提示词放 instructions，对话放 input；流式事件以 type 区分（response.output_text.delta 是正文分片），
 * 停止原因与用量在收尾事件（response.completed / response.incomplete）里的 response 对象上。
 */
import { count, feed, field, isRecord } from "./wire.ts";
import type { Collector, RecordOf, Wire } from "./wire.ts";

/** output 里所有 output_text 分片拼起来。 */
const textOf = (response: unknown): string => {
  let text = "";
  const output = field(response, "output");
  if (!Array.isArray(output)) return "";
  for (const item of output) {
    const content = field(item, "content");
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") text += part.text;
    }
  }
  return text;
};

/** 停止原因：completed 是 end_turn；incomplete 看 incomplete_details.reason，max_output_tokens 说成 max_tokens，其余原样带回。 */
const stopReasonOf = (response: unknown): string => {
  const status = field(response, "status");
  if (status === "completed") return "end_turn";
  if (typeof status !== "string") return "";
  if (status !== "incomplete") return status;
  const reason = field(field(response, "incomplete_details"), "reason");
  return reason === "max_output_tokens" ? "max_tokens" : typeof reason === "string" ? reason : "incomplete";
};

/** response 对象上的模型名、停止原因与用量，收尾事件与非流式应答共用。 */
const apply = (collector: Collector, response: unknown): void => {
  if (typeof field(response, "model") === "string") collector.model = field(response, "model") as string;
  const stop = stopReasonOf(response);
  if (stop !== "") collector.stopReason = stop;
  const usage = field(response, "usage");
  if (isRecord(usage)) {
    const tokensIn = count(field(usage, "input_tokens"));
    const tokensOut = count(field(usage, "output_tokens"));
    if (tokensIn > 0) collector.tokensIn = tokensIn;
    if (tokensOut > 0) collector.tokensOut = tokensOut;
  }
};

const event = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  const response = field(value, "response");
  switch (value.type) {
    case "response.output_text.delta":
      if (typeof value.delta === "string") collector.addText(value.delta);
      break;
    case "response.completed":
    case "response.incomplete":
      apply(collector, response);
      collector.stopped = true;
      break;
    case "response.failed":
      throw collector.errorOf(field(response, "error") ?? response);
    case "error":
      // 顶层的错误事件：code 与 message 直接放在事件上
      throw collector.errorOf({ code: field(value, "code"), message: field(value, "message") });
    default:
      break;
  }
};

/** 非流式的一次性应答；失败的 response 与错误体也长这样，先拦下。 */
const whole = (collector: Collector, value: unknown): void => {
  if (!isRecord(value)) return;
  collector.throwIfErrorBody(value);
  apply(collector, value);
  const text = textOf(value);
  if (text !== "") collector.addText(text);
  collector.stopped = true;
};

export const OPENAI_RESPONSES_WIRE: Wire = {
  path: "/v1/responses",
  headers: (apiKey) => ({ "content-type": "application/json", authorization: `Bearer ${apiKey}` }),
  body: (input) => {
    const body: RecordOf = {
      model: input.model,
      input: input.messages,
      max_output_tokens: input.maxTokens,
      temperature: input.temperature,
      stream: true,
    };
    if (input.system !== undefined && input.system !== "") body.instructions = input.system;
    return body;
  },
  data: feed(event),
  whole,
};
