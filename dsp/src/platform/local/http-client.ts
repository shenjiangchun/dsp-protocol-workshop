/**
 * 出站请求端口：用 Node 内置的 http、https 发请求，零依赖。
 *
 * 工具层（tools/http.ts）在调用之前已经查过白名单与操作性质；这里是不依赖调用方的第二道：
 * 拒绝写操作、按白名单核对最终地址，都过了才建立连接。
 * 之后一律从保守：不跟随重定向（3xx 原样交给工具，由工具按失败处理），不自动解压，
 * 不带任何 Cookie 或鉴权：请求头里有什么就发什么，凭据由工具经凭据端口按引用解析后放进去。
 * 错误信息里只出现主机、端口与路径，不带查询串、请求头和凭据的值。
 *
 * 用法：const policy = createOutboundAllowlist(["https://crm.internal.example.com/api"]);
 *      const http = createNodeHttpPort({ policy });   // 再把 policy 与 http 一起装进工具端口
 */
import { Buffer } from "node:buffer";
import { request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { TextDecoder } from "node:util";
import { DspError } from "../../core/errors.ts";
import { DEFAULT_LIMITS } from "../../core/types.ts";
import type { Effect, HttpPort, OutboundPolicy, OutboundRequest, OutboundResponse } from "../ports.ts";
import { HTTP_MAX_RESPONSE_BYTES } from "../../tools/http.ts";

// ───────────── 出站白名单 ─────────────

/** 一条登记：从地址前缀解析出来的协议、主机、端口与路径前缀。 */
interface AllowRule {
  protocol: string;
  hostname: string;
  /** 有效端口：地址里省略端口时取协议的默认端口。 */
  port: number;
  /** 路径前缀，不带结尾的斜杠；登记到根路径时是空串。 */
  path: string;
}

export interface OutboundAllowlist extends OutboundPolicy {
  /** 登记的条目数。 */
  size(): number;
  /** 登记的地址前缀（按登记时的写法，去掉首尾空白）：给模型与页面看“哪些地址放行了”。 */
  entries(): string[];
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = { "http:": 80, "https:": 443 };

function effectivePort(url: URL): number {
  if (url.port !== "") return Number(url.port);
  return DEFAULT_PORTS[url.protocol] ?? Number.NaN;
}

/** 解析一条登记：必须是 http 或 https 的地址前缀，不能带用户名密码、查询串与片段。 */
function parseRule(entry: string): AllowRule {
  let url: URL;
  try {
    url = new URL(entry.trim());
  } catch {
    throw new Error(`出站白名单条目不是合法的地址：${entry}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`出站白名单条目只支持 http 与 https：${entry}`);
  if (url.hostname === "") throw new Error(`出站白名单条目没有主机：${entry}`);
  if (url.username !== "" || url.password !== "") throw new Error(`出站白名单条目不能带用户名或密码：${entry}`);
  if (url.search !== "" || url.hash !== "") throw new Error(`出站白名单条目只能写到路径前缀，不能带查询串或片段：${entry}`);
  return { protocol: url.protocol, hostname: url.hostname, port: effectivePort(url), path: url.pathname.replace(/\/+$/, "") };
}

const originOf = (protocol: string, hostname: string, port: number): string => `${protocol}//${hostname}:${port}`;

/**
 * 出站白名单：每条登记是一个地址前缀，精确到协议、主机、端口、路径前缀，不做通配。
 * 路径前缀按段匹配：登记 /api 放行 /api 与 /api/…，不放行 /apiv2。
 * 核对的是解析并规范化之后的地址（点段已合并、反斜杠已归一），也就是实际要发出的那条路径。
 * 条目不合法时在装配时就报错：悄悄跳过一条登记，等于以为放行了一处实际没有放行的地方。
 */
export function createOutboundAllowlist(entries: readonly string[]): OutboundAllowlist {
  const rules = new Map<string, AllowRule[]>();
  for (const entry of entries) {
    const rule = parseRule(entry);
    const key = originOf(rule.protocol, rule.hostname, rule.port);
    const group = rules.get(key);
    if (group === undefined) rules.set(key, [rule]);
    else group.push(rule);
  }
  return {
    check(url, _effect) {
      const candidates = rules.get(originOf(url.protocol, url.hostname, effectivePort(url))) ?? [];
      if (candidates.length === 0) return { allowed: false, reason: `主机与端口未登记：${url.host}` };
      const path = url.pathname;
      if (candidates.some((rule) => rule.path === "" || path === rule.path || path.startsWith(`${rule.path}/`))) return { allowed: true };
      return { allowed: false, reason: `路径 ${path} 不在已登记的路径前缀内（已登记：${candidates.map((rule) => rule.path || "/").join("、")}）` };
    },
    size() {
      let count = 0;
      for (const group of rules.values()) count += group.length;
      return count;
    },
    entries() {
      return entries.map((entry) => entry.trim());
    },
  };
}

// ───────────── 出站请求端口 ─────────────

export interface NodeHttpPortOptions {
  /** 出站白名单。发送前按它核对最终地址，不管调用方查没查过。 */
  policy: OutboundPolicy;
  /** 请求里没给时限、或给得不是正数时的兜底值。默认 60 秒，与运行上限的默认值一致。 */
  timeoutMs?: number;
  /** 请求里没给响应体上限、或给得不是正数时的兜底值。默认 5MB，与工具层的上限一致。 */
  maxBytes?: number;
}

export interface NodeHttpPort extends HttpPort {
  /** 发送前要核对的白名单；装配时把它同时交给工具层，两边查的就是同一份。 */
  readonly policy: OutboundPolicy;
}

interface RequestBody {
  media: string;
  text: string;
}

interface ExchangeLimits {
  timeoutMs: number;
  maxBytes: number;
  signal: AbortSignal | undefined;
}

const METHODS: readonly string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** 与工具层同一条规则：端口不能比工具层松。 */
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** 请求头的值只认 ASCII 与 Latin-1：更宽的字符 Node 自己也会拒发，与其让它抛原始错误，不如在这里说清楚。 */
const HEADER_VALUE_INVALID = /[^\t\x20-\x7e\x80-\xff]/;
/** 由端口接管的请求头：主机、连接管理与报文长度都以实际发出的请求为准，协议里写了也不发。 */
const MANAGED_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "upgrade",
  "keep-alive",
  "te",
  "trailer",
  "expect",
  "proxy-authorization",
  "proxy-connection",
]);
/** 文本类的媒体类型：JSON、XML、表单、JavaScript；再加 text/*。 */
const TEXTUAL_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-www-form-urlencoded",
  "application/x-ndjson",
]);

/** 定时器的最长延时：再长 Node 会把它压成 1 毫秒并告警，等于立刻超时。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

const positive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

/** 时限：请求里给了正数就用它，否则用兜底值；再长也压到定时器能表示的范围。 */
const duration = (value: unknown, fallback: number): number => Math.min(positive(value) ?? fallback, MAX_TIMER_MS);

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

/** 同名请求头只保留一个，不区分大小写。 */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  headers[Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase()) ?? name] = value;
}

export function createNodeHttpPort(options: NodeHttpPortOptions): NodeHttpPort {
  const policy = options.policy;
  const fallbackTimeoutMs = duration(options.timeoutMs, DEFAULT_LIMITS.timeoutMs);
  const fallbackMaxBytes = positive(options.maxBytes) ?? HTTP_MAX_RESPONSE_BYTES;
  return {
    policy,
    async send(req) {
      if (req.effect !== "read" && req.effect !== "write") {
        throw new DspError({ code: "FORBIDDEN", message: "请求的操作性质无法识别，已拒绝发送", hint: '只读请求写 effect="read"，写操作写 effect="write"' });
      }
      let url: URL;
      try {
        url = new URL(req.url);
      } catch {
        throw new DspError({ code: "TOOL", message: "请求地址不是合法的 URL", hint: "检查 request 的 url 与拼接进去的参数" });
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new DspError({
          code: "FORBIDDEN",
          message: `请求地址只支持 http 与 https，实际是 "${url.protocol}"`,
          hint: "地址需要登记在出站白名单里，且只支持 http 与 https",
          detail: { protocol: url.protocol },
        });
      }
      // 地址里的用户名密码也是一种凭据：只认凭据端口按引用给出的，不从地址里取，也不往外发。
      if (url.username !== "" || url.password !== "") {
        throw new DspError({
          code: "FORBIDDEN",
          message: "请求地址里不能带用户名或密码",
          hint: "凭据只按引用给：在 auth 的 cred 里写 secret:名称、service:名称 等，地址里不要写",
          detail: { host: url.host },
        });
      }
      const verdict = verdictOf(policy, url, req.effect);
      if (!verdict.allowed) {
        throw new DspError({
          code: "FORBIDDEN",
          message: `请求地址不在出站白名单里${verdict.reason ? `：${verdict.reason}` : ""}`,
          hint: "地址需要登记在出站白名单里（精确到主机、端口、路径前缀）",
          detail: { host: url.host, path: url.pathname },
        });
      }
      if (!METHODS.includes(req.method)) {
        throw new DspError({ code: "TOOL", message: "请求方法不受支持，已拒绝发送", hint: "method 只能是 GET、POST、PUT、PATCH、DELETE" });
      }
      const signal = req.context?.signal;
      // 运行已经取消就不再发出：沿用取消的原因，工具与引擎据此区分超时与取消。
      if (signal?.aborted) throw abortReason(signal);
      const headers = requestHeaders(req);
      return exchange(url, req.method, headers, req.body, {
        timeoutMs: duration(req.timeoutMs, fallbackTimeoutMs),
        maxBytes: positive(req.maxBytes) ?? fallbackMaxBytes,
        signal,
      });
    },
  };
}

/** 白名单的判定：没有明确放行（返回值不合规、判定时抛错）都按拒绝处理。 */
function verdictOf(policy: OutboundPolicy, url: URL, effect: Effect): { allowed: boolean; reason?: string } {
  try {
    const verdict = policy.check(url, effect) as { allowed?: unknown; reason?: unknown } | null | undefined;
    if (verdict?.allowed !== true) return { allowed: false, reason: typeof verdict?.reason === "string" ? verdict.reason : undefined };
    return { allowed: true };
  } catch {
    return { allowed: false, reason: "白名单判定出错，按拒绝处理" };
  }
}

/**
 * 最终发出的请求头：协议里声明的经清洗后同名去重；端口接管的那几个不发。
 * 没声明 Accept-Encoding 时声明只要未压缩的正文（本端口不解压）；有请求体时补 Content-Type 与 Content-Length。
 */
function requestHeaders(req: OutboundRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    if (MANAGED_HEADERS.has(name.toLowerCase())) continue;
    // 不回显值：请求头里可能有凭据。
    if (!HEADER_NAME.test(name) || typeof value !== "string" || HEADER_VALUE_INVALID.test(value)) {
      throw new DspError({
        code: "TOOL",
        message: `请求头 "${name.slice(0, 64)}" 不合法，已拒绝发送`,
        hint: "请求头名只能用字母、数字与连字符；值必须是不含换行与控制字符的字符串，只用 ASCII 字符",
      });
    }
    setHeader(headers, name, value);
  }
  if (findHeader(headers, "Accept-Encoding") === undefined) headers["Accept-Encoding"] = "identity";
  const body = req.body;
  if (body !== undefined && body !== null) {
    if (typeof body !== "object" || typeof body.text !== "string" || typeof body.media !== "string" || body.media === "" || /[\r\n\0]/.test(body.media)) {
      throw new DspError({ code: "TOOL", message: "请求体不合法，已拒绝发送", hint: "请求体需要 media 与 text" });
    }
    if (findHeader(headers, "Content-Type") === undefined) headers["Content-Type"] = body.media;
    headers["Content-Length"] = String(Buffer.byteLength(body.text, "utf8"));
  }
  return headers;
}

function abortReason(signal: AbortSignal | undefined): unknown {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : Object.assign(new Error("请求已取消"), { name: "AbortError" });
}

function timeoutError(timeoutMs: number): DspError {
  return new DspError({
    code: "TIMEOUT",
    message: `对方在 ${timeoutMs} 毫秒内没有返回完整的响应`,
    hint: "确认对方服务可用；可在步骤上延长 timeout 并声明 retry 与 retryOn=timeout",
    detail: { retryable: ["timeout"], timeoutMs },
  });
}

function limitError(maxBytes: number, seen: { contentLength?: number; received?: number }): DspError {
  return new DspError({
    code: "LIMIT",
    message: `响应体超过 ${maxBytes} 字节的上限`,
    hint: "让对方分页或精简返回字段；只要文件时把 out 声明为 file 并控制大小",
    detail: { maxBytes, ...seen },
  });
}

/** 对方提前断开时的错误：带上连接被重置的错误码，工具按不可达类处理（可重试类别 unavailable）。 */
function cutOff(cause?: unknown): Error {
  return Object.assign(new Error("对方在响应读完之前断开了连接", { cause }), { code: "ECONNRESET" });
}

/** 响应头：名字一律小写，多个值合并成一个（与入站适配的约定一致）。 */
function flatten(headers: IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

function isTextual(contentType: string): boolean {
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return media.startsWith("text/") || TEXTUAL_TYPES.has(media) || media.endsWith("+json") || media.endsWith("+xml");
}

/** content-type 里的 charset；写得不像一个记号时当作没写。 */
function charsetOf(contentType: string): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType);
  const charset = match?.[1]?.trim();
  return charset !== undefined && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/.test(charset) ? charset : undefined;
}

/**
 * 响应体 → OutboundResponse.body：文本类的媒体类型按声明的字符集解码成字符串（JSON 默认 UTF-8）；
 * 其余（图片、PDF、octet-stream，以及没说类型的）原样给出字节，声明成文件产物时才不会失真。
 */
function materialize(bytes: Buffer, headers: Record<string, string>): string | Uint8Array {
  const contentType = headers["content-type"] ?? "";
  if (!isTextual(contentType)) return new Uint8Array(bytes);
  const encoding = (headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding !== "" && encoding !== "identity") {
    throw new DspError({
      code: "TOOL",
      message: "对方返回了压缩的正文，本端口不解压",
      hint: "本端口已声明只要未压缩的正文；请让对方不压缩，需要原始文件时把 out 声明为 file",
    });
  }
  const charset = charsetOf(contentType) ?? "utf-8";
  let decoder: TextDecoder;
  try {
    // 严格模式：解不出来的字节报错，不悄悄换成替换字符。
    decoder = new TextDecoder(charset, { fatal: true });
  } catch {
    throw new DspError({
      code: "TOOL",
      message: `对方声明的字符集无法识别：${charset}`,
      hint: "让对方在 content-type 里声明常见的字符集，或把 out 声明为 file 取原始字节",
    });
  }
  try {
    return decoder.decode(bytes);
  } catch {
    throw new DspError({
      code: "TOOL",
      message: `对方返回的正文不是 ${charset} 能解码的文本`,
      hint: "确认对方的编码；如果是文件，把 out 声明为 file",
    });
  }
}

/** 发出请求并收回响应。时限覆盖连接、等响应头与读正文的全过程。 */
function exchange(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: RequestBody | undefined,
  limits: ExchangeLimits,
): Promise<OutboundResponse> {
  const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
  const options: RequestOptions = {
    hostname: url.hostname,
    port: url.port === "" ? undefined : Number(url.port),
    // 路径与查询串取自解析后的地址：点段已合并、非 ASCII 与空格已转义，发出去的就是白名单核对过的那条。
    path: `${url.pathname}${url.search}`,
    method,
    headers,
  };
  return new Promise<OutboundResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 收尾只做一次：清掉计时器与取消监听。disconnect 为真时断开连接：没读完的响应不能留在连接池里，下一次请求会读到它的残留。
    const finish = (run: () => void, disconnect: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      limits.signal?.removeEventListener("abort", onAbort);
      if (disconnect) req.destroy();
      run();
    };
    const fail = (error: unknown): void => finish(() => reject(error), true);
    const onAbort = (): void => fail(abortReason(limits.signal));
    const req = transport(options, (res) => {
      // 对方断开时 res 会抛出 error；这里先挂一个监听，免得非 2xx 那条分支上没有人接。
      res.on("error", () => undefined);
      const status = res.statusCode ?? 0;
      const responseHeaders = flatten(res.headers);
      // 非 2xx 不读正文：工具只看状态码，也不回显响应体；读进来白花带宽，超限还会把状态码的错误盖成 LIMIT。
      if (status < 200 || status >= 300) return finish(() => resolve({ status, headers: responseHeaders, body: "" }), true);
      // 头里就写明了超限：不读正文。
      const declared = Number(responseHeaders["content-length"]);
      if (Number.isFinite(declared) && declared > limits.maxBytes) return fail(limitError(limits.maxBytes, { contentLength: declared }));
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        // 一超限就断开，不把余下的正文读进来。
        if (size > limits.maxBytes) {
          chunks.length = 0;
          fail(limitError(limits.maxBytes, { received: size }));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        // 先在收尾之外把响应体做出来：解码失败要走的也是 fail，收尾之后再抛就没有人接了。
        let response: OutboundResponse;
        try {
          response = { status, headers: responseHeaders, body: materialize(Buffer.concat(chunks), responseHeaders) };
        } catch (error) {
          fail(error);
          return;
        }
        finish(() => resolve(response), false);
      });
      res.on("aborted", () => fail(cutOff()));
      res.on("error", (error) => fail(cutOff(error)));
      // 没等到 end 就关了：对方提前断开。
      res.on("close", () => {
        if (!settled) fail(cutOff());
      });
    });
    req.on("error", fail);
    limits.signal?.addEventListener("abort", onAbort, { once: true });
    if (limits.signal?.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => fail(timeoutError(limits.timeoutMs)), limits.timeoutMs);
    req.end(body === undefined ? undefined : Buffer.from(body.text, "utf8"));
  });
}
