/**
 * 三种线路共用的部分：收集器、SSE 读取、取值的小函数、流里报错。
 * 每种线路只管两件事：把请求写成自己协议的样子，把自己的应答写进收集器；
 * 请求怎么发、错了怎么办、要不要切备用模型，都在 client.ts。
 */
import { streamFailureKind } from "./errors.ts";
import { ModelGatewayError } from "./types.ts";
import type { ChatMessage, CompleteResult } from "./types.ts";

export type RecordOf = Record<string, unknown>;

/** 抹掉文本里的密钥；由客户端给，各线路报错时先抹再截断，免得密钥被截断截掉一半又漏出来。 */
export type Redact = (text: string) => string;

export const isRecord = (value: unknown): value is RecordOf => typeof value === "object" && value !== null && !Array.isArray(value);
export const field = (value: unknown, key: string): unknown => (isRecord(value) ? value[key] : undefined);
export const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** 把网关的错误对象说成一句话（type、code、message 里是字符串的），不带任何请求内容。 */
export const describeError = (error: unknown, redact: Redact): string => {
  if (typeof error === "string") return redact(error).slice(0, 300);
  if (isRecord(error)) {
    const parts = ["type", "code", "message"].map((key) => field(error, key)).filter((part): part is string => typeof part === "string" && part !== "");
    if (parts.length > 0) return redact(parts.join("：")).slice(0, 300);
  }
  return redact(JSON.stringify(error) ?? "").slice(0, 300);
};

/** 把一路事件收成一段结果。线路解析器只往这里写，取值一律先验类型。 */
export class Collector {
  text = "";
  /** 推理过程（决策 D166）：与正文分开收集，不进 text、不参与下游的协议解析。 */
  thinking = "";
  stopReason = "";
  model?: string;
  tokensIn = 0;
  tokensOut = 0;
  /** 收到了收尾事件（message_stop、[DONE]、response.completed 等）。 */
  stopped = false;
  private readonly onText: ((delta: string) => void) | undefined;
  private readonly onThinking: ((delta: string) => void) | undefined;
  /** 抹掉密钥：线路报错时用它。 */
  readonly redact: Redact;

  constructor(onText?: (delta: string) => void, redact: Redact = (text) => text, onThinking?: (delta: string) => void) {
    this.onText = onText;
    this.redact = redact;
    this.onThinking = onThinking;
  }

  /** 网关在流里报错：HTTP 已经是 200，没有状态码，只能按消息归类。 */
  errorOf(error: unknown): ModelGatewayError {
    const detail = describeError(error, this.redact);
    return new ModelGatewayError(streamFailureKind(detail), `模型网关在流里报错：${detail}`);
  }

  /** 应答体是个错误体（HTTP 200 却包着错误，或失败的 response）：拦下。三种线路里成功的应答都没有顶层 error。 */
  throwIfErrorBody(value: RecordOf): void {
    if (value.error !== undefined) throw this.errorOf(value.error);
    if (value.type === "error") throw this.errorOf(field(value, "error") ?? value);
  }

  /** 已经向调用方吐出过正文。 */
  get partial(): boolean {
    return this.onText !== undefined && this.text !== "";
  }

  addText(delta: string): void {
    this.text += delta;
    this.onText?.(delta);
  }

  addThinking(delta: string): void {
    this.thinking += delta;
    this.onThinking?.(delta);
  }

  /** 收成返回值；正文是空的就抛错。 */
  result(elapsedMs: number): CompleteResult {
    const result: CompleteResult = { text: this.text, stopReason: this.stopReason, tokensIn: this.tokensIn, tokensOut: this.tokensOut, elapsedMs };
    if (this.model !== undefined) result.model = this.model;
    if (this.thinking !== "") result.thinking = this.thinking;
    if (this.text.trim() === "") {
      const budget = this.stopReason === "max_tokens" ? "；输出在上限处被截断，多半是思考把预算用完了" : "";
      const cut = this.stopped ? "" : "；应答没有收尾，多半是连接提前断了";
      throw new ModelGatewayError("empty", `模型没有返回正文${budget}${cut}`);
    }
    return result;
  }
}

/** 一次请求里各线路都用得上的输入，默认值已经填好。 */
export interface WireInput {
  model: string;
  messages: ChatMessage[];
  system?: string;
  maxTokens: number;
  temperature: number;
  thinking: boolean;
}

/** 一种线路协议。 */
export interface Wire {
  /** 挂在地址后面的路径。 */
  readonly path: string;
  /** 请求头；鉴权随线路不同。 */
  headers(apiKey: string, version: string): Record<string, string>;
  body(input: WireInput): RecordOf;
  /** 流里的一行 data：[DONE] 这类收尾标记，或一段 JSON。 */
  data(collector: Collector, data: string): void;
  /** 非流式的一次性应答。 */
  whole(collector: Collector, value: unknown): void;
}

/**
 * 流里的一行 data 交给线路的事件解析器。中转偶尔夹一行不是 JSON 的内容，跳过；
 * 解析器自己抛的 ModelGatewayError（网关在流里报错）原样往外传。
 */
export const feed =
  (onEvent: (collector: Collector, value: unknown) => void) =>
  (collector: Collector, data: string): void => {
    if (data === "") return;
    if (data === "[DONE]") {
      collector.stopped = true;
      return;
    }
    onEvent(collector, parseJson(data));
  };

/** 流里的一行按 JSON 解；解不出来就当空的。 */
const parseJson = (data: string): unknown => {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
};

/** 端点：地址以 /v1 或完整的端点结尾就照用，否则补全。 */
export const withEndpoint = (baseUrl: string, path: string): string => {
  const base = baseUrl.replace(/\/+$/, "");
  if (/\/v1$/.test(base)) return `${base}${path.slice("/v1".length)}`;
  return base.endsWith(path) ? base : `${base}${path}`;
};

/** 读完一段 SSE 的结果：给了几行 data；一行都没有时带上收到的正文（先不截断，由客户端抹掉密钥再说），用来说明原因。 */
export interface SseResult {
  lines: number;
  body: string;
}

/** 逐行读 SSE，只看 data 行；event 行与注释行不看。onChunk 每收到一块数据调一次（客户端拿它重置流空闲时限，D180）。 */
export async function readSse(response: Response, onData: (data: string) => void, onChunk?: () => void): Promise<SseResult> {
  if (response.body === null) throw new ModelGatewayError("protocol", "模型网关没有返回正文");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let lines = 0;
  let body = "";
  const emit = (text: string): void => {
    if (!text.startsWith("data:")) return;
    lines += 1;
    onData(text.slice(5).trim());
  };
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    onChunk?.();
    const piece = decoder.decode(chunk.value, { stream: true });
    pending += piece;
    // 还没见到 data 行时把正文留着：万一整段都不是 SSE，要拿它说明原因
    if (lines === 0) body = (body + piece).slice(0, 65_536);
    let cut = pending.indexOf("\n");
    while (cut >= 0) {
      emit(pending.slice(0, cut).replace(/\r$/, ""));
      pending = pending.slice(cut + 1);
      cut = pending.indexOf("\n");
    }
  }
  emit(pending.replace(/\r$/, ""));
  return { lines, body };
}
