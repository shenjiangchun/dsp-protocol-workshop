import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyFailure, createFailureClassifier, failureText, shouldFallback, type FailureKind } from "../src/recovery/classify.ts";

const cases: Array<[string, unknown, FailureKind]> = [
  ["OpenAI 密钥错误", "401 Incorrect API key provided: sk-***. You can find your API key at https://platform.openai.com/account/api-keys.", "auth"],
  ["Anthropic 过载", "529 overloaded_error: Overloaded", "rate_limited"],
  ["限流", "429 Too Many Requests: Rate limit reached for gpt-4o on requests per min (RPM)", "rate_limited"],
  ["余额不足", "402 Insufficient balance: you have exceeded your credit balance", "quota_exhausted"],
  ["国内网关额度", "该模型今日额度已用完", "quota_exhausted"],
  ["模型不存在", "404 The model `gpt-9` does not exist or you do not have access to it.", "model_missing"],
  ["模型下线", "This model has been deprecated", "model_missing"],
  ["服务端错误", "503 Service Unavailable", "server_error"],
  ["暂时不可用", "The model is temporarily unavailable. Please try again later.", "server_error"],
  ["首个事件超时", "Model request timed out: the provider sent no response data within 180 seconds. The connection or provider may be stalled; the request can be retried.", "timeout"],
  ["空闲超时", "Model request timed out: the response stream stopped sending data for 120 seconds. The connection may have died silently; the request can be retried.", "timeout"],
  ["因超时而中止", "TimeoutError: The operation was aborted due to timeout", "timeout"],
  ["断流", "Model response stream was interrupted: connection error — the provider closed the stream before finishing the response. The request can be retried.", "stream_interrupted"],
  ["用户取消", "Request stopped before completion.", "aborted"],
  ["中止", "This operation was aborted", "aborted"],
  ["取消", "The user cancelled the request", "aborted"],
  ["上下文超限", "context_length_exceeded: This model's maximum context length is 128000 tokens. However, you requested 150000 tokens.", "context_overflow"],
  ["内容拦截", "The response was filtered due to the prompt triggering Azure OpenAI's content management policy.", "content_filter"],
  ["工具定义无效", "Invalid schema for function 'search_terms': 'required' is required to be provided and to be an array including every key in properties.", "invalid_request"],
  ["请求无效", "400 Bad Request: messages[3].content: unexpected token", "invalid_request"],
];

test("按文字归类常见的提供方与网关错误", () => {
  for (const [title, error, expected] of cases) {
    assert.equal(classifyFailure(error).kind, expected, title);
  }
});

test("结构化的错误：cause 链、状态码、助手消息的 stopReason", () => {
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  assert.equal(classifyFailure(new Error("fetch failed", { cause: reset })).kind, "transport");
  assert.equal(classifyFailure(new Error("fetch failed", { cause: new Error("socket hang up") })).kind, "stream_interrupted", "cause 链里更具体的症状优先");
  assert.equal(classifyFailure({ status: 503, message: "Something odd" }).kind, "server_error", "文字没有命中时按状态码归类");
  assert.equal(classifyFailure({ statusCode: 418, message: "teapot" }).kind, "unknown");
  assert.equal(classifyFailure({ role: "assistant", stopReason: "aborted", errorMessage: "x" }).kind, "aborted");
  assert.equal(classifyFailure(new Error("boom")).kind, "unknown");
  assert.equal(classifyFailure(undefined).kind, "unknown");
});

test("处置与归类一致：哪些该重试、哪些该换模型", () => {
  const neither: FailureKind[] = ["aborted", "context_overflow", "content_filter", "invalid_request", "unknown"];
  const fallbackOnly: FailureKind[] = ["auth", "quota_exhausted", "model_missing"];
  const both: FailureKind[] = ["rate_limited", "server_error", "timeout", "stream_interrupted", "transport"];
  for (const kind of neither) assert.deepEqual(classifyFailure(kindOf(kind)), { kind, retryable: false, fallback: false }, kind);
  for (const kind of fallbackOnly) assert.deepEqual(classifyFailure(kindOf(kind)), { kind, retryable: false, fallback: true }, kind);
  for (const kind of both) assert.deepEqual(classifyFailure(kindOf(kind)), { kind, retryable: true, fallback: true }, kind);
  assert.equal(shouldFallback("503 Service Unavailable"), true);
  assert.equal(shouldFallback("Invalid schema for function"), false);
});

test("网关自有规则排在缺省规则之前", () => {
  const gateway = createFailureClassifier([{ kind: "quota_exhausted", test: /GATEWAY_QUOTA/ }]);
  assert.equal(gateway("GATEWAY_QUOTA: 429").kind, "quota_exhausted");
  assert.equal(classifyFailure("GATEWAY_QUOTA: 429").kind, "rate_limited", "缺省分类器不受影响");
  const byObject = createFailureClassifier([{ kind: "server_error", test: (error) => (error as { code?: string })?.code === "GATEWAY_DOWN" }]);
  assert.equal(byObject(Object.assign(new Error("please retry", { cause: new Error("x") }), { code: "GATEWAY_DOWN" })).kind, "server_error");
});

test("错误文字拉平：名称、错误码、状态码、cause 链", () => {
  assert.equal(failureText(new Error("boom")), "boom");
  assert.equal(failureText(Object.assign(new Error("boom"), { code: "ECONNREFUSED" })), "ECONNREFUSED: boom");
  assert.equal(failureText(new Error("outer", { cause: "inner" })), "outer ← caused by: inner");
  assert.equal(failureText({ role: "assistant", errorMessage: "bad" }), "bad");
  assert.equal(failureText({ status: 429, message: "slow down" }), "429: slow down");
  assert.equal(failureText("plain text"), "plain text");
});

// 用一段注定落进 unknown 的文字，造出指定归类的输入。
function kindOf(kind: FailureKind): string {
  const sample: Record<FailureKind, string> = {
    aborted: "Request stopped before completion.",
    context_overflow: "prompt is too long",
    content_filter: "content filter",
    invalid_request: "bad request",
    auth: "401 Unauthorized",
    rate_limited: "429 Too Many Requests",
    quota_exhausted: "402 Payment Required",
    model_missing: "404 model not found",
    server_error: "500 Internal Server Error",
    timeout: "timed out",
    stream_interrupted: "socket hang up",
    transport: "fetch failed",
    unknown: "something inexplicable",
  };
  return sample[kind];
}
