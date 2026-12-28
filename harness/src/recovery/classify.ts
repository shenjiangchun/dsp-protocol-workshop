// 失败分类：一次模型调用失败之后，该不该原样重试、该不该换模型。
// Piora 只回答“模型是否不可用”一个问题；这里分得细一些，因为处置不同：
// 原样重试、换模型继续、压缩上下文、还是直接失败并报告。
// 规则按顺序匹配，先命中先得。网关自有的错误形状通过 createFailureClassifier 追加在最前面。

export type FailureKind =
  /** 调用方主动取消。 */
  | "aborted"
  /** 上下文超出模型窗口：要压缩或裁剪，换模型通常无济于事。 */
  | "context_overflow"
  /** 内容安全拦截。 */
  | "content_filter"
  /** 请求本身有问题：参数、工具定义、不支持的输入。 */
  | "invalid_request"
  /** 密钥或权限：换一个提供方可能就好了。 */
  | "auth"
  /** 限流、过载：等一等再试。 */
  | "rate_limited"
  /** 额度或余额用完：这个提供方上重试没有意义。 */
  | "quota_exhausted"
  /** 模型不存在、已下线、未开通。 */
  | "model_missing"
  /** 服务端错误。 */
  | "server_error"
  /** 首个事件超时、空闲超时。 */
  | "timeout"
  /** 流被对方中途断开。 */
  | "stream_interrupted"
  /** 网络错误。 */
  | "transport"
  /** 认不出来的错误：保守处置，不重试也不换模型。 */
  | "unknown";

export interface FailureClass {
  kind: FailureKind;
  /** 同一请求原样重试有意义。 */
  retryable: boolean;
  /** 换一个模型或提供方有意义。 */
  fallback: boolean;
}

type Disposition = Omit<FailureClass, "kind">;

const DISPOSITION: Readonly<Record<FailureKind, Disposition>> = {
  aborted: { retryable: false, fallback: false },
  context_overflow: { retryable: false, fallback: false },
  content_filter: { retryable: false, fallback: false },
  invalid_request: { retryable: false, fallback: false },
  auth: { retryable: false, fallback: true },
  rate_limited: { retryable: true, fallback: true },
  quota_exhausted: { retryable: false, fallback: true },
  model_missing: { retryable: false, fallback: true },
  server_error: { retryable: true, fallback: true },
  timeout: { retryable: true, fallback: true },
  stream_interrupted: { retryable: true, fallback: true },
  transport: { retryable: true, fallback: true },
  unknown: { retryable: false, fallback: false },
};

// 顺序有意义：
// - 超时与断流排在取消之前，因为“因超时而中止”是超时，不是取消；
// - 鉴权排在请求无效之前，因为“invalid api key”是鉴权问题；
// - 服务端错误排在模型缺失之前，因为“temporarily unavailable”应当可重试。
/** 全部失败种类。扩展宿主验签时用它核对规则声明的种类。 */
export const FAILURE_KINDS: readonly FailureKind[] = Object.keys(DISPOSITION) as FailureKind[];

const RULES: ReadonlyArray<readonly [FailureKind, RegExp]> = [
  [
    "context_overflow",
    /context.{0,25}(length|window|limit|overflow|exceed)|too many tokens|exceeds?.{0,30}(context|token|limit)|maximum context|prompt is too long|token limit|上下文.{0,10}(超|过长)|超出.{0,10}(上下文|长度)/i,
  ],
  [
    "content_filter",
    /content.{0,20}(filter|policy|management)|safety|risk.?control|blocked by|policy violation|敏感|违规|风控|内容安全/i,
  ],
  [
    "stream_interrupted",
    /stream was interrupted|closed the stream before finishing|premature (close|eof)|socket hang up|other side closed|ended silently|stream ended before|流.{0,6}(中断|断开)/i,
  ],
  [
    "timeout",
    /timed? ?out|timeout|etimedout|no response data within|stopped sending data|deadline exceeded|超时/i,
  ],
  ["aborted", /\babort(?:ed|ing|ion)?\b|cancel(?:led|ed|ing)?\b|stopped before completion|取消/i],
  [
    "auth",
    /\b(401|403)\b|unauthori[sz]ed|forbidden|authentication|invalid.{0,10}api.?key|no api key|incorrect api key|token.{0,10}(expired|invalid)|permission denied|access denied|鉴权|认证失败|无权/i,
  ],
  [
    "quota_exhausted",
    /\b402\b|insufficient.{0,20}(credit|balance|fund|quota)|credit balance|billing|quota (exceeded|exhausted)|exceeded your current quota|out of credits|余额不足|额度(不足|已用完|耗尽)/i,
  ],
  [
    "rate_limited",
    /\b(408|429)\b|rate.?limit|too many requests|overload|at capacity|capacity|throttl|限流|请求过于频繁/i,
  ],
  [
    "server_error",
    /\b5\d\d\b|service unavailable|temporarily unavailable|internal (server )?error|bad gateway|gateway timeout|upstream connect error|服务不可用/i,
  ],
  [
    "model_missing",
    /\b404\b|model.{0,60}(not found|does not exist|not available|not supported|decommissioned|deprecated|unknown)|invalid.{0,10}model|no model selected|does not have access to it|模型.{0,20}(不可用|不存在|未开通|已下线)/i,
  ],
  [
    "invalid_request",
    /invalid.{0,25}(schema|tool|parameter|argument|request|image|url|value|format)|unsupported.{0,25}(image|tool|parameter|modalit|value)|bad request|malformed|unexpected (keyword|token|character)|is not of type|validation (failed|error)|\b(400|422)\b/i,
  ],
  [
    "transport",
    /fetch failed|network error|connection (error|reset|refused|closed|failed)|econnreset|econnrefused|enotfound|eai_again|epipe|ehostunreach|enetunreach|getaddrinfo|network is unreachable|certificate|self signed|tls handshake/i,
  ],
];

export interface FailureRule {
  kind: FailureKind;
  /** 按文字匹配，或者拿到原始错误对象自行判断。 */
  test: RegExp | ((error: unknown, text: string) => boolean);
}

export type FailureClassifier = (error: unknown) => FailureClass;

/**
 * 生成一个分类器。custom 排在缺省规则之前：网关如果有自己的错误码或文字，写在这里，
 * 不必改动缺省规则。启动时生成一次、处处复用。
 */
export function createFailureClassifier(custom: readonly FailureRule[] = []): FailureClassifier {
  return (error: unknown): FailureClass => {
    const text = failureText(error);
    for (const rule of custom) {
      if (rule.test instanceof RegExp ? rule.test.test(text) : rule.test(error, text)) return { kind: rule.kind, ...DISPOSITION[rule.kind] };
    }
    if (stopReasonOf(error) === "aborted") return { kind: "aborted", ...DISPOSITION.aborted };
    for (const [kind, pattern] of RULES) {
      if (pattern.test(text)) return { kind, ...DISPOSITION[kind] };
    }
    const kind = kindFromStatus(statusOf(error));
    return { kind, ...DISPOSITION[kind] };
  };
}

/** 缺省分类器。 */
export const classifyFailure: FailureClassifier = createFailureClassifier();

/** 换一个模型或提供方是否可能成功。与 Piora 的 isModelUnavailable 同义。 */
export function shouldFallback(error: unknown): boolean {
  return classifyFailure(error).fallback;
}

/** 一条失败的人读文字：助手消息的错误说明、Error 的 message，或者字符串本身。写进账本用这个。 */
export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object") {
    const record = error as { errorMessage?: unknown; message?: unknown };
    if (typeof record.errorMessage === "string") return record.errorMessage;
    if (typeof record.message === "string") return record.message;
  }
  return String(error);
}

/** 把错误（包括 cause 链、状态码、错误码、助手消息的错误说明）拉平成一行文字，供规则匹配。 */
export function failureText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 4; depth += 1) {
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (typeof current !== "object") {
      parts.push(String(current));
      break;
    }
    const record = current as Record<string, unknown>;
    const label = [record.name, record.code, record.status ?? record.statusCode]
      .filter((item): item is string | number => (typeof item === "string" && item.length > 0 && item !== "Error") || typeof item === "number")
      .join(" ");
    const message = record.errorMessage ?? record.message;
    const body = typeof message === "string" ? message : "";
    parts.push(label ? `${label}: ${body}` : body);
    if (record.cause === current) break;
    current = record.cause;
  }
  return parts.filter((part) => part.trim().length > 0).join(" ← caused by: ");
}

function stopReasonOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; typeof current === "object" && current !== null && depth < 4; depth += 1) {
    const record = current as { stopReason?: unknown; cause?: unknown };
    if (typeof record.stopReason === "string") return record.stopReason;
    current = record.cause;
  }
  return undefined;
}

function statusOf(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; typeof current === "object" && current !== null && depth < 4; depth += 1) {
    const record = current as { status?: unknown; statusCode?: unknown; cause?: unknown };
    const status = record.status ?? record.statusCode;
    if (typeof status === "number") return status;
    current = record.cause;
  }
  return undefined;
}

/** 文字规则都没命中时，按 HTTP 状态码分类。 */
function kindFromStatus(status: number | undefined): FailureKind {
  if (status === undefined) return "unknown";
  if (status === 408 || status === 429) return "rate_limited";
  if (status === 402) return "quota_exhausted";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "model_missing";
  if (status === 400 || status === 422) return "invalid_request";
  if (status >= 500) return "server_error";
  return "unknown";
}
