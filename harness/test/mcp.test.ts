// MCP 桥接与审计适配。MCP 服务用两种方式模拟：内存里的传输对（协议层），以及本机的 Streamable HTTP 端点（线路层，
// 只听 127.0.0.1）。真实的语义管理平台 MCP 服务不在本机，这里验证的是桥接本身与协议形状。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { McpClient, type CallToolResult, type JsonRpcMessage, type McpTransport } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { ReviewController, scopeSubject, type ReviewRecord } from "../src/gate/review.ts";
import { runWithScope } from "../src/run/scope.ts";
import { reviewAuditor, type AuditLogInput } from "../src/platform/audit.ts";
import { delegationHeaders, McpBridge, READONLY_MCP_TOOLS, SEMANTIC_TOOL_SOURCES } from "../src/platform/mcp-tools.ts";
import { validateToolInput } from "../src/pi/tools.ts";

const TOOLS = [
  { name: "term_search", description: "术语检索", inputSchema: { type: "object", properties: { query: { type: "string" }, top_k: { type: "number" } }, required: ["query"] } },
  { name: "metric_search", description: "指标检索", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "publish_metric", description: "发布指标（有副作用）", inputSchema: { type: "object", properties: {} } },
];

const textResult = (text: string, isError = false): CallToolResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

function answer(message: JsonRpcMessage): unknown {
  if (!("method" in message)) return undefined;
  const { id, method, params } = message as { id?: unknown; method: string; params?: { name?: string; arguments?: unknown; protocolVersion?: string } };
  if (id === undefined || id === null) return undefined;
  switch (method) {
    case "initialize":
      return { jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-kb", version: "1" } } };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call":
      return { jsonrpc: "2.0", id, result: textResult(JSON.stringify({ echoed: params })) };
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

test("内存传输：只桥接已知的只读检索工具，效果记为 read；调用结果原样交回", async () => {
  const pair = createInMemoryTransportPair();
  const calls: string[] = [];
  pair.server.onMessage(async (message) => {
    const reply = answer(message);
    if ("method" in message) calls.push(message.method);
    if (reply) await pair.server.send(reply as JsonRpcMessage);
  });
  await pair.server.start();

  const bridge = new McpBridge({ requestTimeoutMs: 5_000 });
  await bridge.connect([{ id: "kb", transport: "streamable-http", url: "http://unused.invalid" }], () => pair.client as McpTransport);
  const tools = await bridge.tools();
  assert.deepEqual(tools.map((tool) => tool.descriptor), [
    { name: "term_search", effect: "read" },
    { name: "metric_search", effect: "read" },
  ], "有副作用的 publish_metric 不在已知清单里，不桥接");
  assert.ok(calls.includes("initialize") && calls.includes("tools/list"), "握手与列工具都走到了服务端");

  const termSearch = tools[0]!;
  assert.equal(validateToolInput(termSearch, { query: "销售额" }).ok, true, "MCP 的 JSON Schema 参数模式被 SDK 的校验认");
  assert.equal(validateToolInput(termSearch, { top_k: 3 }).ok, false, "必填的 query 缺失时校验失败");

  const scope = { runId: "r1", commandId: "c1", sessionId: "s", subject: { subjectId: "u1", roles: [] }, mode: "normal" as const };
  const result = await runWithScope(scope, () => termSearch.execute({ query: "销售额", top_k: 3 }, { scope, signal: undefined }));
  assert.deepEqual(JSON.parse(result as string), { echoed: { name: "term_search", arguments: { query: "销售额", top_k: 3 } } });
  await bridge.close();
});

interface Seen {
  method: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

/** 本机的 Streamable HTTP MCP 端点：按 JSON-RPC 回答，记下每个请求的方法与请求头。 */
async function mockHttpMcp(t: TestContext): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => void (raw += chunk));
    request.on("end", () => {
      const message: JsonRpcMessage | null = raw ? (JSON.parse(raw) as JsonRpcMessage) : null;
      const method = message && "method" in message ? message.method : undefined;
      seen.push({ method, headers: request.headers });
      const reply = message ? answer(message) : undefined;
      if (!reply) {
        response.statusCode = 202;
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("没有拿到监听地址");
  return { url: `http://127.0.0.1:${address.port}/mcp`, seen };
}

test("Streamable HTTP：连接时带固定的服务级头；运行之内调用时再带上这一运行的委托凭据", { timeout: 30_000 }, async (t) => {
  const mock = await mockHttpMcp(t);
  const bridge = new McpBridge({ headersFor: delegationHeaders, requestTimeoutMs: 5_000 });
  await bridge.connect([{ id: "kb", transport: "streamable-http", url: mock.url, headers: { Authorization: "Bearer connector-secret" } }]);
  const tools = await bridge.tools();
  assert.equal(tools.length, 2);
  assert.ok(mock.seen.every((request) => request.headers.authorization === "Bearer connector-secret"), "服务级密钥每个请求都带");

  const outside = mock.seen.length;
  const idle = { runId: "idle", commandId: "c0", sessionId: "s", subject: { subjectId: "u1", roles: [] }, mode: "normal" as const };
  await runWithScope(idle, () => tools[0]!.execute({ query: "无凭据" }, { scope: idle, signal: undefined }));
  assert.equal(mock.seen.slice(outside).some((request) => request.headers.cookie !== undefined), false, "没有委托凭据就不带 Cookie");

  const inside = mock.seen.length;
  const scoped = { ...idle, runId: "r1", delegation: { cookie: "SSOSESSION=user-42" } };
  const result = await runWithScope(scoped, () => tools[0]!.execute({ query: "有凭据" }, { scope: scoped, signal: undefined }));
  assert.equal(typeof result, "string");
  assert.equal(mock.seen.slice(inside).find((request) => request.method === "tools/call")?.headers.cookie, "SSOSESSION=user-42", "单点登录 Cookie 透传给下游");
  await bridge.close();
});

test("下游把错误当作结果交回时，工具结果标记为出错，不抛异常", async () => {
  const pair = createInMemoryTransportPair();
  pair.server.onMessage(async (message) => {
    const reply = answer(message);
    if (reply && "method" in message && message.method === "tools/call") {
      const { id } = message as { id: unknown };
      await pair.server.send({ jsonrpc: "2.0", id, result: textResult("检索服务不可用", true) } as JsonRpcMessage);
      return;
    }    if (reply) await pair.server.send(reply as JsonRpcMessage);
  });
  await pair.server.start();
  const bridge = new McpBridge({ requestTimeoutMs: 5_000 });
  await bridge.connect([{ id: "kb", transport: "stdio", command: "unused" }], () => pair.client as McpTransport);
  const tools = await bridge.tools();
  const scope = { runId: "r1", commandId: "c1", sessionId: "s", subject: { subjectId: "u1", roles: [] }, mode: "normal" as const };
  const result = (await tools[0]!.execute({ query: "x" }, { scope, signal: undefined })) as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(result.isError, true);
  assert.equal(result.content[0]?.text, "检索服务不可用");
  await bridge.close();
});

test("每个已知的只读 MCP 工具在语义工具落点表里都有一条有入口的记录", () => {
  for (const name of READONLY_MCP_TOOLS) {
    const source = SEMANTIC_TOOL_SOURCES.find((item) => item.tool === name);
    assert.ok(source, `${name} 不在落点表里`);
    assert.notEqual(source?.status, "没有", `${name} 是从 MCP 桥接来的，应当有入口`);
    assert.ok(source?.entry, `${name} 要写明入口`);
  }
  assert.deepEqual(
    SEMANTIC_TOOL_SOURCES.filter((item) => item.status === "没有").map((item) => item.tool),
    ["find_join_path", "compile_metric", "explain_sql"],
    "平台没有现成入口的三项如实写明",
  );
});

test("审计适配：审阅记录的每一次状态变化写一行平台审计日志，带上发起的主体", async () => {
  const rows: AuditLogInput[] = [];
  const reviews = new ReviewController({
    sessionId: "s",
    ask: async () => "once",
    persist: reviewAuditor({ append: async (input) => void rows.push(input) }),
    stop: () => undefined,
    subjectOf: scopeSubject,
  });
  const scope = { runId: "r1", commandId: "c1", sessionId: "s", subject: { subjectId: "u1", roles: ["analyst"] }, mode: "normal" as const };
  const allowed = await runWithScope(
    scope,
    () =>
      reviews.authorize({
        name: "save_draft",
        tool: { name: "save_draft", effect: "write" },
        args: { xml: "<protocol/>" },
        toolCallId: "t1",
        runId: "r1",
        read: () => ({ mode: "strict", revision: 1 }),
        active: () => true,
        evidence: async () => ({ fingerprint: "f", context: { tool: "save_draft", args: { xml: "<protocol/>" } } }),
      }),
  );
  assert.equal(allowed, true);
  const reviewId = rows[0]?.resourceId;
  assert.deepEqual(
    rows.map((row) => [row.userId, row.action, row.resourceType, row.resourceId, row.result]),
    [
      ["u1", "keel.tool_review.needs_user", "keel_tool_review", reviewId, "needs_user"],
      ["u1", "keel.tool_review.approved", "keel_tool_review", reviewId, "approved"],
      ["u1", "keel.tool_review.executing", "keel_tool_review", reviewId, "executing"],
    ],
    "先写下“已批准”的审计，工具才被执行；三行属于同一次审阅",
  );
  assert.equal((rows[0]?.detail as ReviewRecord).toolName, "save_draft");
});
