/**
 * 网关的类型：请求与响应是本包自己的类型，不出现任何框架的对象；依赖、平台策略、错误到状态码的映射与错误响应。
 */
import type { FileParserPort } from "../platform/ports.ts";
import { DspError } from "../core/errors.ts";
import type { DspErrorCode, Issue } from "../core/errors.ts";
import type { Caller, Product, StepMeta } from "../core/types.ts";
import type { RunEvent } from "../engine/types.ts";
import type { ArtifactStore, Authenticator, CachePort, JobStore, RateLimiter } from "../platform/ports.ts";
import type { Plan } from "../protocol/plan.ts";
import type { ServiceRecord, VersionRecord } from "../registry/types.ts";
import type { CallRecord, ExecutionTrace, Executor } from "../runtime-contract.ts";

export interface GatewayRequest {
  /** HTTP 方法，大小写不敏感。 */
  method: string;
  /** 路径，不含查询串。 */
  path: string;
  /** 查询串。同名多次出现时是数组。 */
  query: Record<string, string | string[]>;
  /** 请求头，键一律小写。 */
  headers: Record<string, string>;
  cookies: Record<string, string>;
  /** 对端的地址（http 适配器填）：判断可信反代与采信转发头用。 */
  remoteAddress?: string;
  /** POST 的 JSON 请求体。 */
  body?: unknown;
  signal?: AbortSignal;
  /** 鉴权拦截器认出的调用者（决策 D179）：给了下游直接复用，不再重复调鉴权端口；没有时下游自己调。 */
  authCaller?: Caller;
}

export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

/** 流式输出的写口：写一段正文（字符串按 UTF-8 编码），结束响应。 */
export interface StreamOut {
  write(chunk: string | Uint8Array): void;
  end(): void;
}

/** 流式响应：响应头写出后，正文由 body 陆续写并自己结束（如 SSE 的事件流），不带 Content-Length。 */
export interface StreamResponse {
  status: number;
  headers: Record<string, string>;
  body: (out: StreamOut) => void;
}

/** 网关的处理结果：缓冲好的响应，或者一条流式响应。 */
export type GatewayOutput = GatewayResponse | StreamResponse;

/** 错误体。 */
export interface GatewayErrorBody {
  error: {
    code: DspErrorCode;
    message: string;
    hint?: string;
    stepId?: string;
    path?: string;
  };
}

export interface PlatformPolicy {
  /** 是否开放匿名访问。默认关。 */
  anonymousAllowed: boolean;
  /** 匿名访问强制限流：接口没有配置限流时用它。 */
  anonymousRate?: { count: number; windowMs: number };
}

/** 枚举候选值的提供者：问语义层。返回 undefined 表示拿不到候选值。 */
export type EnumValuesProvider = (source: string) => Promise<string[] | undefined>;

/** 网关读取注册表的窄接口，Registry 满足它。 */
export interface ServiceSource {
  listServices(): Promise<ServiceRecord[]>;
  getVersion(serviceId: string, version: number): Promise<VersionRecord | undefined>;
}

/** 调用记录的接收端。监控的 Recorder 满足它。 */
export interface CallRecorderPort {
  record(rec: CallRecord): void;
}

export const HEADERS = {
  runId: "X-Dsp-Run-Id",
  elapsed: "X-Dsp-Elapsed-Ms",
  truncated: "X-Dsp-Truncated",
  cache: "X-Dsp-Cache",
  rateRemaining: "X-RateLimit-Remaining",
  retryAfter: "Retry-After",
} as const;

/** 下载路径前缀：GET /dsp/files/{handle}。 */
export const FILES_PREFIX = "/dsp/files/";
export const ANONYMOUS_ID = "anonymous";
export const JSON_MEDIA = "application/json; charset=utf-8";

/** 错误码到 HTTP 状态码的映射。 */
export const ERROR_STATUS: Readonly<Record<DspErrorCode, number>> = {
  XML_PARSE: 500,
  SCHEMA: 500,
  SEMANTIC: 500,
  EXPR: 500,
  SQL: 500,
  INPUT: 400,
  AUTH: 401,
  FORBIDDEN: 403,
  RATE: 429,
  NOT_FOUND: 404,
  CONFLICT: 409,
  TOOL: 502,
  TIMEOUT: 504,
  TRUNCATED: 422,
  LIMIT: 422,
  INTERNAL: 500,
};

export const DEFAULT_ANONYMOUS_RATE = { count: 60, windowMs: 60_000 };

/** 下载链接的默认有效期：24 小时。 */
export const DEFAULT_DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;

// ───────────── 依赖与执行请求 ─────────────

export interface GatewayOptions {
  /** 注册表（或任何能列出服务与版本的来源）。 */
  registry: ServiceSource;
  executor: Executor;
  auth: Authenticator;
  rateLimiter: RateLimiter;
  cache: CachePort;
  artifacts: ArtifactStore;
  /** 枚举候选值提供者：问语义层。 */
  enumValues?: EnumValuesProvider;
  now?: () => Date;
  runId?: () => string;
  /** 平台策略。 */
  policy: PlatformPolicy;
  /** 调用记录器（监控）。 */
  recorder?: CallRecorderPort;
  /** 异步任务（Prefer: respond-async）的保管处；不给就不支持异步调用。 */
  jobStore?: JobStore;
  /** 下载链接的默认有效期，默认 24 小时。 */
  downloadTtlMs?: number;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；下载与交付地址带上它，空串不带。 */
  basePath?: string;
  /** 文件入参：上传（POST /dsp/files）与解析。给了才启用文件入参。 */
  files?: FileInputOptions;
}

/** 文件入参的装配选项。 */
export interface FileInputOptions {
  parser: FileParserPort;
  /** 上传的文件与它的句柄保留多久，默认 1 小时。 */
  ttlMs?: number;
  /** 单个文件的上限（字节），默认 10MB。 */
  maxBytes?: number;
}

export interface RateLimit {
  count: number;
  windowMs: number;
}

/** 一次执行请求：接口与 MCP 都折算成它。 */
export interface RunSpec {
  serviceId: string;
  version: number;
  plan: Plan;
  caller: Caller;
  /** 调用方给的原始入参，尚未校验。 */
  rawInputs: Record<string, unknown>;
  trigger: "api" | "mcp" | "async" | "event";
  runId?: string;
  requestId?: string;
  signal?: AbortSignal;
  /** 执行事件回调（SSE 流式输出用）。 */
  onEvent?: (event: RunEvent) => void;
  /** 限流配置；没有就不限流。 */
  rate?: RateLimit;
  /** 限流通过后，把剩余额度写进这个响应头对象。 */
  headers?: Record<string, string>;
}

export interface RunOutcome {
  runId: string;
  elapsedMs: number;
  truncated: boolean;
  /** 命中结果缓存。 */
  cached: boolean;
  /** 校验后的入参。 */
  inputs: Record<string, unknown>;
  outputs: Record<string, Product>;
  stepMeta: Record<string, StepMeta>;
  trace: ExecutionTrace;
}

export interface RunFacts {
  steps: Record<string, StepMeta>;
  dbCalls: number;
  httpCalls: number;
}

/** 缓存里取出来的东西像不像一次运行结果。 */
export function isRunOutcome(value: unknown): value is RunOutcome {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<RunOutcome>;
  return typeof candidate.runId === "string" && typeof candidate.elapsedMs === "number" && isPlainRecord(candidate.outputs) && isPlainRecord(candidate.stepMeta);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 执行失败时带上步骤运行信息与调用次数的错误，写调用记录用。 */
export class GatewayError extends DspError {
  readonly facts: RunFacts | undefined;
  constructor(issue: Issue, facts?: RunFacts, cause?: unknown) {
    super(issue, cause === undefined ? undefined : { cause });
    this.facts = facts;
  }
}

/** 是不是本包的错误码。 */
export function isErrorCode(code: unknown): code is DspErrorCode {
  return typeof code === "string" && Object.hasOwn(ERROR_STATUS, code);
}

/** 任何抛出的东西都折算成 DspError。 */
export function toDspError(err: unknown): DspError {
  if (err instanceof DspError) return err;
  if (err instanceof Error && err.name === "AbortError") {
    return new DspError({ code: "TIMEOUT", message: "调用已取消", hint: "客户端断开了连接，或请求超过了时限" });
  }
  return new DspError(
    { code: "INTERNAL", message: `执行失败：${err instanceof Error ? err.message : String(err)}`, hint: "按运行号查看轨迹" },
    { cause: err },
  );
}

/** 把错误写成响应：状态码按错误码映射，错误体是 { error: { code, message, hint, stepId, path } }。 */
export function errorResponse(err: DspError, runId?: string, headers: Record<string, string> = {}): GatewayResponse {
  const body: GatewayErrorBody = { error: { code: err.code, message: err.message } };
  if (err.hint !== undefined) body.error.hint = err.hint;
  if (err.stepId !== undefined) body.error.stepId = err.stepId;
  if (err.path !== undefined) body.error.path = err.path;
  const all: Record<string, string> = { ...headers };
  if (runId !== undefined) all[HEADERS.runId] = runId;
  const retryAfterMs = (err.detail as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  if (err.code === "RATE" && typeof retryAfterMs === "number") {
    all[HEADERS.retryAfter] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
  }
  return {
    status: ERROR_STATUS[err.code] ?? 500,
    headers: { "Content-Type": JSON_MEDIA, ...all, "Cache-Control": "no-store" },
    body: JSON.stringify(body),
  };
}
