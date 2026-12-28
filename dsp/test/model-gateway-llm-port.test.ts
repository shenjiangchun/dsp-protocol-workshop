/**
 * 大模型端口的真实实现：建在模型网关客户端上。假客户端测语义，桩 fetch 测真的客户端接到端口上的请求形状。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createGatewayLlmPort } from "../src/platform/model-gateway/llm-port.ts";
import { createMessagesClient } from "../src/platform/model-gateway/client.ts";
import { ModelGatewayError } from "../src/platform/model-gateway/types.ts";
import type { CompleteRequest, CompleteResult, MessagesClient } from "../src/platform/model-gateway/types.ts";
import { DspError, detailOf } from "../src/core/errors.ts";
import type { LlmRequest } from "../src/platform/ports.ts";
import { llmTool } from "../src/tools/llm.ts";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { expectDsp, makeCall, makeRuntime, makeStep } from "./tools-helpers.ts";

function fakeClient(result: CompleteResult | Error): { client: MessagesClient; requests: CompleteRequest[] } {
  const requests: CompleteRequest[] = [];
  return {
    requests,
    client: {
      async complete(req) {
        requests.push(req);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

const OK: CompleteResult = { text: "这段数字说明华东区在回升。", stopReason: "end_turn", tokensIn: 120, tokensOut: 40, elapsedMs: 5 };
/** 等到它抛出的 DspError；没抛或抛的不是 DspError 都算失败。 */
async function caught(promise: Promise<unknown>): Promise<DspError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof DspError, `应抛 DspError，实际是 ${String(err)}`);
    return err;
  }
  throw new Error("应当抛错，却没有");
}

const context = (): LlmRequest["context"] => ({ runId: "run-1", principal: { kind: "caller", caller: { id: "bob", roles: ["sales"], isAdmin: false, credentials: {} } }, signal: new AbortController().signal });

describe("大模型端口：正常路径", () => {
  test("提示词作为一条 user 消息发出；maxTokens 与温度按线路补齐；返回文本与用量", async () => {
    const main = fakeClient(OK);
    const port = createGatewayLlmPort({ default: { client: main.client, maxTokens: 800, temperature: 0.2 } });
    assert.equal(port.isAvailable(), true);
    const result = await port.complete({ prompt: "解读这张表", context: context() });
    assert.deepEqual(result, { text: OK.text, tokensIn: 120, tokensOut: 40 });
    assert.deepEqual(main.requests, [{ messages: [{ role: "user", content: "解读这张表" }], maxTokens: 800, temperature: 0.2, signal: context().signal }]);
  });

  test("协议写了别名就走那条线路；写了 maxTokens 就用它", async () => {
    const main = fakeClient(OK);
    const fast = fakeClient({ ...OK, text: "简短" });
    const port = createGatewayLlmPort({ default: { client: main.client }, routes: { haiku: { client: fast.client } } });
    const result = await port.complete({ prompt: "一句话", model: "haiku", maxTokens: 64, context: context() });
    assert.equal(result.text, "简短");
    assert.equal(main.requests.length, 0);
    assert.equal(fast.requests[0]?.maxTokens, 64);
    assert.equal("temperature" in (fast.requests[0] ?? {}) && fast.requests[0]?.temperature !== undefined, false);
  });

  test("没有登记的别名报 TOOL，不发请求", async () => {
    const main = fakeClient(OK);
    const port = createGatewayLlmPort({ default: { client: main.client } });
    const error = await caught(port.complete({ prompt: "x", model: "nope", context: context() }));
    assert.equal(error.code, "TOOL");
    assert.match(error.message, /「nope」没有登记/);
    assert.equal(main.requests.length, 0);
  });

  test("线路里什么都没写时请求里不带 maxTokens 与 temperature", async () => {
    const main = fakeClient(OK);
    await createGatewayLlmPort({ default: { client: main.client } }).complete({ prompt: "x", context: context() });
    assert.deepEqual(Object.keys(main.requests[0] ?? {}).sort(), ["messages", "signal"]);
  });
});

describe("大模型端口：失败折算", () => {
  const portWith = (err: Error) => createGatewayLlmPort({ default: { client: fakeClient(err).client } });
  const text = JSON.stringify;

  test("超时是 TIMEOUT，可按 timeout 重试；信息里不带提示词", async () => {
    const prompt = "解读这张表：客户张三的订单 12 笔";
    const error = await caught(portWith(new ModelGatewayError("timeout", "等了 30 秒")).complete({ prompt, context: context() }));
    assert.equal(error.code, "TIMEOUT");
    assert.deepEqual(error.detail, { retryable: ["timeout"] });
    assert.equal(text(error).includes("张三"), false);
  });

  test("限流、过载、连不上、网关 5xx 标成 unavailable；带状态码", async () => {
    for (const [kind, status] of [["unavailable", 429], ["unavailable", 503], ["network", undefined]] as const) {
      const error = await caught(portWith(new ModelGatewayError(kind, "busy", status)).complete({ prompt: "x", context: context() }));
      assert.equal(error.code, "TOOL");
      assert.deepEqual(error.detail, { kind, ...(status === undefined ? {} : { status }), retryable: ["unavailable"] });
    }
  });

  test("鉴权、请求错误、应答格式不对、空内容：TOOL，不标重试类别", async () => {
    for (const kind of ["http", "protocol", "empty"] as const) {
      const error = await caught(portWith(new ModelGatewayError(kind, "bad")).complete({ prompt: "x", context: context() }));
      assert.equal(error.code, "TOOL");
      assert.equal(detailOf(error).kind, kind);
      assert.equal("retryable" in detailOf(error), false);
    }
    const http = await caught(portWith(new ModelGatewayError("http", "no", 403)).complete({ prompt: "x", context: context() }));
    assert.match(http.message, /HTTP 403/);
  });

  test("输出被 token 上限截断时报 LIMIT，不把半截话当结果", async () => {
    const port = createGatewayLlmPort({ default: { client: fakeClient({ ...OK, text: "华东区在", stopReason: "max_tokens" }).client } });
    const error = await caught(port.complete({ prompt: "x", maxTokens: 100, context: context() }));
    assert.equal(error.code, "LIMIT");
    assert.match(error.message, /100/);
    assert.deepEqual(error.detail, { stopReason: "max_tokens", tokensOut: 40 });
  });

  test("运行被取消时的异常原样抛出（引擎按取消处理）；别的未知异常包成 TOOL，不带出原因里的内容", async () => {
    const cancelled = new Error("运行已取消");
    const port = createGatewayLlmPort({ default: { client: { complete: async () => { throw cancelled; } } } });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(port.complete({ prompt: "x", context: { ...context(), signal: controller.signal } }), (err: unknown) => err === cancelled);
    const leaking = createGatewayLlmPort({ default: { client: { complete: async () => { throw new Error("提示词里的数据行：客户张三"); } } } });
    const wrapped = await caught(leaking.complete({ prompt: "x", context: context() }));
    assert.equal(wrapped.code, "TOOL");
    assert.equal(wrapped.message, "大模型调用失败");
    assert.equal(JSON.stringify({ code: wrapped.code, message: wrapped.message, hint: wrapped.hint, detail: wrapped.detail }).includes("张三"), false);
  });

  test("经 llm 工具跑一遍：端口报的 TIMEOUT 带上步骤位置，提示词不出现在错误里", async () => {
    const port = portWith(new ModelGatewayError("timeout", "慢"));
    const rt = makeRuntime({ ports: { llm: port } });
    const body = { kind: "llm" as const, renderPrompt: () => "客户的机密订单：99 件" } satisfies Partial<Extract<BodyPlan, { kind: "llm" }>>;
    const step: PlanStep = makeStep("llm", body);
    // 步骤位置由引擎在更外层补上；端口给的是错误码、重试类别与不带数据的说明
    const error = await caught(llmTool.run(makeCall(step, { rt })));
    assert.equal(error.code, "TIMEOUT");
    assert.deepEqual(error.detail, { retryable: ["timeout"] });
    assert.equal(JSON.stringify({ message: error.message, hint: error.hint, detail: error.detail }).includes("机密订单"), false);
  });
});

describe("大模型端口：接真的网关客户端", () => {
  test("anthropic 线路：提示词进 messages，maxTokens 进 max_tokens；流式应答拼成文本", async () => {
    const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchStub: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      const events = [
        { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "结论：" } },
        { type: "content_block_delta", delta: { type: "text_delta", text: "正常" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
        { type: "message_stop" },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const client = createMessagesClient({ baseUrl: "http://gateway.invalid", apiKey: "k", model: "m", fetch: fetchStub });
    const port = createGatewayLlmPort({ default: { client, maxTokens: 300 } });
    const result = await port.complete({ prompt: "解读", context: context() });
    assert.equal(result.text, "结论：正常");
    assert.equal(seen[0]?.url, "http://gateway.invalid/v1/messages");
    assert.deepEqual(seen[0]?.body.messages, [{ role: "user", content: "解读" }]);
    assert.equal(seen[0]?.body.max_tokens, 300);
    assert.equal(result.tokensIn, 20);
    assert.equal(result.tokensOut, 12);
  });

  test("openai-chat 线路：网关回 429，端口报 unavailable", async () => {
    const fetchStub: typeof fetch = async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429, headers: { "content-type": "application/json" } });
    const client = createMessagesClient({ baseUrl: "http://gateway.invalid", apiKey: "k", model: "m", protocol: "openai-chat", fetch: fetchStub });
    const port = createGatewayLlmPort({ default: { client } });
    const error = await caught(port.complete({ prompt: "x", context: context() }));
    assert.equal(error.code, "TOOL");
    assert.deepEqual(detailOf(error).retryable, ["unavailable"]);
    assert.equal(detailOf(error).status, 429);
  });
});
