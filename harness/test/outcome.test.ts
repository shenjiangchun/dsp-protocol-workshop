import assert from "node:assert/strict";
import { test } from "node:test";
import { FAILURE_ERROR_CODES, classifyRunOutcome } from "../src/recovery/outcome.ts";

const assistant = (stopReason: string, patch: Record<string, unknown> = {}): Record<string, unknown> => ({ role: "assistant", stopReason, content: [], ...patch });
const reply = (text: string): Record<string, unknown> => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const failed = (errorMessage: string): Record<string, unknown> => assistant("error", { errorMessage });

test("正常完成：返回 undefined", () => {
  assert.equal(classifyRunOutcome({ messages: [{ role: "user", content: "你好" }, reply("你好，有什么可以帮忙？")] }), undefined);
  assert.equal(classifyRunOutcome({ messages: [{ role: "user", content: "看图" }, assistant("stop", { content: [{ type: "image", data: "…" }] })] }), undefined);
  assert.equal(classifyRunOutcome({ messages: [] }), undefined, "这一轮没有助手消息");
});

test("中止：用户取消算取消；审阅拒绝、关闭都算运行没有做完", () => {
  assert.deepEqual(classifyRunOutcome({ messages: [reply("做到一半")], abortReason: "cancelled" }), {
    kind: "cancelled",
    errorCode: "CANCELLED",
    errorMessage: undefined,
  });
  const denied = classifyRunOutcome({ messages: [assistant("toolUse", { content: [{ type: "toolCall", id: "t1", name: "dry_run_sql" }] })], abortReason: "tool_review_denied" });
  assert.equal(denied?.kind, "failed");
  assert.equal(denied?.errorCode, "TOOL_REVIEW_DENIED");
  const shutdown = classifyRunOutcome({ messages: [], abortReason: "shutdown", abortDetail: "应用关闭" });
  assert.equal(shutdown?.kind, "interrupted");
  assert.equal(shutdown?.errorCode, "RUN_INTERRUPTED");
  assert.equal(shutdown?.errorMessage, "应用关闭");
});

test("模型错误按失败分类带上错误码", () => {
  const cases: Array<[string, string]> = [
    ["Model request timed out: the provider sent no response data within 180 seconds.", "MODEL_TIMEOUT"],
    ["Model response stream was interrupted: connection error — the provider closed the stream before finishing the response.", "MODEL_STREAM_INTERRUPTED"],
    ["fetch failed", "MODEL_TRANSPORT_ERROR"],
    ["prompt is too long", "MODEL_CONTEXT_OVERFLOW"],
    ["content filter blocked this request", "MODEL_CONTENT_FILTERED"],
    ["Invalid schema for function 'x'", "MODEL_INVALID_REQUEST"],
    ["401 Unauthorized", "MODEL_UNAUTHORIZED"],
    ["429 Too Many Requests", "MODEL_RATE_LIMITED"],
    ["402 Payment Required", "MODEL_QUOTA_EXHAUSTED"],
    ["404 model not found", "MODEL_NOT_FOUND"],
    ["503 Service Unavailable", "MODEL_UNAVAILABLE"],
    ["something inexplicable", "MODEL_ERROR"],
  ];
  for (const [errorMessage, errorCode] of cases) {
    const outcome = classifyRunOutcome({ messages: [reply("之前的回复"), failed(errorMessage)] });
    assert.deepEqual(outcome, { kind: "failed", errorCode, errorMessage }, errorMessage);
  }
  assert.equal(Object.keys(FAILURE_ERROR_CODES).length, cases.length + 1, "每一种失败归类都有对应的错误码");
});

test("上游中止、输出截断、工具批次没执行完、空回复：各有错误码", () => {
  const aborted = classifyRunOutcome({ messages: [assistant("aborted", { errorMessage: "Request was aborted." })] });
  assert.equal(aborted?.errorCode, "MODEL_UPSTREAM_ABORT");

  const truncated = classifyRunOutcome({ messages: [assistant("length", { content: [{ type: "text", text: "写到一半" }] })] });
  assert.equal(truncated?.kind, "failed");
  assert.equal(truncated?.errorCode, "OUTPUT_TRUNCATED");

  const midBatch = classifyRunOutcome({
    messages: [
      assistant("toolUse", { content: [{ type: "toolCall", id: "t1", name: "search_terms" }, { type: "toolCall", id: "t2", name: "get_metric" }] }),
      { role: "toolResult", toolCallId: "t1", toolName: "search_terms", content: [] },
    ],
  });
  assert.equal(midBatch?.errorCode, "TOOL_BATCH_TERMINATED", "最后一条是工具结果、助手却停在 toolUse：批次没有执行完");

  const empty = classifyRunOutcome({ messages: [reply("   "), assistant("stop")] });
  assert.equal(empty?.errorCode, "MODEL_EMPTY_RESPONSE");
});

test("只看这一轮的消息：上一轮留下的错误不影响这一轮", () => {
  const outcome = classifyRunOutcome({ messages: [failed("503 Service Unavailable"), reply("这是这一轮的回复")] });
  assert.equal(outcome, undefined);
});
