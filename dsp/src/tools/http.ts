// http 工具：调用接口。契约：写操作在运行期拒绝 → 白名单 → 凭据 → 发送 → 产物。
// 凭据只经凭据端口按引用解析并放进请求头；任何错误信息、日志、事件里都不出现凭据的值。
// 不跟随重定向：3xx 一律按失败处理，由协议作者把地址改成最终地址。

import { Buffer } from "node:buffer";
import { DspError } from "../core/errors.ts";
import type { FileRef } from "../core/types.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import type { Effect, HttpMethod, OutboundRequest, OutboundResponse, ResolvedCredential } from "../platform/ports.ts";
import type { ExprFn, HttpRendered, ProductPlan } from "../protocol/plan.ts";
import {
  bodyMismatch,
  errorText,
  fail,
  isFileRef,
  isRecord,
  portContext,
  portError,
  productValue,
  stepTimeoutMs,
} from "./expr.ts";

export const httpTool: Tool = { name: "http", run: runHttp };

/** 响应体的大小上限：5MB。 */
export const HTTP_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** 存进产物库的响应体默认保留 7 天。 */
const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const METHODS: readonly string[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const MEDIA_EXTENSIONS: Record<string, string> = {
  json: "json",
  pdf: "pdf",
  png: "png",
  svg: "svg",
  csv: "csv",
  md: "md",
  html: "html",
  plain: "txt",
  xml: "xml",
  "vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "vnd.apache.parquet": "parquet",
};

async function runHttp(call: ToolCall): Promise<ToolResult> {
  const { rt } = call;
  const body = call.node.body;
  if (body.kind !== "http") fail(call, bodyMismatch(body.kind, "http"));

  const req = renderRequest(call, body.render);
  const effect: Effect = req.effect === "write" || body.effect === "write" ? "write" : "read";
  if (effect === "write" && !rt.allowWrites) {
    fail(call, {
      code: "FORBIDDEN",
      message: "写操作未获准",
      hint: '接口、MCP 与定时调用放行写步骤；调试运行要写操作时显式开（runDebug 的 allowWrites）；验收用例在激活时经写替身执行，不会真实外发（决策 D168）',
    });
  }

  const policy = rt.ports.outbound;
  const http = rt.ports.http;
  if (!policy || !http) {
    fail(call, {
      code: "TOOL",
      message: "http 能力未启用",
      hint: "部署时需要接入出站白名单（ports.outbound）与出站请求端口（ports.http）",
    });
  }
  const method = methodOf(call, req.method);
  const url = parseUrl(call, req.url);
  // 没有明确放行（返回值不合规也一样）都按拒绝处理。
  const verdict = policy.check(url, effect) as { allowed?: boolean; reason?: string } | undefined;
  if (verdict?.allowed !== true) {
    fail(call, {
      code: "FORBIDDEN",
      message: `请求地址不在出站白名单里${verdict?.reason ? `：${verdict.reason}` : ""}`,
      hint: "地址需要登记在出站白名单里",
      detail: { host: url.host, path: url.pathname },
    });
  }

  const context = portContext(call);
  const headers = await authorize(call, body.auth, cleanHeaders(call, req.headers));
  // 要把响应体存成文件而产物库没接：发请求之前就报错，免得白调一次外部接口。
  if (call.node.outs.some((item) => item.type === "file") && !rt.ports.artifacts) {
    fail(call, { code: "TOOL", message: "产物库未启用，无法存放响应体", hint: "部署时需要接入产物库端口（ports.artifacts）" });
  }
  rt.countHttpCall();
  const request: OutboundRequest = {
    method,
    url: req.url,
    headers,
    effect,
    timeoutMs: stepTimeoutMs(call),
    maxBytes: HTTP_MAX_RESPONSE_BYTES,
    context,
  };
  const requestBody = normalizeBody(call, req.body);
  if (requestBody !== undefined) request.body = requestBody;
  let response: OutboundResponse;
  try {
    response = await http.send(request);
  } catch (error) {
    // 出站端口抛错都是传输层面的失败：对方不可达、连接被重置等。
    throw portError(call, error, {
      message: "请求发送失败",
      hint: "确认对方服务可用、地址与端口正确；可在步骤上声明 retry 与 retryOn=unavailable",
      retryable: "unavailable",
    });
  }
  checkStatus(call, response.status);
  return { products: await responseProducts(call, response) };
}

/** 渲染请求；渲染结果必须是一个带 url 的对象。 */
function renderRequest(call: ToolCall, render: ExprFn): HttpRendered {
  let rendered: unknown;
  try {
    rendered = render(call.scope);
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `请求渲染失败：${errorText(error)}`, hint: "检查 request 里的表达式引用的名字；它们要在本步骤的作用域内" },
      error,
    );
  }
  if (!isRecord(rendered) || typeof rendered.url !== "string" || rendered.url === "") {
    fail(call, {
      code: "TOOL",
      message: "渲染出的请求不合法：没有 url",
      hint: "request 元素必须带 url，协议与主机要写成字面量",
    });
  }
  return rendered as unknown as HttpRendered;
}

/** 请求体：没有就是没有；有就必须是 { media, text }，media 缺省为 application/json。 */
function normalizeBody(call: ToolCall, body: unknown): { media: string; text: string } | undefined {
  if (body === undefined || body === null) return undefined;
  if (!isRecord(body) || typeof body.text !== "string") {
    fail(call, { code: "TOOL", message: "请求体不合法：需要 media 与 text", hint: "body 元素的正文写成能渲染成文本的模板" });
  }
  return { media: typeof body.media === "string" && body.media !== "" ? body.media : "application/json", text: body.text };
}

function methodOf(call: ToolCall, method: unknown): HttpMethod {
  const upper = typeof method === "string" && method !== "" ? method.trim().toUpperCase() : "GET";
  if (!METHODS.includes(upper)) {
    fail(call, { code: "TOOL", message: `不支持的请求方法 "${upper}"`, hint: "method 只能是 GET、POST、PUT、PATCH、DELETE" });
  }
  return upper as HttpMethod;
}

function parseUrl(call: ToolCall, raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    fail(call, { code: "TOOL", message: "请求地址不是合法的 URL", hint: "检查 request 的 url 与拼接进去的参数" }, error);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail(call, {
      code: "FORBIDDEN",
      message: `请求地址只支持 http 与 https，实际是 "${url.protocol}"`,
      hint: "地址需要登记在出站白名单里，且只支持 http 与 https",
      detail: { protocol: url.protocol },
    });
  }
  return url;
}

/** 清洗协议里声明的请求头：名字必须合法，值必须是单个字符串。 */
function cleanHeaders(call: ToolCall, raw: unknown): Record<string, string> {
  const headers: Record<string, string> = {};
  if (raw === undefined || raw === null) return headers;
  if (!isRecord(raw)) fail(call, { code: "TOOL", message: "渲染出的请求头不是对象", hint: "header 元素的名字要与标识符规则一致" });
  for (const [name, value] of Object.entries(raw)) {
    if (!HEADER_NAME.test(name)) {
      fail(call, { code: "TOOL", message: `请求头名 "${name}" 不合法`, hint: "请求头名只能用字母、数字与连字符" });
    }
    if (typeof value !== "string") {
      fail(call, { code: "TOOL", message: `请求头 "${name}" 的值必须是字符串`, hint: "给 header 的正文写成能渲染成文本的模板" });
    }
    if (/[\r\n\0]/.test(value)) {
      fail(call, { code: "TOOL", message: `请求头 "${name}" 的值里有换行或控制字符`, hint: "在表达式里去掉换行后再放进请求头" });
    }
    setHeader(headers, name, value);
  }
  return headers;
}

/** 同名请求头只保留一个，不区分大小写。 */
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const existing = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  headers[existing ?? name] = value;
}

/**
 * 解析凭据并放进请求头。caller: 凭据只在运行身份是调用者时可用；
 * 解析不到报 AUTH。这里产生的错误信息里只出现引用名，不出现凭据的值。
 */
async function authorize(
  call: ToolCall,
  auth: { cred: string; header?: string } | undefined,
  headers: Record<string, string>,
): Promise<Record<string, string>> {
  if (auth === undefined) return headers;
  const ref = auth.cred;
  if (ref === "none") return headers;
  if (typeof ref !== "string" || ref === "") {
    fail(call, { code: "AUTH", message: "auth 的凭据引用是空的", hint: 'cred 写凭据的引用名，例如 secret:名称、service:名称；不带凭据写 none' });
  }
  const context = portContext(call);
  if (ref.startsWith("caller:") && call.rt.principal.kind !== "caller") {
    fail(call, {
      code: "FORBIDDEN",
      message: `caller: 凭据只在运行身份是调用者时可用，当前身份不是调用者`,
      hint: "定时触发以服务负责人的身份运行，拿不到调用者的凭据；改用 secret: 或 service: 凭据",
    });
  }
  const port = call.rt.ports.credentials;
  if (!port) {
    fail(call, { code: "TOOL", message: "凭据端口未启用，无法解析凭据引用", hint: "部署时需要接入凭据端口（ports.credentials）" });
  }
  let resolved: ResolvedCredential | null;
  try {
    resolved = await port.resolve(ref, context);
  } catch (error) {
    // 不带出端口的原始错误信息，也不挂成 cause：里面可能含凭据材料。
    if (error instanceof DspError) throw error;
    fail(call, { code: "AUTH", message: `凭据引用 ${ref} 解析失败`, hint: "确认凭据服务可用，稍后重试" });
  }
  if (resolved === null || resolved === undefined) {
    fail(call, { code: "AUTH", message: `凭据引用 ${ref} 解析不到`, hint: "在平台上登记这个凭据；协议里只写引用名，不写值" });
  }
  placeCredential(call, auth.header, resolved, headers);
  return headers;
}

function placeCredential(call: ToolCall, header: string | undefined, cred: ResolvedCredential, headers: Record<string, string>): void {
  // header 指定了放置位置就放到那里（放原值）；省略时按凭据类型放默认位置。
  const target = header ?? (cred.kind === "cookie" ? "Cookie" : cred.kind === "bearer" ? "Authorization" : cred.name);
  if (!HEADER_NAME.test(target)) {
    fail(call, { code: "TOOL", message: `auth 的 header "${target}" 不合法`, hint: "请求头名只能用字母、数字与连字符" });
  }
  let value: string;
  switch (cred.kind) {
    case "cookie":
      value = header === undefined ? cookiePair(call, cred) : rawValue(call, cred);
      break;
    case "header":
      value = rawValue(call, cred);
      break;
    case "bearer":
      value = header === undefined ? `Bearer ${rawValue(call, cred)}` : rawValue(call, cred);
      break;
    default:
      fail(call, { code: "AUTH", message: "凭据端口返回的凭据类型无法识别", hint: "凭据类型只能是 cookie、header、bearer" });
  }
  if (header === undefined && cred.kind === "cookie") {
    // 已有 Cookie 头时追加，不覆盖协议里声明的其他 Cookie。
    setHeader(headers, "Cookie", mergeCookie(findHeader(headers, "Cookie"), value));
    return;
  }
  setHeader(headers, target, value);
}

/** 取凭据的值：必须是单个不含换行与控制字符的字符串。错误信息里不回显值。 */
function rawValue(call: ToolCall, cred: ResolvedCredential): string {
  const value = cred.value;
  if (typeof value !== "string" || value === "" || /[\r\n\0]/.test(value)) {
    fail(call, { code: "AUTH", message: "凭据的格式不合法，已拒绝发送", hint: "检查凭据端口登记的值：必须是非空字符串，不含换行" });
  }
  return value;
}

function cookiePair(call: ToolCall, cred: ResolvedCredential & { kind: "cookie" }): string {
  const name = cred.name;
  if (typeof name !== "string" || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
    fail(call, { code: "AUTH", message: "Cookie 的名字不合法，已拒绝发送", hint: "检查凭据端口登记的 Cookie 名" });
  }
  return `${name}=${rawValue(call, cred)}`;
}

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : headers[key];
}

function mergeCookie(existing: string | undefined, pair: string): string {
  return existing === undefined || existing === "" ? pair : `${existing}; ${pair}`;
}

/** 只有 2xx 算成功。5xx 可重试，4xx 重试也不会好，3xx 是重定向（本模块不跟随）。 */
function checkStatus(call: ToolCall, status: unknown): void {
  if (typeof status !== "number" || !Number.isFinite(status)) {
    fail(call, { code: "TOOL", message: "出站端口返回的状态码不是数字", hint: "检查出站端口的实现" });
  }
  if (status >= 500) {
    fail(call, {
      code: "TOOL",
      message: `对方服务返回 ${status}`,
      hint: "对方服务暂时不可用；可在步骤上声明 retry 与 retryOn=5xx",
      detail: { status, retryable: ["5xx"] },
    });
  }
  if (status >= 400) {
    fail(call, {
      code: "TOOL",
      message: `对方返回 ${status}`,
      hint: "检查请求地址、参数与凭据引用；这类错误重试也不会好",
      detail: { status },
    });
  }
  if (status >= 300) {
    fail(call, {
      code: "TOOL",
      message: `对方返回了重定向（${status}），本模块不跟随重定向`,
      hint: "把地址改成重定向后的最终地址，并登记到出站白名单",
      detail: { status },
    });
  }
  if (status < 200) {
    fail(call, { code: "TOOL", message: `对方返回了意外的状态码 ${status}`, hint: "只有 2xx 算成功" });
  }
}

/** 响应体 → 产物。没有声明 out 时默认 out 为 json；声明了就按类型：json、text、file、table。 */
async function responseProducts(call: ToolCall, response: OutboundResponse): Promise<Record<string, unknown>> {
  const raw = response?.body;
  if (typeof raw !== "string" && !(raw instanceof Uint8Array)) {
    fail(call, { code: "TOOL", message: "出站端口没有返回响应体", hint: "检查出站端口的实现：body 应是字符串或字节" });
  }
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  const bytes = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
  if (bytes > HTTP_MAX_RESPONSE_BYTES) {
    fail(call, {
      code: "LIMIT",
      message: `响应体有 ${bytes} 字节，超过 ${HTTP_MAX_RESPONSE_BYTES} 字节的上限`,
      hint: "让对方分页或精简返回字段；只要文件时把 out 声明为 file 并控制大小",
      detail: { bytes, maxBytes: HTTP_MAX_RESPONSE_BYTES },
    });
  }
  const outs = call.node.outs;
  if (outs.length === 0) return { out: parseJson(call, text) };
  const products: Record<string, unknown> = {};
  let parsed: unknown = undefined;
  let didParse = false;
  for (const out of outs) {
    const type = out.type ?? "json";
    if (type === "text") {
      products[out.name] = text;
    } else if (type === "file") {
      products[out.name] = await storeResponse(call, out, response, text);
    } else {
      if (!didParse) {
        parsed = parseJson(call, text);
        didParse = true;
      }
      products[out.name] = productValue(call, out.name, type, parsed);
    }
  }
  return products;
}

function parseJson(call: ToolCall, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    fail(
      call,
      {
        code: "TOOL",
        message: "对方返回的内容不是合法的 JSON",
        hint: "确认接口返回的是 JSON；如果是文本或文件，把这一步的 out 类型声明成 text 或 file",
      },
      error,
    );
  }
}

/** 把响应体存进产物库，得到 FileRef。 */
async function storeResponse(call: ToolCall, out: ProductPlan, response: OutboundResponse, text: string): Promise<FileRef> {
  const store = call.rt.ports.artifacts;
  if (!store) {
    fail(call, { code: "TOOL", message: "产物库未启用，无法存放响应体", hint: "部署时需要接入产物库端口（ports.artifacts）" });
  }
  const media = out.media ?? contentType(response.headers) ?? "application/octet-stream";
  let stored: unknown;
  try {
    stored = await store.put({
      name: `${call.stepId}.${out.name}${extensionOf(media, "bin")}`,
      media,
      content: typeof response.body === "string" ? text : response.body,
      ttlMs: ARTIFACT_TTL_MS,
    });
  } catch (error) {
    throw portError(call, error, { message: "存放响应体失败", hint: "确认产物库可用" });
  }
  if (!isFileRef(stored)) {
    fail(call, { code: "TOOL", message: "产物库没有返回文件引用", hint: "检查产物库的实现：put 应返回含 handle、name、media 的引用" });
  }
  return stored;
}

function contentType(headers: unknown): string | undefined {
  if (!isRecord(headers)) return undefined;
  const key = Object.keys(headers).find((name) => name.toLowerCase() === "content-type");
  const value = key === undefined ? undefined : headers[key];
  return typeof value === "string" && value !== "" ? value.split(";")[0]?.trim() : undefined;
}

/** 按媒体类型取扩展名；认不出时用 fallback。 */
function extensionOf(media: string, fallback: string): string {
  const subtype = media.split("/")[1]?.split(";")[0]?.trim().toLowerCase();
  const known = subtype === undefined ? undefined : MEDIA_EXTENSIONS[subtype];
  return `.${known ?? fallback}`;
}
