/**
 * Node http 的参考适配器，只用于本机演示。生产适配器走平台扩展注册表，不在这里。
 *
 * 把 Node 的请求转成网关请求：解析查询串、Cookie 头、JSON 请求体（上限 10MB），带上取消信号；
 * 把网关响应写回：缓冲好的正文一次写完，流式响应（如 SSE）由处理器陆续写。演示服务只监听 127.0.0.1。
 */
import { UPLOAD_PATH } from "../gateway/upload.ts";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { DspErrorCode } from "../core/errors.ts";
import type { GatewayOutput, GatewayRequest, GatewayResponse, StreamResponse, StreamOut } from "../gateway/types.ts";
import { errorResponse, JSON_MEDIA, toDspError } from "../gateway/types.ts";

/** 请求体上限：10MB。 */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** 演示服务只监听这个地址。 */
export const DEMO_HOST = "127.0.0.1";

/** 流式响应的出口与形状在 gateway/types.ts（StreamOut、StreamResponse、GatewayOutput），这里只做 Node 侧的发送。 */
export type { StreamOut } from "../gateway/types.ts";

export interface GatewayLike {
  handle(req: GatewayRequest): Promise<GatewayOutput>;
}

export interface DemoServer {
  server: Server;
  port: number;
  /** http://127.0.0.1:端口 */
  url: string;
  /** 关闭服务，等连接全部断开后返回。可以重复调用。 */
  close(): Promise<void>;
}

/** 解析 Cookie 头：`a=1; b=2` → { a: "1", b: "2" }。 */
export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header?.split(";") ?? []) {
    const text = part.trim();
    const at = text.indexOf("=");
    if (at <= 0) continue;
    cookies[text.slice(0, at).trim()] = text.slice(at + 1).trim();
  }
  return cookies;
}

/** 解析查询串。同名多次出现时是数组。 */
export function parseQuery(search: string): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(search).entries()) {
    const current = query[key];
    if (current === undefined) query[key] = value;
    else if (Array.isArray(current)) current.push(value);
    else query[key] = [current, value];
  }
  return query;
}

/** Node 的请求头：名字一律小写，多个值合并成一个。 */
export function normalizeHeaders(headers: IncomingMessage["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) out[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function plainResponse(status: number, code: DspErrorCode, message: string, hint: string, extra: Record<string, string> = {}): GatewayResponse {
  return {
    status,
    headers: { "Content-Type": JSON_MEDIA, "Cache-Control": "no-store", ...extra },
    body: JSON.stringify({ error: { code, message, hint } }),
  };
}

type BodyOutcome = { ok: true; body?: unknown } | { ok: false; response: GatewayResponse };

/** 读请求体：JSON 解析成对象，表单编码解析成入参；超过上限或写法不对时给出错误响应。raw 为真时（上传）原样给字节。 */
export function readBody(req: IncomingMessage, headers: Record<string, string>, limit = MAX_BODY_BYTES, raw = false): Promise<BodyOutcome> {
  const type = (headers["content-type"] ?? "").toLowerCase();
  if (type.startsWith("multipart/")) {
    req.resume();
    return Promise.resolve({
      ok: false,
      response: plainResponse(400, "INPUT", "表单上传未启用", "文件入参不用表单：直接把文件内容放在请求体里 POST /dsp/files?name=文件名，Content-Type 写文件的媒体类型"),
    });
  }
  const declared = Number(headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return Promise.resolve({ ok: false, response: tooLarge(limit) });
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (outcome: BodyOutcome): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      resolve(outcome);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      // 超过上限就不再攒数据：立刻回 413，余下的请求体读掉丢弃，连接还能继续用。
      if (size > limit) {
        chunks.length = 0;
        finish({ ok: false, response: tooLarge(limit) });
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (raw) return finish({ ok: true, body: new Uint8Array(Buffer.concat(chunks)) });
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.trim() === "") return finish({ ok: true });
      if (type.includes("application/x-www-form-urlencoded")) return finish({ ok: true, body: parseQuery(text) });
      try {
        finish({ ok: true, body: JSON.parse(text) as unknown });
      } catch {
        finish({ ok: false, response: plainResponse(400, "INPUT", "请求体不是合法的 JSON", "请求体用 application/json，内容是一个 JSON 对象") });
      }
    };
    const onError = (): void => finish({ ok: false, response: plainResponse(400, "INPUT", "读取请求体失败", "重新发送请求") });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function tooLarge(limit: number): GatewayResponse {
  return plainResponse(
    413,
    "LIMIT",
    `请求体超过 ${Math.round(limit / (1024 * 1024))}MB 上限`,
    "JSON 请求体精简后再试；文件入参经 POST /dsp/files 上传，上限相同",
  );
}

export type Converted = { kind: "request"; request: GatewayRequest } | { kind: "response"; response: GatewayResponse };

/** 把 Node 的请求转成网关请求；请求体读不了时直接给出错误响应。 */
export async function toGatewayRequest(req: IncomingMessage, res: ServerResponse, options: { basePath?: string } = {}): Promise<Converted> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", `http://${DEMO_HOST}`);
  let body: unknown;
  if (method === "GET" || method === "HEAD") {
    req.resume();
  } else {
    // 上传文件的请求体是原始字节，不按 JSON 解析。挂在前缀后面时路径是 <前缀>/dsp/files。
    const base = options.basePath ?? "";
    const upload = method === "POST" && (url.pathname === UPLOAD_PATH || url.pathname === `${base}${UPLOAD_PATH}`);
    const outcome = await readBody(req, normalizeHeaders(req.headers), MAX_BODY_BYTES, upload);
    if (!outcome.ok) return { kind: "response", response: outcome.response };
    body = outcome.body;
  }
  const controller = new AbortController();
  // 客户端中途断开时，取消信号随之中止。
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const headers = normalizeHeaders(req.headers);
  return {
    kind: "request",
    request: {
      // HEAD 当作 GET 处理，响应体在写出时省略。
      method: method === "HEAD" ? "GET" : method,
      path: url.pathname,
      query: parseQuery(url.search),
      headers,
      cookies: parseCookies(headers.cookie),
      remoteAddress: req.socket.remoteAddress ?? "",
      body,
      signal: controller.signal,
    },
  };
}

/** 把网关响应写回。字符串按 UTF-8 编码，字节原样写出。 */
export function send(res: ServerResponse, out: GatewayResponse): void {
  const body = typeof out.body === "string" ? Buffer.from(out.body, "utf8") : Buffer.from(out.body);
  res.statusCode = out.status;
  for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
  if (!res.hasHeader("Content-Length")) res.setHeader("Content-Length", String(body.byteLength));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(res.req?.method === "HEAD" ? undefined : body);
}

/** 是不是流式响应：正文是个函数。 */
export function isStream(out: GatewayOutput): out is StreamResponse {
  return typeof out.body === "function";
}

/** 写回流式响应：状态码与响应头先发出去，正文交给处理器陆续写。 */
export function sendStream(res: ServerResponse, out: StreamResponse): void {
  res.statusCode = out.status;
  for (const [name, value] of Object.entries(out.headers)) res.setHeader(name, value);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // HEAD 没有正文：只回响应头，不让处理器把连接挂着等
  if (res.req?.method === "HEAD") {
    res.end();
    return;
  }
  // 响应头立刻发出去，客户端不用等到第一块正文才知道连上了
  res.flushHeaders();
  try {
    out.body({
      write: (chunk) => {
        res.write(chunk);
      },
      end: () => {
        res.end();
      },
    });
  } catch {
    // 响应头已经发出，改不成 500：断开连接，客户端按中断处理
    res.destroy();
  }
}

/** 建一个 Node http 服务。调用方自己 listen；本机演示用 startDemoServer。 */
export function createHttpServer(gateway: GatewayLike, options: { basePath?: string } = {}): Server {
  return createServer((req, res) => {
    // 客户端中途断开后，往这个响应上写会报错；连接已经不在了，无事可做。
    res.on("error", () => {});
    void (async () => {
      try {
        const converted = await toGatewayRequest(req, res, options);
        const out = converted.kind === "response" ? converted.response : await gateway.handle(converted.request);
        // 流式响应不能缓冲成一个正文，交给 sendStream
        if (isStream(out)) sendStream(res, out);
        else send(res, out);
      } catch (err) {
        send(res, errorResponse(toDspError(err)));
      }
    })();
  });
}

/** 关闭服务：停止接收新连接，断开存量连接。 */
export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err !== undefined) reject(err);
      else resolve();
    });
    server.closeAllConnections();
  });
}

/** 起一个本机演示服务：只监听 127.0.0.1，端口默认随机。 */
export async function startDemoServer(gateway: GatewayLike, port = 0, options: { basePath?: string } = {}): Promise<DemoServer> {
  const server = createHttpServer(gateway, options);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, DEMO_HOST);
  });
  const address = server.address();
  const actual = typeof address === "object" && address !== null ? address.port : port;
  let closing: Promise<void> | undefined;
  return {
    server,
    port: actual,
    url: `http://${DEMO_HOST}:${actual}`,
    close() {
      closing ??= closeServer(server);
      return closing;
    },
  };
}
