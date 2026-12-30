// 模型网关客户端的三种线路：请求形状（路径、鉴权头、消息映射）、流式与非流式应答的映射、各类失败与畸形应答。
// 网关是 127.0.0.1 上的假货，密钥是编造的；测试不碰外网。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createMessagesClient, gatewayEndpoint, messagesEndpoint } from "../src/platform/model-gateway/client.ts";
import type { MessagesClientOptions, ModelProtocol } from "../src/platform/model-gateway/client.ts";
import { closedPort, drop, failure, FakeGateway, fail, hang, json, jsonReply, KEY, raw, rawSse, sse, streamEvents, streamReply } from "./model-gateway-helpers.ts";
import type { GatewayCall } from "./model-gateway-helpers.ts";

const TURNS = [
  { role: "user" as const, content: "你好" },
  { role: "assistant" as const, content: "你好，有什么可以帮你" },
  { role: "user" as const, content: "写个排行" },
];
const ASK = { system: "你是助手", messages: TURNS };

/** 各线路自己的一套：路径、停止原因的叫法、流里报错的事件长相、请求形状的断言。 */
interface Line {
  protocol: ModelProtocol;
  /** 挂在地址后面的路径。 */
  path: string;
  /** 正常说完的停止原因（线路自己的叫法）。 */
  done: string;
  /** 输出在上限处被截断的停止原因（线路自己的叫法）。 */
  cut: string;
  /** 流里报提供方不可用的事件。 */
  busy: (message?: string) => unknown;
  /** 流里报鉴权或请求错的事件。 */
  refused: (message?: string) => unknown;
  /** 请求形状：路径、鉴权头、消息映射。 */
  check(call: GatewayCall): void;
}

const LINES: Line[] = [
  {
    protocol: "anthropic",
    path: "/v1/messages",
    done: "end_turn",
    cut: "max_tokens",
    busy: (message = "Overloaded") => ({ type: "error", error: { type: "overloaded_error", message } }),
    refused: (message = "max_tokens: 4096 > 1024, which is the maximum allowed number of output tokens") => ({ type: "error", error: { type: "invalid_request_error", message } }),
    check(call) {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "/v1/messages");
      assert.equal(call.headers["x-api-key"], KEY);
      assert.equal(call.headers["anthropic-version"], "2023-06-01");
      assert.equal(call.headers.authorization, undefined);
      assert.match(String(call.headers["content-type"]), /^application\/json/);
      assert.deepEqual(call.body, {
        model: "opus",
        max_tokens: 4096,
        temperature: 0.2,
        stream: true,
        messages: TURNS,
        thinking: { type: "disabled" },
        system: "你是助手",
      });
    },
  },
  {
    protocol: "openai-chat",
    path: "/v1/chat/completions",
    done: "stop",
    cut: "length",
    busy: (message = "The server had an error while processing your request.") => ({ error: { message, type: "server_error", param: null, code: null } }),
    refused: (message = "Incorrect API key provided") => ({ error: { message, type: "invalid_request_error", param: null, code: "invalid_api_key" } }),
    check(call) {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "/v1/chat/completions");
      assert.equal(call.headers.authorization, `Bearer ${KEY}`);
      assert.equal(call.headers["x-api-key"], undefined);
      assert.equal(call.headers["anthropic-version"], undefined);
      assert.match(String(call.headers["content-type"]), /^application\/json/);
      assert.deepEqual(call.body, {
        model: "opus",
        messages: [{ role: "system", content: "你是助手" }, ...TURNS],
        max_tokens: 4096,
        temperature: 0.2,
        stream: true,
        stream_options: { include_usage: true },
      });
    },
  },
  {
    protocol: "openai-responses",
    path: "/v1/responses",
    done: "completed",
    cut: "max_output_tokens",
    busy: (message = "Rate limit reached for gpt-4o in organization org-x on tokens per min (TPM)") => ({
      event: "error",
      data: { type: "error", code: "rate_limit_exceeded", message },
    }),
    refused: (message = "The prompt is invalid") => ({ event: "error", data: { type: "error", code: "invalid_prompt", message, param: null, sequence_number: 1 } }),
    check(call) {
      assert.equal(call.method, "POST");
      assert.equal(call.url, "/v1/responses");
      assert.equal(call.headers.authorization, `Bearer ${KEY}`);
      assert.equal(call.headers["x-api-key"], undefined);
      assert.match(String(call.headers["content-type"]), /^application\/json/);
      assert.deepEqual(call.body, {
        model: "opus",
        input: TURNS,
        max_output_tokens: 4096,
        temperature: 0.2,
        stream: true,
        instructions: "你是助手",
      });
    },
  },
];

/** 一条 SSE 记录：字符串原样当 data，对象按 JSON；带 event 与 data 的写成 event 行加 data 行。冒号后面故意不加空格。 */
const dataLine = (event: unknown): string => {
  if (typeof event === "object" && event !== null && "event" in event && "data" in event) {
    const { event: name, data } = event as { event: string; data: unknown };
    return `event:${name}\ndata:${typeof data === "string" ? data : JSON.stringify(data)}\n`;
  }
  return `data:${typeof event === "string" ? event : JSON.stringify(event)}\n`;
};

describe("端点", () => {
  it("三种线路各有路径；地址带 /v1 或完整端点时照用，末尾的斜杠不算", () => {
    for (const line of LINES) {
      assert.equal(gatewayEndpoint("http://gw.example.com", line.protocol), `http://gw.example.com${line.path}`);
      assert.equal(gatewayEndpoint("http://gw.example.com/v1/", line.protocol), `http://gw.example.com${line.path}`);
      assert.equal(gatewayEndpoint(`http://gw.example.com${line.path}`, line.protocol), `http://gw.example.com${line.path}`);
    }
    // 不给协议就是 anthropic；原来的 messagesEndpoint 还在
    assert.equal(gatewayEndpoint("http://gw.example.com"), "http://gw.example.com/v1/messages");
    assert.equal(messagesEndpoint("http://gw.example.com/v1"), "http://gw.example.com/v1/messages");
    assert.equal(messagesEndpoint("http://gw.example.com/v1/messages"), "http://gw.example.com/v1/messages");
  });

  it("请求真的发到各自线路的路径上；不给协议走 anthropic", async () => {
    const gateway = new FakeGateway();
    const base = await gateway.start();
    try {
      for (const protocol of [undefined, "anthropic", "openai-chat", "openai-responses"] as const) {
        await createMessagesClient({ baseUrl: `${base}/v1`, apiKey: KEY, model: "opus", ...(protocol === undefined ? {} : { protocol }) }).complete({ messages: [{ role: "user", content: "ping" }] });
        assert.equal(gateway.calls.at(-1)?.url, LINES.find((line) => line.protocol === (protocol ?? "anthropic"))?.path);
      }
    } finally {
      await gateway.close();
    }
  });
});

for (const line of LINES) {
  describe(`线路 ${line.protocol}`, () => {
    let gateway: FakeGateway;
    let base: string;
    before(async () => {
      gateway = new FakeGateway();
      base = await gateway.start();
    });
    after(async () => {
      await gateway.close();
    });
    const client = (extra: Partial<MessagesClientOptions> = {}): ReturnType<typeof createMessagesClient> =>
      createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", protocol: line.protocol, timeoutMs: 3_000, ...extra });

    it("请求：路径、鉴权头、系统消息与对话的映射", async () => {
      await client().complete(ASK);
      line.check(gateway.calls[0]!);
    });

    it("token 上限与温度跟随调用；不给系统提示词时请求里就没有它", async () => {
      await client({ maxTokens: 100 }).complete({ messages: TURNS, maxTokens: 256, temperature: 0 });
      const body = gateway.calls.at(-1)!.body;
      assert.equal(body.max_tokens ?? body.max_output_tokens, 256);
      assert.equal(body.temperature, 0);
      assert.doesNotMatch(JSON.stringify(body), /你是助手/);
    });

    it("流式应答：正文、停止原因、用量、网关回报的模型名；onText 逐段收到正文", async () => {
      gateway.script = (call) => streamReply(call.url, { model: "served-name", text: "甲乙丙", tokensIn: 21, tokensOut: 5 });
      const deltas: string[] = [];
      const result = await client().complete({ ...ASK, onText: (delta) => deltas.push(delta) });
      assert.equal(result.text, "甲乙丙");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.tokensIn, 21);
      assert.equal(result.tokensOut, 5);
      assert.equal(result.model, "served-name");
      assert.deepEqual(deltas, ["甲乙丙"]);
      assert.ok(result.elapsedMs >= 0);
    });

    it(`输出在上限处被截断（${line.cut}）：stopReason 说成 max_tokens；正文为空时提示多半是思考把预算用完了`, async () => {
      gateway.script = (call) => streamReply(call.url, { text: "只写了一半", stop: line.cut });
      assert.equal((await client().complete(ASK)).stopReason, "max_tokens");
      gateway.script = (call) => streamReply(call.url, { text: "", stop: line.cut });
      const error = await fail(client().complete(ASK));
      assert.equal(error.kind, "empty");
      assert.match(error.message, /模型没有返回正文；输出在上限处被截断/);
    });

    it("非流式应答（content-type 是 JSON）：同样的映射", async () => {
      gateway.script = (call) => jsonReply(call.url, { model: "served-name", text: "一次给全", tokensIn: 30, tokensOut: 9 });
      const result = await client().complete(ASK);
      assert.equal(result.text, "一次给全");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.model, "served-name");
      assert.equal(result.tokensIn, 30);
      assert.equal(result.tokensOut, 9);
    });

    it("SSE 的换行是 CRLF、最后一行没有换行、data 后面没有空格、夹着注释与 event 行：照样读全", async () => {
      const text = [": 心跳", "event: ping", "data: 不是 JSON 的内容", "", ...streamEvents(`/${line.path}`, { text: "换行很随便" }).map(dataLine)]
        .join("\r\n")
        .trimEnd();
      gateway.script = () => rawSse(text);
      const result = await client().complete(ASK);
      assert.equal(result.text, "换行很随便");
      // 用量在最后一条里：最后一行没有换行也没漏掉
      assert.equal(result.tokensIn, 12);
      assert.equal(result.tokensOut, 7);
      assert.equal(result.stopReason, "end_turn");
    });

    it("HTTP 429、500、502、529：提供方不可用（unavailable），带状态码，说明里是网关的原话", async () => {
      for (const status of [429, 500, 502, 529]) {
        gateway.script = () => failure(status, `上游不可用 ${status}`);
        const error = await fail(client().complete(ASK));
        assert.equal(error.kind, "unavailable", `HTTP ${status}`);
        assert.equal(error.status, status);
        assert.match(error.message, new RegExp(`^模型网关返回 ${status}：.*上游不可用 ${status}`));
      }
    });

    it("HTTP 400、401、403、404、422：鉴权与请求错误（http），带状态码", async () => {
      for (const status of [400, 401, 403, 404, 422]) {
        gateway.script = () => failure(status, `不行 ${status}`, status === 401 ? "invalid_api_key" : "invalid_request_error");
        const error = await fail(client().complete(ASK));
        assert.equal(error.kind, "http", `HTTP ${status}`);
        assert.equal(error.status, status);
        assert.match(error.message, new RegExp(`^模型网关返回 ${status}：`));
      }
    });

    it("HTTP 408：按超时算，也是提供方不可用", async () => {
      gateway.script = () => failure(408, "Request timed out");
      const error = await fail(client().complete(ASK));
      assert.equal(error.kind, "unavailable");
      assert.equal(error.status, 408);
    });

    it("超时：timeout", async () => {
      gateway.script = () => hang;
      const error = await fail(client({ timeoutMs: 150 }).complete(ASK));
      assert.equal(error.kind, "timeout");
      assert.equal(error.status, undefined);
      assert.match(error.message, /^连接模型网关失败：超过总时限 150 毫秒（已等待 \d+ 秒）$/);
    });

    it("连不上：network；网关没回就断也是 network", async () => {
      const dead = await closedPort();
      const refused = await fail(createMessagesClient({ baseUrl: dead, apiKey: KEY, model: "opus", protocol: line.protocol, timeoutMs: 3_000 }).complete(ASK));
      assert.equal(refused.kind, "network");
      assert.match(refused.message, /^连接模型网关失败（/);
      gateway.script = () => drop;
      const cut = await fail(client().complete(ASK));
      assert.equal(cut.kind, "network");
    });

    it("畸形应答：200 但不是 SSE、不是 JSON → protocol，说明里带上原文；流里夹着不是 JSON 的行 → 跳过照常", async () => {
      gateway.script = () => raw("<html><body>502 Bad Gateway\n  from nginx</body></html>");
      const html = await fail(client().complete(ASK));
      assert.equal(html.kind, "protocol");
      assert.match(html.message, /^模型网关的应答不是 SSE：<html><body>502 Bad Gateway from nginx<\/body><\/html>$/);
      gateway.script = () => raw("{not json", "application/json");
      const broken = await fail(client().complete(ASK));
      assert.equal(broken.kind, "protocol");
      assert.match(broken.message, /应答不是 JSON/);
      gateway.script = (call) => sse(["这不是 JSON 的内容", "", ...streamEvents(call.url, { text: "夹了杂质也读到了" })]);
      assert.equal((await client().complete(ASK)).text, "夹了杂质也读到了");
    });

    it("有流没有正文：empty，并说明应答有没有收尾", async () => {
      gateway.script = () => sse([{ type: "ping" }, { foo: "bar" }]);
      const error = await fail(client().complete(ASK));
      assert.equal(error.kind, "empty");
      assert.match(error.message, /^模型没有返回正文；应答没有收尾/);
    });

    it("流里报错：提供方不可用 → unavailable；鉴权与请求错 → protocol；都没有状态码", async () => {
      gateway.script = () => sse([line.busy()]);
      const busy = await fail(client().complete(ASK));
      assert.equal(busy.kind, "unavailable");
      assert.equal(busy.status, undefined);
      assert.match(busy.message, /^模型网关在流里报错：/);
      gateway.script = () => sse([line.refused()]);
      const refused = await fail(client().complete(ASK));
      assert.equal(refused.kind, "protocol");
      assert.match(refused.message, /^模型网关在流里报错：/);
    });

    it("错误文本里不出现密钥：HTTP 错误体、流里报错、200 包着的错误体里回显了密钥也不行", async () => {
      gateway.script = () => json(500, { error: { message: `upstream rejected ${KEY}`, type: "server_error" } });
      const http = await fail(client().complete(ASK));
      gateway.script = () => sse([line.busy(`overloaded, key ${KEY}`)]);
      const streamed = await fail(client().complete(ASK));
      gateway.script = () => json(200, { error: { message: `overloaded, key ${KEY}`, type: "overloaded_error" } });
      const wrapped = await fail(client().complete(ASK));
      assert.equal(wrapped.kind, "unavailable");
      for (const error of [http, streamed, wrapped]) {
        assert.ok(!error.message.includes(KEY), `错误文本里有密钥：${error.message}`);
        assert.match(error.message, /\*\*\*/);
      }
    });
  });
}

describe("线路 anthropic 的细节", () => {
  let gateway: FakeGateway;
  let base: string;
  before(async () => {
    gateway = new FakeGateway();
    base = await gateway.start();
  });
  after(async () => {
    await gateway.close();
  });
  const client = (extra: Partial<MessagesClientOptions> = {}): ReturnType<typeof createMessagesClient> =>
    createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", protocol: "anthropic", timeoutMs: 3_000, ...extra });

  it("思考：打开时不发 thinking 字段；协议版本头跟随 version；思考的分片不算正文", async () => {
    await client({ thinking: true, version: "2024-01-01" }).complete(ASK);
    const call = gateway.calls[0]!;
    assert.equal(call.body.thinking, undefined);
    assert.equal(call.headers["anthropic-version"], "2024-01-01");
    gateway.script = () =>
      sse([
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "让我想想" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "答案" } },
        { type: "message_stop" },
      ]);
    const result = await client().complete(ASK);
    assert.equal(result.text, "答案", "正文不含推理");
    assert.equal(result.thinking, "让我想想", "推理单独收进结果（D166）");
  });
});

describe("线路 openai-chat 的细节", () => {
  let gateway: FakeGateway;
  let base: string;
  before(async () => {
    gateway = new FakeGateway();
    base = await gateway.start();
  });
  after(async () => {
    await gateway.close();
  });
  const client = (extra: Partial<MessagesClientOptions> = {}): ReturnType<typeof createMessagesClient> =>
    createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", protocol: "openai-chat", timeoutMs: 3_000, ...extra });
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): unknown => ({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "served-name", choices: [{ index: 0, delta, finish_reason: finish }] });

  it("分片分多次到：拼起来；role 分片与空的 content 不算正文；没有用量分片时用量是 0 但不算失败", async () => {
    gateway.script = () => sse([chunk({ role: "assistant", content: "" }), chunk({ content: "客户" }), chunk({ content: "销售" }), chunk({ content: "排行" }), chunk({}, "stop"), "[DONE]"]);
    const deltas: string[] = [];
    const result = await client().complete({ ...ASK, onText: (delta) => deltas.push(delta) });
    assert.equal(result.text, "客户销售排行");
    assert.deepEqual(deltas, ["客户", "销售", "排行"]);
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.tokensIn, 0);
    assert.equal(result.tokensOut, 0);
  });

  it("stop 之外的结束原因（content_filter）原样带回", async () => {
    gateway.script = () => sse([chunk({ content: "不行" }), chunk({}, "content_filter"), "[DONE]"]);
    assert.equal((await client().complete(ASK)).stopReason, "content_filter");
  });

  it("assistant 的 content 是分片数组（带 text 的那种）：也认", async () => {
    gateway.script = () => sse([chunk({ content: [{ type: "text", text: "分片" }, { type: "text", text: "正文" }] }), chunk({}, "stop"), "[DONE]"]);
    assert.equal((await client().complete(ASK)).text, "分片正文");
    gateway.script = () =>
      json(200, {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model: "served-name",
        choices: [{ index: 0, message: { role: "assistant", content: [{ type: "text", text: "一次" }, { type: "text", text: "给全" }] }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      });
    assert.equal((await client().complete(ASK)).text, "一次给全");
  });
});

describe("线路 openai-responses 的细节", () => {
  let gateway: FakeGateway;
  let base: string;
  before(async () => {
    gateway = new FakeGateway();
    base = await gateway.start();
  });
  after(async () => {
    await gateway.close();
  });
  const client = (extra: Partial<MessagesClientOptions> = {}): ReturnType<typeof createMessagesClient> =>
    createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", protocol: "openai-responses", timeoutMs: 3_000, ...extra });
  const ending = (status: "completed" | "incomplete", reason?: string): unknown => ({
    event: `response.${status}`,
    data: {
      type: `response.${status}`,
      sequence_number: 9,
      response: {
        id: "resp_1",
        object: "response",
        model: "served-name",
        status,
        ...(reason === undefined ? {} : { incomplete_details: { reason } }),
        output: [],
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      },
    },
  });
  const delta = (text: string): unknown => ({ event: "response.output_text.delta", data: { type: "response.output_text.delta", sequence_number: 2, item_id: "msg_1", output_index: 0, content_index: 0, delta: text } });

  it("正文分片分多次到：拼起来；output_text.done 里带的整段不重复算；其余事件不看", async () => {
    gateway.script = () =>
      sse([
        { event: "response.created", data: { type: "response.created", sequence_number: 0, response: { id: "resp_1", status: "in_progress" } } },
        { event: "response.output_item.added", data: { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { type: "message" } } },
        { event: "response.content_part.added", data: { type: "response.content_part.added", sequence_number: 2, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } } },
        delta("各大区"),
        delta("销售汇总"),
        { event: "response.output_text.done", data: { type: "response.output_text.done", sequence_number: 5, output_index: 0, content_index: 0, text: "各大区销售汇总" } },
        ending("completed"),
      ]);
    const result = await client().complete(ASK);
    assert.equal(result.text, "各大区销售汇总");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.model, "served-name");
    assert.equal(result.tokensIn, 12);
    assert.equal(result.tokensOut, 7);
  });

  it("incomplete 的原因是 content_filter：原样带回", async () => {
    gateway.script = () => sse([delta("说了一半"), ending("incomplete", "content_filter")]);
    const result = await client().complete(ASK);
    assert.equal(result.text, "说了一半");
    assert.equal(result.stopReason, "content_filter");
  });

  it("response.failed（server_error）→ unavailable；顶层的 error 事件是鉴权错 → protocol", async () => {
    gateway.script = () =>
      sse([{ event: "response.failed", data: { type: "response.failed", sequence_number: 1, response: { id: "resp_1", status: "failed", error: { code: "server_error", message: "The server had an error" } } } }]);
    const failed = await fail(client().complete(ASK));
    assert.equal(failed.kind, "unavailable");
    assert.match(failed.message, /server_error：The server had an error/);
    gateway.script = () => sse([{ event: "error", data: { type: "error", code: "invalid_api_key", message: "Incorrect API key provided", param: null, sequence_number: 1 } }]);
    const refused = await fail(client().complete(ASK));
    assert.equal(refused.kind, "protocol");
    assert.match(refused.message, /invalid_api_key：Incorrect API key provided/);
  });

  it("非流式的 failed response → 报错；缺 output 的应答不算失败，只是没有正文", async () => {
    gateway.script = () =>
      json(200, { id: "resp_1", object: "response", model: "served-name", status: "failed", error: { code: "server_error", message: "The server had an error" }, output: [] });
    const failed = await fail(client().complete(ASK));
    assert.equal(failed.kind, "unavailable");
    gateway.script = () => json(200, { id: "resp_1", object: "response", model: "served-name", status: "completed", output: [] });
    const empty = await fail(client().complete(ASK));
    assert.equal(empty.kind, "empty");
  });
});
