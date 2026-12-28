/**
 * 大模型端口（LlmPort）的真实实现：建在模型网关客户端上，给协议里的 llm 步骤用。
 *
 * - 协议里 prompt 的 model 写的是别名；别名表把别名翻成一条线路（客户端里带着模型、线路协议与可选的备用模型）。没写就用默认线路。
 * - 提示词作为一条 user 消息发出；步骤上声明的 maxTokens 原样传下去，没声明用线路的默认值。
 * - 失败折算成 DspError：超时是 TIMEOUT（可按 retryOn=timeout 重试），限流、过载、连不上、网关 5xx 标成 unavailable；
 *   信息里只有失败种类与状态码，不带提示词（提示词里渲染进了数据行）。
 * - 输出被 token 上限截断时报 LIMIT，不把半截话当结果交给下游。
 */
import { DspError } from "../../core/errors.ts";
import type { JsonValue } from "../../core/types.ts";
import type { LlmPort, LlmRequest, LlmResult } from "../ports.ts";
import type { MessagesClient } from "./types.ts";
import { ModelGatewayError } from "./types.ts";

/** 一条线路：一个网关客户端，加上没在协议里声明时用的参数。 */
export interface LlmRoute {
  client: MessagesClient;
  /** 协议没写 maxTokens 时的输出上限；再没写用客户端的默认值。 */
  maxTokens?: number;
  temperature?: number;
}

export interface GatewayLlmPortOptions {
  /** 协议没写 model 时走的线路。 */
  default: LlmRoute;
  /** 模型别名 → 线路。 */
  routes?: Readonly<Record<string, LlmRoute>>;
}

/** 失败种类 → 重试类别。没有列出的种类（鉴权、请求错误、应答格式不对、空内容）换一次还是一样，不重试。 */
const RETRY_CATEGORY: Readonly<Partial<Record<ModelGatewayError["kind"], string>>> = {
  network: "unavailable",
  unavailable: "unavailable",
};

function toDspError(err: ModelGatewayError): DspError {
  const status = err.status === undefined ? "" : `（HTTP ${err.status}）`;
  if (err.kind === "timeout") {
    return new DspError({ code: "TIMEOUT", message: `大模型在时限内没有返回${status}`, hint: "在步骤上延长 timeout 并声明 retry 与 retryOn=timeout，或换一个更快的模型别名", detail: { retryable: ["timeout"] } }, { cause: err });
  }
  const category = RETRY_CATEGORY[err.kind];
  const message: Record<ModelGatewayError["kind"], string> = {
    network: "连不上模型网关",
    unavailable: `模型网关暂时不可用${status}`,
    timeout: "",
    http: `模型网关返回了错误${status}`,
    protocol: "模型网关的响应格式不对",
    empty: "模型返回了空内容",
  };
  const hint: Record<ModelGatewayError["kind"], string> = {
    network: "检查模型网关的地址与网络；可在步骤上声明 retry 与 retryOn=unavailable",
    unavailable: "限流或过载：稍后重试；可在步骤上声明 retry 与 retryOn=unavailable，或配一个带备用模型的别名",
    timeout: "",
    http: "检查模型名与密钥是否有权限；网关日志里有详情",
    protocol: "检查这个别名的线路协议（anthropic、openai-chat、openai-responses）与网关是否一致",
    empty: "把要求说得更具体一点，或重试",
  };
  const detail: Record<string, JsonValue> = { kind: err.kind };
  if (category !== undefined) detail.retryable = [category];
  if (err.status !== undefined) detail.status = err.status;
  return new DspError({ code: "TOOL", message: message[err.kind], hint: hint[err.kind], detail }, { cause: err });
}

export function createGatewayLlmPort(options: GatewayLlmPortOptions): LlmPort {
  return {
    isAvailable: () => true,
    async complete(req: LlmRequest): Promise<LlmResult> {
      const route = req.model === undefined ? options.default : options.routes?.[req.model];
      if (route === undefined) {
        throw new DspError({
          code: "TOOL",
          message: `模型别名「${req.model}」没有登记`,
          hint: "在装配时的模型别名表里登记它，或删掉 prompt 上的 model 用默认线路",
          detail: { model: req.model ?? "" },
        });
      }
      const maxTokens = req.maxTokens ?? route.maxTokens;
      let result;
      try {
        result = await route.client.complete({
          messages: [{ role: "user", content: req.prompt }],
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(route.temperature === undefined ? {} : { temperature: route.temperature }),
          signal: req.context.signal,
        });
      } catch (err) {
        if (err instanceof DspError) throw err;
        if (err instanceof ModelGatewayError) throw toDspError(err);
        // 运行被取消：原样交回，引擎按取消处理
        if (req.context.signal.aborted) throw err;
        throw new DspError({ code: "TOOL", message: "大模型调用失败", hint: "稍后重试；反复出现就检查模型网关" }, { cause: err });
      }
      if (result.stopReason === "max_tokens") {
        throw new DspError({
          code: "LIMIT",
          message: `模型的输出被 token 上限截断（${String(maxTokens ?? "默认")}）`,
          hint: "在 prompt 上调大 maxTokens，或让输出更短",
          detail: { stopReason: "max_tokens", tokensOut: result.tokensOut },
        });
      }
      return { text: result.text, tokensIn: result.tokensIn, tokensOut: result.tokensOut };
    },
  };
}
