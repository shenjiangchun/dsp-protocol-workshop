/**
 * 模型网关客户端：按配置的线路协议调用，流式收、拼成整段文本；主模型不可用时切备用模型。
 * 三种线路（anthropic、openai-chat、openai-responses）各在自己的文件里，这里只管请求怎么发、错了怎么办。
 *
 * 零依赖，用内置 fetch。密钥只在内存里：报错与日志里不出现密钥，也不回显提示词。
 */
import { ANTHROPIC_WIRE } from "./anthropic.ts";
import { httpFailureKind, isFallbackable } from "./errors.ts";
import { OPENAI_CHAT_WIRE } from "./openai-chat.ts";
import { OPENAI_RESPONSES_WIRE } from "./openai-responses.ts";
import { ModelGatewayError } from "./types.ts";
import type { CompleteRequest, CompleteResult, MessagesClient, MessagesClientOptions, ModelProtocol } from "./types.ts";
import { Collector, readSse, withEndpoint } from "./wire.ts";
import type { Wire } from "./wire.ts";

export type {
  ChatMessage,
  CompleteRequest,
  CompleteResult,
  FallbackInfo,
  MessagesClient,
  MessagesClientOptions,
  ModelErrorKind,
  ModelProtocol,
} from "./types.ts";
export { ModelGatewayError } from "./types.ts";

const WIRES: Readonly<Record<ModelProtocol, Wire>> = {
  anthropic: ANTHROPIC_WIRE,
  "openai-chat": OPENAI_CHAT_WIRE,
  "openai-responses": OPENAI_RESPONSES_WIRE,
};

/** 某种线路的端点：地址以 /v1 或完整的端点结尾就照用，否则补全。 */
export const gatewayEndpoint = (baseUrl: string, protocol: ModelProtocol = "anthropic"): string => withEndpoint(baseUrl, WIRES[protocol].path);

/** Anthropic Messages 线路的端点。 */
export const messagesEndpoint = (baseUrl: string): string => gatewayEndpoint(baseUrl);

export function createMessagesClient(options: MessagesClientOptions): MessagesClient {
  const wire = WIRES[options.protocol ?? "anthropic"];
  const endpoint = gatewayEndpoint(options.baseUrl, options.protocol);
  const fallbackModel = options.fallbackModel === undefined || options.fallbackModel === "" ? undefined : options.fallbackModel;
  const doFetch = options.fetch ?? fetch;
  const version = options.version ?? "2023-06-01";
  const timeoutMs = options.timeoutMs ?? 180_000;
  const connectTimeoutMs = options.connectTimeoutMs;
  const idleTimeoutMs = options.idleTimeoutMs;
  const redact = (text: string): string => (options.apiKey === "" ? text : text.split(options.apiKey).join("***"));

  /** 抹掉错误文本里可能出现的密钥：网关的报错偶尔会回显请求头。 */
  const scrub = (error: ModelGatewayError): ModelGatewayError =>
    options.apiKey !== "" && error.message.includes(options.apiKey) ? new ModelGatewayError(error.kind, redact(error.message), error.status) : error;

  /** 时限/取消的说法：说明是哪一条时限到了（总时限、连接、空闲）还是调用方主动取消，方便定位长尾。 */
  const durationText = (ms: number): string => (ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} 秒` : `${ms} 毫秒`);

  /** fetch 的报错可能带着请求的细节，只留原因的种类与地址，并把密钥抹掉。 */
  const wrap = (error: unknown, label: string, signal: AbortSignal, why?: () => string | undefined, started = Date.now()): ModelGatewayError => {
    if (error instanceof ModelGatewayError) return scrub(error);
    const reason = why?.();
    if (reason !== undefined || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) || signal.aborted) {
      const elapsed = Math.round((Date.now() - started) / 1000);
      return new ModelGatewayError("timeout", `${label}：${reason ?? "超过时限或被取消"}（已等待 ${elapsed} 秒）`);
    }
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return scrub(new ModelGatewayError("network", redact(`${label}（${detail}）`)));
  };

  /** 网关回的原文（错误体、不是 SSE 的正文）：先抹掉密钥再截断，压成一行。 */
  const excerpt = (text: string, limit: number): string => redact(text).replace(/\s+/g, " ").trim().slice(0, limit);

  /** 非 2xx：状态码归类，正文作为说明带上。 */
  const httpError = async (response: Response): Promise<ModelGatewayError> => {
    let detail = "";
    try {
      detail = excerpt(await response.text(), 300);
    } catch {
      detail = "";
    }
    return new ModelGatewayError(httpFailureKind(response.status), `模型网关返回 ${response.status}${detail === "" ? "" : `：${detail}`}`, response.status);
  };

  /** 试一个模型：发请求、读应答。失败一律抛 ModelGatewayError，并标上出错前有没有向调用方吐过正文。 */
  const attempt = async (model: string, req: CompleteRequest, started: number): Promise<CompleteResult> => {
    // 每次尝试各计一次时限：否则主模型超时之后备用模型一刻也等不到
    const timeout = AbortSignal.timeout(timeoutMs);
    // 连接（等响应头）与流空闲两个可选的时限（决策 D180）：各自一个中止器，与总时限、调用方的取消并成一个 signal
    const connectCtl = connectTimeoutMs === undefined ? undefined : new AbortController();
    const idleCtl = idleTimeoutMs === undefined ? undefined : new AbortController();
    const parts: AbortSignal[] = [timeout];
    if (req.signal !== undefined) parts.push(req.signal);
    if (connectCtl !== undefined) parts.push(connectCtl.signal);
    if (idleCtl !== undefined) parts.push(idleCtl.signal);
    const signal = parts.length === 1 ? timeout : AbortSignal.any(parts);
    const collector = new Collector(req.onText, redact, req.onThinking);
    let label = "连接模型网关失败";
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    // 哪一条时限先到：总时限 / 连接（等响应头）/ 流空闲；调用方取消单独看 req.signal
    const abortReason = (): string | undefined => {
      if (req.signal?.aborted === true) return "调用方取消了这次模型调用";
      if (idleCtl?.signal.aborted === true) return `模型输出空闲超过 ${durationText(idleTimeoutMs ?? 0)}`;
      if (connectCtl?.signal.aborted === true) return `连接模型网关超过 ${durationText(connectTimeoutMs ?? 0)} 没有响应`;
      if (timeout.aborted) return `超过总时限 ${durationText(timeoutMs)}`;
      return undefined;
    };
    // 流式读取每来一块数据就把空闲表重新拨一遍
    const armIdle = (): void => {
      if (idleCtl === undefined || idleTimeoutMs === undefined) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idleCtl.abort(), idleTimeoutMs);
      idleTimer.unref();
    };
    try {
      const body = wire.body({
        model,
        messages: req.messages,
        system: req.system,
        maxTokens: req.maxTokens ?? options.maxTokens ?? 4096,
        temperature: req.temperature ?? 0.2,
        thinking: options.thinking === true || req.thinking === true,
      });
      if (connectCtl !== undefined && connectTimeoutMs !== undefined) {
        connectTimer = setTimeout(() => connectCtl.abort(), connectTimeoutMs);
        connectTimer.unref();
      }
      const response = await doFetch(endpoint, { method: "POST", headers: wire.headers(options.apiKey, version), body: JSON.stringify(body), signal });
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (!response.ok) throw await httpError(response);
      label = "读取模型输出失败";
      const type = response.headers.get("content-type") ?? "";
      armIdle();
      if (type.includes("application/json") && !type.includes("event-stream")) {
        const text = await response.text();
        let value: unknown = undefined;
        try {
          value = JSON.parse(text);
        } catch {
          throw new ModelGatewayError("protocol", `模型网关的应答不是 JSON：${excerpt(text, 200)}`);
        }
        wire.whole(collector, value);
      } else {
        const sse = await readSse(response, (data) => wire.data(collector, data), armIdle);
        // 一行 data 都没有：这不是 SSE，多半是网关前面的负载均衡吐的 HTML 错误页
        if (sse.lines === 0 && sse.body.trim() !== "") {
          throw new ModelGatewayError("protocol", `模型网关的应答不是 SSE：${excerpt(sse.body, 200)}`);
        }
      }
      return collector.result(Date.now() - started);
    } catch (error) {
      const wrapped = wrap(error, label, signal, abortReason, started);
      wrapped.emitted = collector.partial;
      throw wrapped;
    } finally {
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      if (idleTimer !== undefined) clearTimeout(idleTimer);
    }
  };

  /** 这次失败能不能切备用模型：调用方自己取消的、已经吐过正文的，都不切。 */
  const switchable = (error: ModelGatewayError, req: CompleteRequest): boolean =>
    isFallbackable(error.kind) && !error.emitted && req.signal?.aborted !== true;

  return {
    async complete(req: CompleteRequest): Promise<CompleteResult> {
      const started = Date.now();
      try {
        return await attempt(options.model, req, started);
      } catch (error) {
        if (fallbackModel === undefined || !(error instanceof ModelGatewayError) || !switchable(error, req)) throw error;
        // 只切这一次：备用模型再失败，就把它的错原样抛出去
        options.onFallback?.({ kind: error.kind, status: error.status, model: fallbackModel });
        return attempt(fallbackModel, req, started);
      }
    },
  };
}
