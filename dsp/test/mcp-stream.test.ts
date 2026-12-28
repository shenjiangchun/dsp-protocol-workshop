// MCP 的 Streamable HTTP 传输：起真实的 HTTP 服务（只监听 127.0.0.1），用 fetch 逐块读 SSE 流，
// 把 initialize → tools/list → tools/call 走通，并核对 Accept 协商、协议版本头、Host 与 Origin、通知、批量与 DELETE。
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { after, before, describe, it } from "node:test";
import { createConsoleState, startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { handleMcp, KEEP_ALIVE_MS, PROTOCOL_VERSION } from "../src/adapters/console/mcp-http.ts";
import { createConsoleGateway } from "../src/adapters/console/router.ts";
import { isStream, startDemoServer } from "../src/adapters/http-server.ts";
import type { GatewayLike } from "../src/adapters/http-server.ts";
import type { GatewayRequest } from "../src/gateway/types.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import { VERSION } from "../src/core/version.ts";

const SSE = "text/event-stream";
const BOTH = "application/json, text/event-stream";
const KEEP_ALIVE = ": keep-alive\n\n";
const BOB = `dsp_session=bob-token`;

interface Rpc {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: { tools?: { name: string }[]; isError?: boolean; structuredContent?: { items: unknown[] }; _meta?: { runId?: string }; protocolVersion?: string; serverInfo?: { name: string } };
  error?: { code: number; message: string; data?: Record<string, unknown> };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到条件成立为止；超过时限返回 false。 */
async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await delay(10);
  return condition();
}

/** 记下网关最近收到的取消信号：用来确认客户端断开时服务端也知道了。 */
function tracking(gateway: GatewayLike): GatewayLike & { signal: () => AbortSignal | undefined } {
  let latest: AbortSignal | undefined;
  return {
    signal: () => latest,
    async handle(req) {
      latest = req.signal;
      return gateway.handle(req);
    },
  };
}

/** 发一个 JSON-RPC 请求。 */
function post(base: string, message: unknown, options: { cookie?: string; accept?: string; version?: string; origin?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.accept !== undefined) headers.accept = options.accept;
  if (options.cookie !== undefined) headers.cookie = `dsp_session=${options.cookie}`;
  if (options.version !== undefined) headers["mcp-protocol-version"] = options.version;
  if (options.origin !== undefined) headers.origin = options.origin;
  return fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(message) });
}

/** 发一个自带 Host 头的请求：fetch 不让改 Host，DNS 重绑定（连的是 127.0.0.1，Host 却是别的名字）只能用 http.request 模拟。 */
function withHost(port: number, host: string, body: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, method: "POST", path: "/mcp", headers: { host, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), cookie: BOB } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** 把一条响应的流按块读完，直到服务端关流。 */
async function readToEnd(response: Response): Promise<{ chunks: string[]; text: string }> {
  assert.ok(response.body !== null);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(decoder.decode(value, { stream: true }));
  }
  return { chunks, text: chunks.join("") };
}

/** 解析 SSE 文本：按空行切事件，取 event 与 data 字段；注释行（冒号开头）单列。 */
function parseSse(text: string): { events: Array<{ event: string; data: string }>; comments: string[] } {
  const events: Array<{ event: string; data: string }> = [];
  const comments: string[] = [];
  for (const block of text.split("\n\n")) {
    if (block === "") continue;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) comments.push(line);
      else if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      else if (line.startsWith("data:")) data.push(line.slice("data:".length).replace(/^ /, ""));
    }
    if (data.length > 0) events.push({ event, data: data.join("\n") });
  }
  return { events, comments };
}

/** POST 的 SSE 响应：只有一个 message 事件，内容是一个 JSON-RPC 响应，没有别的东西。 */
function rpcOf(stream: Awaited<ReturnType<typeof readToEnd>>): Rpc {
  const { events, comments } = parseSse(stream.text);
  assert.deepEqual(comments, []);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event, "message");
  return JSON.parse(events[0]?.data ?? "") as Rpc;
}

describe("MCP Streamable HTTP：POST 按 Accept 回 JSON 或 SSE", () => {
  let handle: ConsoleHandle;

  before(async () => {
    handle = await startConsole({ port: 0 });
  });
  after(async () => {
    await handle.close();
  });

  it("Accept 带 text/event-stream：响应是一条 SSE 流，一个 message 事件，发完就关；initialize → tools/list → tools/call 走通", { timeout: 20_000 }, async () => {
    const init = await post(
      handle.url,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { accept: BOTH, cookie: "bob-token" },
    );
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type") ?? "", /^text\/event-stream/);
    assert.equal(init.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(init.headers.get("content-length"), null, "流式响应不带长度");
    const hello = await readToEnd(init);
    assert.equal(
      hello.text,
      `event: message\ndata: ${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "dsp", version: VERSION },
          instructions: "数据服务运行期暴露的只读工具。每个工具对应一个已激活、有 mcp 暴露的服务；入参 schema 来自协议的 inputs。",
        },
      })}\n\n`,
    );
    assert.ok(hello.chunks.length >= 1);

    const noted = await post(handle.url, { jsonrpc: "2.0", method: "notifications/initialized" }, { cookie: "bob-token", accept: BOTH, version: PROTOCOL_VERSION });
    assert.equal(noted.status, 202);
    assert.equal(await noted.text(), "", "通知没有正文");

    const listed = await post(handle.url, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { cookie: "bob-token", accept: BOTH, version: PROTOCOL_VERSION });
    assert.equal(listed.status, 200);
    const list = rpcOf(await readToEnd(listed));
    assert.equal(list.id, 2);
    assert.deepEqual(list.result?.tools?.map((tool) => tool.name), ["customer_sales_rank", "sales_region_summary"]);

    const called = await post(
      handle.url,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 6, region: "east" } } },
      { cookie: "bob-token", accept: BOTH, version: PROTOCOL_VERSION },
    );
    assert.equal(called.status, 200);
    const call = rpcOf(await readToEnd(called));
    assert.equal(call.id, 3);
    assert.equal(call.result?.isError, false);
    assert.equal(call.result?.structuredContent?.items.length, 1);
    assert.equal(typeof call.result?._meta?.runId, "string");
  });

  it("只接受 JSON 或通配 */*：仍回 application/json 的 JSON-RPC 响应（原行为）", { timeout: 20_000 }, async () => {
    for (const accept of ["application/json", "*/*"]) {
      const res = await post(handle.url, { jsonrpc: "2.0", id: 9, method: "ping" }, { cookie: "bob-token", accept });
      assert.equal(res.status, 200, accept);
      assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8", accept);
      assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 9, result: {} }, accept);
    }
  });

  it("SSE 模式：未知方法 -32601 装在 SSE 事件里（HTTP 200）；未登录 401 与批量 400 是 JSON-RPC 错误对象；通知 202 没有正文", { timeout: 20_000 }, async () => {
    const unknown = await post(handle.url, { jsonrpc: "2.0", id: 4, method: "resources/list" }, { cookie: "bob-token", accept: BOTH });
    assert.equal(unknown.status, 200);
    assert.deepEqual([rpcOf(await readToEnd(unknown)).error?.code], [-32601]);

    const anonymous = await post(handle.url, { jsonrpc: "2.0", id: 5, method: "tools/list" }, { accept: BOTH });
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get("content-type") ?? "", /application\/json/);
    const denied = (await anonymous.json()) as Rpc;
    assert.deepEqual([denied.jsonrpc, denied.id, denied.error?.code, denied.error?.data?.code], ["2.0", 5, -32000, "AUTH"]);

    const batch = await post(handle.url, [{ jsonrpc: "2.0", id: 6, method: "ping" }], { cookie: "bob-token", accept: BOTH });
    assert.equal(batch.status, 400);
    assert.match(batch.headers.get("content-type") ?? "", /application\/json/);
    const rejected = (await batch.json()) as Rpc;
    assert.deepEqual([rejected.jsonrpc, rejected.id, rejected.error?.code], ["2.0", null, -32600]);
    assert.match(rejected.error?.message ?? "", /批量/);

    const noted = await post(handle.url, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { cookie: "bob-token", accept: BOTH });
    assert.equal(noted.status, 202);
    assert.equal(await noted.text(), "");
  });

  it("MCP-Protocol-Version：支持的版本放行，不带按默认处理；不支持的或不是版本写法的回 400（JSON-RPC 错误，不进 SSE）", { timeout: 20_000 }, async () => {
    for (const version of [PROTOCOL_VERSION, undefined]) {
      const res = await post(handle.url, { jsonrpc: "2.0", id: 7, method: "ping" }, { cookie: "bob-token", accept: BOTH, version });
      assert.equal(res.status, 200, String(version));
      assert.equal(rpcOf(await readToEnd(res)).id, 7);
    }
    for (const version of ["2025-03-26", "2024-11-05", "latest"]) {
      const res = await post(handle.url, { jsonrpc: "2.0", id: 8, method: "ping" }, { cookie: "bob-token", accept: BOTH, version });
      assert.equal(res.status, 400, version);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      const body = (await res.json()) as Rpc;
      assert.deepEqual([body.jsonrpc, body.id, body.error?.code], ["2.0", null, -32600], version);
      assert.match(body.error?.message ?? "", /MCP-Protocol-Version/, version);
      assert.deepEqual(body.error?.data, { supported: [PROTOCOL_VERSION] }, version);
    }
  });

  it("DELETE /mcp：没有会话可关，405 并带 Allow；带着 Mcp-Session-Id 也一样，错误体是 JSON-RPC 错误对象", { timeout: 20_000 }, async () => {
    for (const headers of [{}, { "mcp-session-id": "no-such-session" }]) {
      const res = await fetch(`${handle.url}/mcp`, { method: "DELETE", headers: { cookie: BOB, ...headers } });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "GET, POST");
      const body = (await res.json()) as Rpc;
      assert.deepEqual([body.jsonrpc, body.id, body.error?.code], ["2.0", null, -32600]);
    }
  });

  it("Origin 不是本机回环或是 null：POST 与 GET 都 403（JSON-RPC 错误对象）；本机回环的 Origin 放行", { timeout: 20_000 }, async () => {
    const port = handle.server.port;
    for (const origin of ["https://evil.example", `http://127.0.0.1.evil.example:${port}`, "null"]) {
      const res = await post(handle.url, { jsonrpc: "2.0", id: 1, method: "initialize" }, { origin, accept: BOTH });
      assert.equal(res.status, 403, origin);
      assert.match(res.headers.get("content-type") ?? "", /application\/json/);
      const body = (await res.json()) as Rpc;
      assert.deepEqual([body.jsonrpc, body.id, body.error?.code, body.error?.data?.code], ["2.0", null, -32000, "FORBIDDEN"], origin);

      const stream = await fetch(`${handle.url}/mcp`, { headers: { accept: SSE, origin, cookie: BOB } });
      assert.equal(stream.status, 403, origin);
      await stream.text();
    }
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
      const res = await post(handle.url, { jsonrpc: "2.0", id: 1, method: "initialize" }, { origin, accept: BOTH, cookie: "bob-token" });
      assert.equal(res.status, 200, origin);
      assert.equal(rpcOf(await readToEnd(res)).id, 1, origin);
    }
  });

  it("Host 不是本机回环（DNS 重绑定）：403；本机回环的 Host 放行", { timeout: 20_000 }, async () => {
    const port = handle.server.port;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" });
    for (const host of ["rebind.example:8787", "127.0.0.1.rebind.example:8787", "evil.example@localhost", "127.0.0.1:8787/evil"]) {
      const res = await withHost(port, host, body);
      assert.equal(res.status, 403, host);
      assert.equal(((JSON.parse(res.text) as Rpc).error?.data as { code?: string } | undefined)?.code, "FORBIDDEN", host);
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, "[::1]:8787"]) {
      const res = await withHost(port, host, body);
      assert.equal(res.status, 200, host);
    }
  });
});

describe("MCP Streamable HTTP：GET 事件流", () => {
  it("默认配置：响应头立刻到达（不等第一条保活），之后流上什么都没有、也不关；客户端断开后连接随之关闭", { timeout: 20_000 }, async () => {
    const handle = await startConsole({ port: 0 });
    const client = new AbortController();
    try {
      const started = Date.now();
      const res = await fetch(`${handle.url}/mcp`, { headers: { accept: SSE, cookie: BOB }, signal: client.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
      assert.equal(res.headers.get("cache-control"), "no-cache, no-transform");
      assert.equal(res.headers.get("content-length"), null);
      // 默认 15 秒才发保活；响应头远早于它就到了，说明写出响应头时立刻发了出去
      assert.ok(Date.now() - started < KEEP_ALIVE_MS / 3, `响应头应在 ${KEEP_ALIVE_MS / 3}ms 内到达`);

      assert.ok(res.body !== null);
      const reader = res.body.getReader();
      const first = await Promise.race([reader.read().catch((err: Error) => err), delay(300).then(() => "timeout")]);
      assert.equal(first, "timeout", "没有可推的内容时流上什么都没有，也不关");
    } finally {
      client.abort();
      await handle.close();
    }
  });

  it("短间隔配置：定期收到注释行保活，流一直开着；客户端断开后服务端的取消信号中止；未登录 401、版本头不对 400、不带 Accept 405", { timeout: 20_000 }, async () => {
    const state = await createConsoleState();
    const gateway = tracking(createConsoleGateway(state, { mcp: { keepAliveMs: 30 } }));
    const server = await startDemoServer(gateway);
    const client = new AbortController();
    try {
      const res = await fetch(`${server.url}/mcp`, { headers: { accept: SSE, cookie: BOB, "mcp-protocol-version": PROTOCOL_VERSION }, signal: client.signal });
      assert.equal(res.status, 200);
      assert.ok(res.body !== null);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      const deadline = Date.now() + 5000;
      while (text.split(KEEP_ALIVE).length < 4 && Date.now() < deadline) {
        const { done, value } = await reader.read();
        assert.equal(done, false, "服务端不主动关流");
        text += decoder.decode(value, { stream: true });
      }
      assert.equal(text, KEEP_ALIVE.repeat(3), "三条保活都是注释行");
      assert.equal(gateway.signal()?.aborted, false, "流开着的时候服务端不认为客户端断了");

      client.abort();
      assert.equal(await waitUntil(() => gateway.signal()?.aborted === true, 3000), true, "客户端断开后取消信号中止，保活据此停表");

      const anonymous = await fetch(`${server.url}/mcp`, { headers: { accept: SSE } });
      assert.equal(anonymous.status, 401);
      assert.equal(((await anonymous.json()) as Rpc).error?.data?.code, "AUTH");
      const outdated = await fetch(`${server.url}/mcp`, { headers: { accept: SSE, cookie: BOB, "mcp-protocol-version": "2025-03-26" } });
      assert.equal(outdated.status, 400);
      assert.equal(((await outdated.json()) as Rpc).error?.code, -32600);
      const plain = await fetch(`${server.url}/mcp`, { headers: { cookie: BOB } });
      assert.equal(plain.status, 405, "fetch 默认 Accept: */*，没有要事件流");
      assert.equal(plain.headers.get("allow"), "GET, POST");
      await plain.text();
    } finally {
      client.abort();
      await server.close();
    }
  });

  it("HEAD /mcp 要事件流：只回响应头就结束，连接不挂着", { timeout: 20_000 }, async () => {
    const handle = await startConsole({ port: 0 });
    try {
      const res = await fetch(`${handle.url}/mcp`, { method: "HEAD", headers: { accept: SSE, cookie: BOB } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
      assert.equal(await res.text(), "");
    } finally {
      await handle.close();
    }
  });
});

describe("MCP Streamable HTTP：事件流的保活与收尾（直接调处理器）", () => {
  let state: ConsoleState;

  before(async () => {
    state = await createConsoleState();
  });

  /** 打开一条事件流，把写出来的东西与是否关流记下来。 */
  const open = async (signal: AbortSignal | undefined, keepAliveMs: number): Promise<{ writes: string[]; ended: boolean }> => {
    const req: GatewayRequest = { method: "GET", path: "/mcp", query: {}, headers: { host: "127.0.0.1:8787", accept: SSE }, cookies: { dsp_session: "bob-token" }, signal };
    const out = await handleMcp(state.runtime, req, { keepAliveMs });
    assert.ok(isStream(out), "GET 事件流是一条流式响应");
    const seen = { writes: [] as string[], ended: false };
    out.body({
      write: (chunk) => {
        seen.writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      },
      end: () => {
        seen.ended = true;
      },
    });
    return seen;
  };

  it("客户端断开（取消信号中止）后保活停表，也不自己关流", async () => {
    const client = new AbortController();
    const stream = await open(client.signal, 10);
    await delay(120);
    assert.ok(stream.writes.length >= 3, `应已收到多次保活，实际 ${stream.writes.length}`);
    assert.ok(stream.writes.every((chunk) => chunk === KEEP_ALIVE));

    client.abort();
    const before = stream.writes.length;
    await delay(80);
    assert.equal(stream.writes.length, before, "断开之后不再写");
    assert.equal(stream.ended, false, "服务端不主动关流");
  });

  it("不发保活或客户端已断开时不建定时器；不给选项用默认的 15 秒", async () => {
    assert.equal(KEEP_ALIVE_MS, 15_000);
    const alive = new AbortController();
    const dead = new AbortController();
    dead.abort();
    const streams = [await open(alive.signal, 0), await open(dead.signal, 10), await open(alive.signal, KEEP_ALIVE_MS)];
    await delay(80);
    for (const stream of streams) assert.deepEqual(stream.writes, [], "不应有保活");
    alive.abort();
  });
});
