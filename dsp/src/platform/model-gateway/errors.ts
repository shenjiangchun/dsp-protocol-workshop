/**
 * 失败怎么归类、什么时候切备用模型：规则都收在这一个文件里。
 * 平台网关的原始错误体以后对上了，只改这里的表，客户端与各线路都不用动。
 *
 * 有状态码时状态码说了算；没有状态码（网关在流里报错，HTTP 已经是 200）才看消息里的关键词。
 */
import type { ModelErrorKind } from "./types.ts";

/** 这些种类算提供方不可用：换备用模型有可能成功。 */
export const FALLBACK_KINDS: ReadonlySet<ModelErrorKind> = new Set<ModelErrorKind>(["network", "timeout", "unavailable"]);

/** HTTP 失败：408 超时、429 限流、5xx 是提供方不可用；鉴权、请求错误等 4xx 不是。 */
export function httpFailureKind(status: number): "unavailable" | "http" {
  return status === 408 || status === 429 || status >= 500 ? "unavailable" : "http";
}

/**
 * 没有状态码可看时，消息里带这些词算提供方不可用：
 * anthropic 的 overloaded_error、rate_limit_error，OpenAI 的 server_error、rate_limit_exceeded，以及网关自己的说法。
 */
const UNAVAILABLE_WORDS =
  /overload|rate.?limit|too many requests|server.?error|internal error|unavailable|timed? ?out|bad gateway|gateway time|upstream|限流|过载|繁忙|负载过高|不可用|稍后.{0,4}(试|重试)|超时/i;

/** 鉴权与请求本身的错：换哪个模型都一样。消息里两类词都有时以它为准。 */
const REQUEST_WORDS =
  /api.?key|authenticat|unauthori[sz]ed|permission|forbidden|invalid.?request|bad request|not found|does not exist|context.?length|malformed|unsupported|密钥|鉴权|未授权|权限|参数(有误|错误)|不存在/i;

/** 流里报的错没有状态码：按消息归类；对不上就当应答格式不对。 */
export function streamFailureKind(detail: string): "unavailable" | "protocol" {
  return UNAVAILABLE_WORDS.test(detail) && !REQUEST_WORDS.test(detail) ? "unavailable" : "protocol";
}

/** 这次失败该不该切备用模型。 */
export const isFallbackable = (kind: ModelErrorKind): boolean => FALLBACK_KINDS.has(kind);
