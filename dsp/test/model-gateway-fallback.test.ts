// 主备切换：什么时候切、切的顺序、最多一次、不切的情形；错误归类规则单独列了一组；最后接上模型版智能体走一遍。
// 网关是 127.0.0.1 上的假货，密钥是编造的。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { createModelAgent } from "../src/adapters/console/agent/model/agent.ts";
import { QUERY_CUSTOMER_RANK } from "../src/adapters/console/agent/model/examples.ts";
import { createMessagesClient, ModelGatewayError } from "../src/platform/model-gateway/client.ts";
import type { FallbackInfo, MessagesClientOptions, ModelProtocol } from "../src/platform/model-gateway/client.ts";
import { FALLBACK_KINDS, httpFailureKind, isFallbackable, streamFailureKind } from "../src/platform/model-gateway/errors.ts";
import type { ModelErrorKind } from "../src/platform/model-gateway/types.ts";
import { closedPort, drop, failure, FakeGateway, fail, hang, json, KEY, raw, sse, streamReply } from "./model-gateway-helpers.ts";
import type { Answer } from "./model-gateway-helpers.ts";

const ASK = { system: "你是助手", messages: [{ role: "user" as const, content: "写个排行" }] };
const PATHS: Record<ModelProtocol, string> = { anthropic: "/v1/messages", "openai-chat": "/v1/chat/completions", "openai-responses": "/v1/responses" };

describe("主备切换", () => {
  let gateway: FakeGateway;
  let base: string;
  before(async () => {
    gateway = new FakeGateway();
    base = await gateway.start();
  });
  after(async () => {
    await gateway.close();
  });

  /** 主模型 opus、备用 sonnet 的客户端；主模型怎么失败由第一个参数给，备用模型一律答成功的内容。 */
  const clientWith = (primaryFails: () => Answer, extra: Partial<MessagesClientOptions> = {}): { client: ReturnType<typeof createMessagesClient>; notes: FallbackInfo[] } => {
    const notes: FallbackInfo[] = [];
    const client = createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", fallbackModel: "sonnet", timeoutMs: 3_000, onFallback: (info) => notes.push(info), ...extra });
    gateway.script = (call) => (call.model === "opus" ? primaryFails() : streamReply(call.url, { model: call.model, text: "备用来的" }));
    return { client, notes };
  };

  it("主模型 429：切到备用模型，先 opus 后 sonnet 各一次，结果是备用模型的；onFallback 带原因", async () => {
    const { client, notes } = clientWith(() => failure(429, "rate limited"));
    const result = await client.complete(ASK);
    assert.equal(result.text, "备用来的");
    assert.equal(result.model, "sonnet");
    assert.deepEqual(gateway.models, ["opus", "sonnet"]);
    assert.deepEqual(notes, [{ kind: "unavailable", status: 429, model: "sonnet" }]);
  });

  it("500、502、503、529、408 也切", async () => {
    for (const status of [500, 502, 503, 529, 408]) {
      const { client, notes } = clientWith(() => failure(status, `上游不可用 ${status}`));
      assert.equal((await client.complete(ASK)).text, "备用来的", `HTTP ${status}`);
      assert.deepEqual(gateway.models.slice(-2), ["opus", "sonnet"], `HTTP ${status}`);
      assert.deepEqual(notes.map((note) => note.status), [status]);
    }
  });

  it("连不上（网关中途断开）、超时、流里报过载：都切", async () => {
    const cut = clientWith(() => drop);
    assert.equal((await cut.client.complete(ASK)).text, "备用来的");
    assert.equal(cut.notes[0]?.kind, "network");
    const slow = clientWith(() => hang, { timeoutMs: 150 });
    const result = await slow.client.complete(ASK);
    // 备用模型自己再计一次时限：主模型超时之后它照样等得到
    assert.equal(result.text, "备用来的");
    assert.equal(slow.notes[0]?.kind, "timeout");
    assert.ok(result.elapsedMs >= 150, `耗时 ${result.elapsedMs}ms，应该把主模型等超时那一段算进去`);
    const overloaded = clientWith(() => sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]));
    assert.equal((await overloaded.client.complete(ASK)).text, "备用来的");
    assert.deepEqual(overloaded.notes, [{ kind: "unavailable", status: undefined, model: "sonnet" }]);
  });

  it("最多切一次：备用模型也失败，就把它的错抛出，不再有第三次请求", async () => {
    gateway.script = (call) => failure(call.model === "opus" ? 429 : 500, `${call.model} 不行`);
    const notes: FallbackInfo[] = [];
    const client = createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", fallbackModel: "sonnet", onFallback: (info) => notes.push(info) });
    const error = await fail(client.complete(ASK));
    assert.deepEqual(gateway.models.slice(-2), ["opus", "sonnet"]);
    assert.equal(error.status, 500);
    assert.match(error.message, /sonnet 不行/);
    assert.equal(notes.length, 1);
    // 备用模型报的是鉴权错：同样只切一次，抛它的错
    gateway.script = (call) => failure(call.model === "opus" ? 503 : 401, `${call.model} 不行`);
    const second = await fail(client.complete(ASK));
    assert.deepEqual(gateway.models.slice(-2), ["opus", "sonnet"]);
    assert.equal(second.status, 401);
    assert.equal(notes.length, 2);
  });

  it("主备都连不上：也只各试一次", async () => {
    const dead = await closedPort();
    const notes: FallbackInfo[] = [];
    const client = createMessagesClient({ baseUrl: dead, apiKey: KEY, model: "opus", fallbackModel: "sonnet", onFallback: (info) => notes.push(info) });
    const error = await fail(client.complete(ASK));
    assert.equal(error.kind, "network");
    assert.deepEqual(notes, [{ kind: "network", status: undefined, model: "sonnet" }]);
  });

  /** 一次调用里网关收到的模型名，按先后。调用日志整个 describe 共用，所以只看这一次的。 */
  const sentDuring = async (work: () => Promise<unknown>): Promise<string[]> => {
    const from = gateway.calls.length;
    await work();
    return gateway.models.slice(from);
  };

  it("没配备用模型（或备用模型名是空的）：失败就是失败，只发一次", async () => {
    for (const fallbackModel of [undefined, ""]) {
      gateway.script = () => failure(429, "rate limited");
      let error: ModelGatewayError | undefined;
      const sent = await sentDuring(async () => {
        error = await fail(createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", ...(fallbackModel === undefined ? {} : { fallbackModel }) }).complete(ASK));
      });
      assert.equal(error?.kind, "unavailable");
      assert.deepEqual(sent, ["opus"]);
    }
  });

  it("鉴权与请求错误不切：400、401、403、404、422 各只发一次", async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const { client, notes } = clientWith(() => failure(status, `不行 ${status}`));
      let error: ModelGatewayError | undefined;
      const sent = await sentDuring(async () => {
        error = await fail(client.complete(ASK));
      });
      assert.equal(error?.kind, "http", `HTTP ${status}`);
      assert.deepEqual(sent, ["opus"], `HTTP ${status}`);
      assert.deepEqual(notes, []);
    }
  });

  it("应答格式不对、正文为空、流里报鉴权或请求错：不切", async () => {
    const answers: Array<[string, () => Answer]> = [
      ["不是 SSE", () => raw("<html>oops</html>")],
      ["没有正文", () => sse([{ foo: 1 }])],
      ["200 包着错误体", () => json(200, { error: { message: "Incorrect API key provided", type: "invalid_request_error" } })],
      ["流里报请求错", () => sse([{ type: "error", error: { type: "invalid_request_error", message: "max_tokens 太大" } }])],
    ];
    for (const [label, answer] of answers) {
      const { client, notes } = clientWith(answer);
      let error: ModelGatewayError | undefined;
      const sent = await sentDuring(async () => {
        error = await fail(client.complete(ASK));
      });
      assert.ok(error?.kind === "protocol" || error?.kind === "empty", `${label}：${error?.kind}`);
      assert.deepEqual(sent, ["opus"], label);
      assert.deepEqual(notes, [], label);
    }
  });

  it("调用方自己取消的不切", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const { client, notes } = clientWith(() => hang);
    let error: ModelGatewayError | undefined;
    const sent = await sentDuring(async () => {
      error = await fail(client.complete({ ...ASK, signal: controller.signal }));
    });
    assert.equal(error?.kind, "timeout");
    assert.deepEqual(sent, ["opus"]);
    assert.deepEqual(notes, []);
  });

  it("已经向调用方吐过正文再出错：不切，否则调用方会收到重复的半截文本；没人听流时才切", async () => {
    const half = (): Answer => sse([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "上半" } }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]);
    const seen: string[] = [];
    const streamed = clientWith(half);
    let error: ModelGatewayError | undefined;
    const sent = await sentDuring(async () => {
      error = await fail(streamed.client.complete({ ...ASK, onText: (delta) => seen.push(delta) }));
    });
    assert.equal(error?.kind, "unavailable");
    assert.equal(error?.emitted, true);
    assert.deepEqual(seen, ["上半"]);
    assert.deepEqual(sent, ["opus"]);
    assert.deepEqual(streamed.notes, []);
    const quiet = clientWith(half);
    assert.equal((await quiet.client.complete(ASK)).text, "备用来的");
    assert.deepEqual(gateway.models.slice(-2), ["opus", "sonnet"]);
    assert.equal(quiet.notes.length, 1);
  });

  it("三种线路上都切：备用模型走同一条线路、带同一种鉴权头", async () => {
    for (const protocol of ["anthropic", "openai-chat", "openai-responses"] as const) {
      gateway.script = (call) => (call.model === "opus" ? failure(500, "上游不可用") : streamReply(call.url, { model: call.model, text: "备用来的" }));
      const result = await createMessagesClient({ baseUrl: `${base}/v1`, apiKey: KEY, model: "opus", fallbackModel: "sonnet", protocol, timeoutMs: 3_000 }).complete(ASK);
      assert.equal(result.text, "备用来的", protocol);
      assert.deepEqual(gateway.calls.slice(-2).map((call) => [call.model, call.url]), [["opus", PATHS[protocol]], ["sonnet", PATHS[protocol]]]);
      assert.equal(gateway.calls.at(-1)?.headers.authorization, protocol === "anthropic" ? undefined : `Bearer ${KEY}`);
      assert.equal(gateway.calls.at(-1)?.headers["x-api-key"], protocol === "anthropic" ? KEY : undefined);
    }
  });

  it("onFallback 收到的与最后抛出的错里都没有密钥", async () => {
    const { client, notes } = clientWith(() => failure(503, `upstream rejected ${KEY}`));
    await client.complete(ASK);
    assert.equal(JSON.stringify(notes).includes(KEY), false);
    gateway.script = (call) => failure(503, `rejected ${KEY} for ${call.model}`);
    const last: FallbackInfo[] = [];
    const error = await fail(createMessagesClient({ baseUrl: base, apiKey: KEY, model: "opus", fallbackModel: "sonnet", onFallback: (info) => last.push(info) }).complete(ASK));
    assert.equal(error.message.includes(KEY), false);
    assert.match(error.message, /\*\*\*/);
    assert.equal(JSON.stringify(last).includes(KEY), false);
  });
});

describe("归类规则", () => {
  it("HTTP：408、429、5xx 是 unavailable；鉴权与请求错误的 4xx 是 http", () => {
    for (const status of [408, 429, 500, 501, 502, 503, 504, 529]) assert.equal(httpFailureKind(status), "unavailable", String(status));
    for (const status of [400, 401, 402, 403, 404, 405, 409, 410, 413, 422]) assert.equal(httpFailureKind(status), "http", String(status));
  });

  it("流里报错按消息：限流、过载、上游故障、超时算 unavailable；鉴权与请求错算 protocol；两类词都有时以后者为准", () => {
    const busy = [
      "overloaded_error：Overloaded",
      "rate_limit_exceeded：Rate limit reached for gpt-4o",
      "server_error：The server had an error while processing your request",
      "upstream connect error or disconnect",
      "502 Bad Gateway",
      "The engine is currently overloaded",
      "Service Unavailable",
      "Request timed out",
      "系统繁忙，请稍后重试",
      "触发限流",
    ];
    for (const text of busy) assert.equal(streamFailureKind(text), "unavailable", text);
    const refused = [
      "invalid_request_error：max_tokens 太大",
      "invalid_api_key：Incorrect API key provided",
      "authentication_error：invalid x-api-key",
      "permission_error：你的密钥没有权限访问这个模型",
      "not_found_error：model: xxx",
      "The prompt is invalid",
      "context_length_exceeded",
      "密钥无效",
      "Unauthorized",
      "参数错误：请检查入参",
      "overloaded，但请求本身不合法：invalid request",
    ];
    for (const text of refused) assert.equal(streamFailureKind(text), "protocol", text);
    // 对不上任何一类：当应答格式不对，不切
    assert.equal(streamFailureKind("something else happened"), "protocol");
  });

  it("只有 network、timeout、unavailable 切备用模型", () => {
    const kinds: ModelErrorKind[] = ["network", "timeout", "unavailable", "http", "protocol", "empty"];
    assert.deepEqual([...FALLBACK_KINDS].sort(), ["network", "timeout", "unavailable"]);
    assert.deepEqual(kinds.filter((kind) => isFallbackable(kind)), ["network", "timeout", "unavailable"]);
  });
});

describe("接上模型版智能体", () => {
  it("OpenAI 线路加备用模型：智能体的代码一行不改；主模型 500 时备用模型写出的协议照样编译通过", async () => {
    const gateway = new FakeGateway();
    const base = await gateway.start();
    try {
      const xml = QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"');
      const text = ["我来做客户销售排行。", "```xml", xml.trim(), "```", "```json", JSON.stringify({ done: ["按客户汇总销售额"], notDone: [] }), "```"].join("\n\n");
      gateway.script = (call) => (call.model === "opus" ? failure(500, "上游不可用") : streamReply(call.url, { model: call.model, text }));
      const state = await createConsoleState({ history: false, now: () => new Date("2026-12-26T08:00:00Z") });
      const notes: FallbackInfo[] = [];
      const client = createMessagesClient({ baseUrl: `${base}/v1`, apiKey: KEY, model: "opus", fallbackModel: "sonnet", protocol: "openai-chat", onFallback: (info) => notes.push(info) });
      const view = await createModelAgent({ client, model: "opus" }).converse(state, "按客户汇总近 12 个月的销售额，取前 10 名，要能给大模型当工具用", { mods: {} });
      assert.equal(view.mode, "create");
      assert.ok(view.xml?.includes('id="customer.top.sales"'));
      assert.match(view.reply, /已用默认入参试运行通过/);
      assert.deepEqual(notes.map((note) => [note.kind, note.status, note.model]), [["unavailable", 500, "sonnet"]]);
      // 两次请求都走 chat 线路：系统提示词是第一条 system 消息，后面是用户的那一句
      assert.deepEqual(gateway.calls.map((call) => [call.model, call.url]), [["opus", "/v1/chat/completions"], ["sonnet", "/v1/chat/completions"]]);
      const messages = gateway.calls[1]?.body.messages as Array<{ role: string; content: string }>;
      assert.deepEqual(messages.map((message) => message.role), ["system", "user"]);
      assert.match(messages[0]?.content ?? "", /## sql 步骤：用 <query>/);
      assert.equal(JSON.stringify(view).includes(KEY), false);
      assert.equal(JSON.stringify(notes).includes(KEY), false);
    } finally {
      await gateway.close();
    }
  });

  it("网关的失败到了页面上是一句话：备用模型也连不上时，报的是备用模型那一次的错", async () => {
    const dead = await closedPort();
    const client = createMessagesClient({ baseUrl: dead, apiKey: KEY, model: "opus", fallbackModel: "sonnet" });
    const state = await createConsoleState({ history: false, now: () => new Date("2026-12-26T08:00:00Z") });
    await assert.rejects(createModelAgent({ client, model: "opus" }).converse(state, "做一个排行", { mods: {} }), (error: unknown) => {
      assert.ok(error instanceof Object && "code" in error && "message" in error);
      const shown = error as { code: string; message: string; hint?: string; cause?: unknown };
      assert.equal(shown.code, "TOOL");
      assert.match(shown.message, /^连不上模型网关：连接模型网关失败（/);
      assert.equal(`${shown.message}${shown.hint ?? ""}`.includes(KEY), false);
      return true;
    });
  });
});
