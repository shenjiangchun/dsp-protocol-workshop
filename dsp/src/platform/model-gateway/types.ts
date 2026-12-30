/**
 * 模型网关客户端的公共类型：调用方只认这些，不关心底下走的是哪一种线路协议。
 *
 * 调用的形状（ChatMessage、CompleteRequest、CompleteResult、MessagesClient 等）声明在端口契约 ../ports.ts 里，
 * 协议平台实现只引用那一份；这里再导出，并放只有实现方才关心的东西：线路协议名、客户端选项、失败对象。
 */
import type { ChatMessage, CompleteRequest, CompleteResult, FallbackInfo, ModelErrorKind, ModelGatewayFailure, MessagesClient } from "../ports.ts";

export type { ChatMessage, CompleteRequest, CompleteResult, FallbackInfo, MessagesClient };
export type { ModelErrorKind };

/** 线路协议：平台网关支持的三种。 */
export type ModelProtocol = "anthropic" | "openai-chat" | "openai-responses";

/** 三种线路协议，顺序就是文档里的顺序。 */
export const MODEL_PROTOCOLS: readonly ModelProtocol[] = ["anthropic", "openai-chat", "openai-responses"];

export interface MessagesClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 线路协议，默认 anthropic。 */
  protocol?: ModelProtocol;
  /**
   * 备用模型。主模型遇到提供方不可用类失败（网络、超时、HTTP 429、5xx）时切过去，
   * 每次调用最多切一次；鉴权、请求错误这类 4xx 换哪个模型都一样，不切。
   */
  fallbackModel?: string;
  /** anthropic 线路的协议版本头，默认 2023-06-01；其余线路不用。 */
  version?: string;
  /** 一次尝试从发出到收完的时限；切到备用模型那一段自己再计一次。不给默认 180 秒。 */
  timeoutMs?: number;
  /** 等模型网关响应头（连接）的时限（决策 D180）；不给不单独限制（受总时限约束）。 */
  connectTimeoutMs?: number;
  /** 流式读取时两次数据之间的最长空闲（决策 D180）；不给不单独限制（受总时限约束）。 */
  idleTimeoutMs?: number;
  /** 默认的输出 token 上限。 */
  maxTokens?: number;
  /**
   * 是否保留模型的思考。思考的 token 也算在输出上限里，单轮生成默认关，
   * 否则提示词一长就会出现「预算全花在思考上、正文为空」。只有 anthropic 线路认它。
   */
  thinking?: boolean;
  /** 真的切到备用模型时回调。 */
  onFallback?: (info: FallbackInfo) => void;
  fetch?: typeof fetch;
}

/**
 * 失败的种类见 ../ports.ts 的 ModelErrorKind：网络、超时、unavailable 是提供方不可用，配了备用模型就切；其余不切。
 * 归类规则集中在 errors.ts。
 */
export class ModelGatewayError extends Error implements ModelGatewayFailure {
  readonly kind: ModelErrorKind;
  readonly status?: number;
  /** 出错前已经向调用方吐出过正文（onText）。这时不能再切备用模型，否则调用方会收到重复的半截文本。 */
  emitted = false;

  constructor(kind: ModelErrorKind, message: string, status?: number) {
    super(message);
    this.name = "ModelGatewayError";
    this.kind = kind;
    this.status = status;
  }
}
