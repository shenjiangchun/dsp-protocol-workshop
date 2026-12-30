/**
 * MCP 的 HTTP 入口：/mcp 上的 Streamable HTTP 传输，JSON-RPC 2.0，一问一答、无状态、无会话。
 *
 * 平台默认的 MCP 传输是 SSE，由平台适配器承担；这里自带一份按规范实现的 Streamable HTTP，单独运行时也能接上客户端，
 * 并用来在本机验证 initialize、tools/list、tools/call 与接口走的是同一条执行路径、同一套鉴权。
 *
 *   POST /mcp   按 Accept 回 application/json，或 text/event-stream（一个 message 事件，发完就关）
 *   GET /mcp    服务端到客户端的事件流；没有可推的内容，只保持连接、定期发注释行保活
 *   DELETE /mcp 无会话可终止，405
 */
import { isTrustedProxy } from "../../platform/session.ts";
import { VERSION } from "../../core/version.ts";
import { toDspError } from "../../gateway/types.ts";
import type { GatewayRequest, GatewayResponse } from "../../gateway/types.ts";
import type { Caller } from "../../core/types.ts";
import type { GatewayOutput, StreamOut, StreamResponse } from "../../gateway/types.ts";
import type { Runtime } from "../runtime.ts";
import type { CookieAuthProvider } from "../../platform/auth.ts";

/** 支持的 MCP 协议版本。 */
export const PROTOCOL_VERSION = "2025-06-18";

/** GET 事件流默认的保活间隔：15 秒。 */
export const KEEP_ALIVE_MS = 15_000;

export interface McpTransportOptions {
  /** GET 事件流两次保活之间的毫秒数；不大于 0 就不发保活。 */
  keepAliveMs?: number;
  /** 在可信反向代理之后（宿主契约 DSP_TRUST_PROXY）：放开「Host 与 Origin 必须是回环」的检查。兼容保留。 */
  trustProxy?: boolean;
  /** 可信反向代理的来源清单（宿主契约 DSP_TRUSTED_PROXIES）：对端地址在清单里时同样放开。 */
  trustedProxies?: readonly string[];
  /** 鉴权拦截器用的 Cookie 校验提供方（决策 D179）：给了就用它认人（与其它接口同一个接口），不给走运行期的鉴权端口。 */
  cookieAuth?: CookieAuthProvider;
}

type RpcId = number | string | null;

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface RpcResponse {
  jsonrpc: "2.0";
  id: RpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const result = (id: RpcId, value: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result: value });
const error = (id: RpcId, code: number, message: string, data?: unknown): RpcResponse =>
  ({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } });

function send(status: number, body?: RpcResponse, extra: Record<string, string> = {}): GatewayResponse {
  const headers: Record<string, string> = { "Cache-Control": "no-store", ...extra };
  if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";
  return { status, headers, body: body === undefined ? "" : JSON.stringify(body) };
}

/** 405 时放在 Allow 里的方法清单。 */
const ALLOWED = "GET, POST";

/** 本机回环的主机名或地址，可带端口。 */
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d{1,5})?$/i;

/** Accept 头里列没列这种媒体类型；q 之类的参数不看。 */
function accepts(headers: Record<string, string>, media: string): boolean {
  return (headers.accept ?? "")
    .toLowerCase()
    .split(",")
    .some((part) => part.split(";")[0]?.trim() === media);
}

/** Origin 里的主机（主机名或地址，可带端口）；解析不了返回空串。 */
function hostOfOrigin(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return "";
  }
}

/** 防 DNS 重绑定（规范要求）：Host 必须是本机回环，带了 Origin 时 Origin 也必须是，否则 403。没有 Host 同样拒绝。
 *  在可信反向代理之后放开这个检查——对端在 DSP_TRUSTED_PROXIES 清单里（或 DSP_TRUST_PROXY=1），反代已把 Host 换成公共域名，鉴权仍由入口完成。 */
function forbidden(req: GatewayRequest, trustProxy = false, trustedProxies: readonly string[] = []): GatewayResponse | undefined {
  if (trustProxy || isTrustedProxy(req.remoteAddress, trustedProxies)) return undefined;
  const origin = req.headers.origin;
  const badHost = !LOOPBACK.test(req.headers.host ?? "");
  const badOrigin = origin !== undefined && !LOOPBACK.test(hostOfOrigin(origin));
  if (!badHost && !badOrigin) return undefined;
  return send(403, error(null, -32000, "Forbidden：Host 与 Origin 必须是本机回环地址", { code: "FORBIDDEN", hint: "MCP 入口只给本机用，带 Origin 的请求只能来自本机页面" }));
}

/** MCP-Protocol-Version 头：不带按默认版本处理；带了必须是被支持的版本，否则 400（规范要求）。 */
function unsupportedVersion(req: GatewayRequest): GatewayResponse | undefined {
  const version = req.headers["mcp-protocol-version"];
  if (version === undefined || version === PROTOCOL_VERSION) return undefined;
  return send(400, error(null, -32600, `Invalid Request：不支持的 MCP-Protocol-Version：${version}`, { supported: [PROTOCOL_VERSION] }));
}

/** 一条 SSE 流：写出响应头后由 write 陆续写。no-transform 是不让中间设备改写正文。 */
function eventStream(write: (out: StreamOut) => void): StreamResponse {
  return { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" }, body: write };
}

/** 认出调用者：给了 CookieAuthProvider（鉴权拦截器的同一个接口）就用它，否则走运行期的鉴权端口。 */
async function callerOf(runtime: Runtime, req: GatewayRequest, options: McpTransportOptions): Promise<Caller | null> {
  if (options.cookieAuth !== undefined) return options.cookieAuth.authenticate({ headers: req.headers, cookies: req.cookies });
  if (req.authCaller !== undefined) return req.authCaller;
  return runtime.ports.auth.authenticate({ scheme: "sso", headers: req.headers, cookies: req.cookies });
}

const unauthorized = (id: RpcId): GatewayResponse =>
  send(401, error(id, -32000, "未登录或凭据无效", { code: "AUTH", hint: "带 Cookie dsp_session=<令牌> 或 Authorization: Bearer <令牌>" }));

/** 处理一次 JSON-RPC 请求（POST）。鉴权失败回 401，其余错误都放在 JSON-RPC 的 error 里；用哪种格式回应由 handleMcp 决定。 */
async function handlePost(runtime: Runtime, req: GatewayRequest, options: McpTransportOptions): Promise<GatewayResponse> {
  const body = req.body as RpcRequest;
  if (!isRecord(body) || Array.isArray(req.body)) return send(400, error(null, -32600, "Invalid Request：请求体必须是一个 JSON-RPC 2.0 对象（不支持批量）"));
  if (body.jsonrpc !== "2.0" || typeof body.method !== "string") return send(400, error(null, -32600, "Invalid Request：jsonrpc 必须是 2.0，method 必须是字符串"));
  const id: RpcId = typeof body.id === "number" || typeof body.id === "string" ? body.id : null;
  const notification = !("id" in body);
  const method = body.method;
  const params = isRecord(body.params) ? body.params : {};

  // 通知没有回应
  if (notification && method.startsWith("notifications/")) return send(202);

  // 握手也要登录：initialize 虽然只回名称与能力，但按 Streamable HTTP 的惯例，鉴权在任何请求之前就绪
  const caller = await callerOf(runtime, req, options);
  if (caller === null) return unauthorized(id);

  if (method === "initialize") {
    return send(200, result(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: "dsp", version: VERSION },
      instructions: "数据服务运行期暴露的只读工具。每个工具对应一个已激活、有 mcp 暴露的服务；入参 schema 来自协议的 inputs。",
    }));
  }

  if (method === "ping") return send(200, result(id, {}));
  if (method === "tools/list") {
    return send(200, result(id, { tools: await runtime.mcpTools.describeTools() }));
  }
  if (method === "tools/call") {
    const name = params.name;
    if (typeof name !== "string") return send(200, error(id, -32602, "Invalid params：缺少工具名 name"));
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isRecord(args)) return send(200, error(id, -32602, "Invalid params：arguments 必须是对象"));
    try {
      const out = await runtime.mcpTools.invoke(name, args, { kind: "caller", caller });
      return send(200, result(id, { content: out.content, structuredContent: out.structuredContent, isError: false, _meta: out._meta }));
    } catch (err: unknown) {
      // 工具执行失败按 MCP 的约定放在结果里（isError），不算传输错误
      const failure = toDspError(err);
      if (failure.code === "NOT_FOUND" || failure.code === "INPUT") return send(200, error(id, -32602, failure.message, { code: failure.code, hint: failure.hint }));
      return send(200, result(id, { content: [{ type: "text", text: `${failure.message}${failure.hint === undefined ? "" : `（${failure.hint}）`}` }], isError: true, _meta: { dspCode: failure.code } }));
    }
  }
  return send(200, error(id, -32601, `Method not found：${method}`));
}

/**
 * GET：打开服务端到客户端的事件流，鉴权与其它方法一致。
 *
 * 本模块没有可推的内容（工具列表变了也不通知），仍然保持连接并定期发注释行保活，而不是立刻关流：
 * 规范允许客户端在 initialize 之后打开这条流，一开就关会被客户端当成断线而反复重连。
 */
async function openStream(runtime: Runtime, req: GatewayRequest, options: McpTransportOptions): Promise<GatewayOutput> {
  // 规范要求开事件流的 GET 必须带 Accept: text/event-stream；不带的按服务器不向它提供事件流处理
  if (!accepts(req.headers, "text/event-stream")) return send(405, error(null, -32600, "GET 打开事件流需要 Accept: text/event-stream"), { Allow: ALLOWED });
  if ((await callerOf(runtime, req, options)) === null) return unauthorized(null);
  const keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
  return eventStream((out) => {
    const signal = req.signal;
    // 不发保活，或客户端已经断了：没有要定时写的东西
    if (keepAliveMs <= 0 || signal?.aborted === true) return;
    // 注释行（冒号开头）客户端会忽略，只是让客户端与中间设备知道连接还活着
    const timer = setInterval(() => out.write(": keep-alive\n\n"), keepAliveMs);
    // 一条空闲的流不该拖着进程不退出
    timer.unref();
    // 客户端断开、服务关闭时取消信号中止：停表，免得对着已断的响应写
    signal?.addEventListener("abort", () => clearInterval(timer));
  });
}

/**
 * MCP 入口的传输层：POST 按 Accept 回 JSON 或 SSE，GET 开事件流，DELETE 没有会话可关。
 * 传输层的错误（400/401/403/405）一律是 JSON-RPC 错误对象，不进 SSE。
 */
export async function handleMcp(runtime: Runtime, req: GatewayRequest, options: McpTransportOptions = {}): Promise<GatewayOutput> {
  const denied = forbidden(req, options.trustProxy, options.trustedProxies ?? []);
  if (denied !== undefined) return denied;
  const outdated = unsupportedVersion(req);
  if (outdated !== undefined) return outdated;
  if (req.method === "GET") return openStream(runtime, req, options);
  if (req.method !== "POST") {
    return send(405, error(null, -32600, "MCP 入口只接受 POST 与 GET", { hint: "DELETE 用来关会话，这里没有会话" }), { Allow: ALLOWED });
  }

  const response = await handlePost(runtime, req, options);
  // SSE 模式下 JSON-RPC 响应装进一个 message 事件，发完就关：无状态，后面没有可推的内容
  if (!accepts(req.headers, "text/event-stream") || response.status !== 200) return response;
  return eventStream((out) => {
    out.write(`event: message\ndata: ${response.body}\n\n`);
    out.end();
  });
}
