// 模型网关测试的帮手：一个假的模型网关（127.0.0.1 随机端口，按路径模拟三种线路）与几种应答的写法。
// 只在本机跑，不碰外网，用的都是编造的密钥。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingHttpHeaders, Server, ServerResponse } from "node:http";
import { ModelGatewayError } from "../src/platform/model-gateway/client.ts";

/** 测试用的假密钥：断言它不出现在任何错误文本里。 */
export const KEY = "sk-fake-key-for-tests-only";

/** 网关收到的一次请求。 */
export interface GatewayCall {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  /** 解析好的请求体。 */
  body: Record<string, unknown>;
  /** 请求体里的模型名。 */
  model: string;
}

/** 怎么回一个请求。 */
export type Answer = (res: ServerResponse) => void;

/** 一段应答的内容；stop 用各线路自己的叫法（anthropic 的 end_turn、chat 的 stop、responses 的 completed 或 incomplete 的原因）。 */
export interface Reply {
  model?: string;
  text?: string;
  stop?: string;
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * 回一段 SSE。字符串原样当 data（可以是 [DONE] 或不是 JSON 的内容）；
 * 带 event 与 data 的对象写成两行；其余对象按 JSON 当 data。
 */
export const sse = (items: readonly unknown[]): Answer => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const item of items) {
    if (typeof item === "string") res.write(`data: ${item}\n\n`);
    else if (typeof item === "object" && item !== null && typeof (item as { event?: unknown }).event === "string" && "data" in item) {
      const { event, data } = item as { event: string; data: unknown };
      res.write(`event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
    } else res.write(`data: ${JSON.stringify(item)}\n\n`);
  }
  res.end();
};

/** 把一段文字原样当 SSE 回出去：换行符、缺不缺结尾换行都由调用方定。 */
export const rawSse = (text: string): Answer => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(text);
};

export const json = (status: number, value: unknown): Answer => (res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

/** 不是 JSON 的正文，比如网关前面挂的负载均衡吐出来的 HTML 错误页。 */
export const raw = (text: string, contentType = "text/html"): Answer => (res) => {
  res.writeHead(200, { "content-type": contentType });
  res.end(text);
};

/** 不回话，等客户端自己超时。 */
export const hang: Answer = () => undefined;

/** 连上就断，像网关中途崩了。 */
export const drop: Answer = (res) => {
  res.destroy();
};

/** 网关的失败应答：OpenAI 写法的错误体。 */
export const failure = (status: number, message: string, type = "server_error"): Answer =>
  json(status, { error: { message, type, param: null, code: null } });

/** 等一个本该失败的操作，拿到它的 ModelGatewayError；成功了就算测试失败。 */
export async function fail(work: Promise<unknown>): Promise<ModelGatewayError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof ModelGatewayError, `不是 ModelGatewayError：${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "本该失败，却成功了" });
}

type WireName = "anthropic" | "chat" | "responses";
const wireOf = (url: string): WireName => (url.includes("/chat/completions") ? "chat" : url.includes("/responses") ? "responses" : "anthropic");

const USAGE = { tokensIn: 12, tokensOut: 7 };

/** 成功的流式应答的事件列表，按请求走的线路给；可以往前面塞别的东西再交给 sse()。 */
export const streamEvents = (url: string, reply: Reply = {}): unknown[] => {
  const model = reply.model ?? "fake-model";
  const text = reply.text ?? "好的";
  const tokensIn = reply.tokensIn ?? USAGE.tokensIn;
  const tokensOut = reply.tokensOut ?? USAGE.tokensOut;
  const stop = reply.stop;
  switch (wireOf(url)) {
    case "anthropic":
      return [
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: tokensIn, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: stop ?? "end_turn", stop_sequence: null }, usage: { output_tokens: tokensOut } },
        { type: "message_stop" },
      ];
    case "chat":
      return [
        { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
        { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: stop ?? "stop" }] },
        { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut } },
        "[DONE]",
      ];
    case "responses": {
      const incomplete = stop !== undefined && stop !== "completed";
      const response = {
        id: "resp_1",
        object: "response",
        model,
        status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: stop } } : {}),
        output: [{ id: "msg_1", type: "message", role: "assistant", status: incomplete ? "incomplete" : "completed", content: [{ type: "output_text", text, annotations: [] }] }],
        usage: { input_tokens: tokensIn, output_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
      };
      return [
        { event: "response.created", data: { type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } } },
        { event: "response.output_item.added", data: { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } } },
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", sequence_number: 2, item_id: "msg_1", output_index: 0, content_index: 0, delta: text } },
        { event: incomplete ? "response.incomplete" : "response.completed", data: { type: incomplete ? "response.incomplete" : "response.completed", sequence_number: 3, response } },
      ];
    }
  }
};

/** 成功的流式应答。 */
export const streamReply = (url: string, reply: Reply = {}): Answer => sse(streamEvents(url, reply));

/** 成功的一次性 JSON 应答，按请求走的线路给。 */
export const jsonReply = (url: string, reply: Reply = {}): Answer => {
  const model = reply.model ?? "fake-model";
  const text = reply.text ?? "好的";
  const tokensIn = reply.tokensIn ?? USAGE.tokensIn;
  const tokensOut = reply.tokensOut ?? USAGE.tokensOut;
  const stop = reply.stop;
  switch (wireOf(url)) {
    case "anthropic":
      return json(200, {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text, citations: [] }],
        stop_reason: stop ?? "end_turn",
        usage: { input_tokens: tokensIn, output_tokens: tokensOut },
      });
    case "chat":
      return json(200, {
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1,
        model,
        choices: [{ index: 0, message: { role: "assistant", content: text, refusal: null }, logprobs: null, finish_reason: stop ?? "stop" }],
        usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
      });
    case "responses": {
      const incomplete = stop !== undefined && stop !== "completed";
      return json(200, {
        id: "resp_1",
        object: "response",
        model,
        status: incomplete ? "incomplete" : "completed",
        ...(incomplete ? { incomplete_details: { reason: stop } } : {}),
        output: [{ id: "msg_1", type: "message", role: "assistant", status: incomplete ? "incomplete" : "completed", content: [{ type: "output_text", text, annotations: [] }] }],
        usage: { input_tokens: tokensIn, output_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
      });
    }
  }
};

/**
 * 假网关：每次请求交给 script 决定怎么回，并记下来供断言。
 * 用完要 close：它会连同没回完的连接一起断掉，不让挂着的请求拖住测试进程。
 */
export class FakeGateway {
  readonly calls: GatewayCall[] = [];
  /** 怎么回；换成自己的剧本。默认按路径答一段成功的内容。 */
  script: (call: GatewayCall) => Answer = (call) => streamReply(call.url, { model: call.model });
  private readonly server: Server;
  private origin = "";

  constructor() {
    this.server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        raw += chunk;
      });
      req.on("end", () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          body = {};
        }
        const call: GatewayCall = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
          model: typeof body.model === "string" ? body.model : "",
        };
        this.calls.push(call);
        this.script(call)(res);
      });
    });
  }

  /** 起在随机端口上，回给客户端用的地址。 */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("假网关没拿到端口");
    this.origin = `http://127.0.0.1:${address.port}`;
    return this.origin;
  }

  /** 每次请求用的模型名，按先后。 */
  get models(): string[] {
    return this.calls.map((call) => call.model);
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

/** 一个已经关掉的端口：拿它当连不上的网关地址。 */
export async function closedPort(): Promise<string> {
  const gateway = new FakeGateway();
  const origin = await gateway.start();
  await gateway.close();
  return origin;
}
