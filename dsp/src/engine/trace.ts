// 轨迹：每次运行一条，供调用记录、调试界面与排错使用。
//
// 轨迹里只有标识、计数、状态与错误：不含任何产物的原始行，不含主体的凭据
// （调用者只留 id、角色与是否管理员；定时触发只留负责人 id）。
// 调试模式下额外保留每个表格步骤的前 100 行样本（RunTrace.samples），不调试时没有这个字段。
// 本文件是引擎里最底层的一块，不依赖引擎的其他文件：除了轨迹，还放着共用的错误工具（带位置的错误、
// 任意错误的归一、重试类别的判定）、运行结局的判定、步骤运行信息的记录与合计。

import { DspError } from "../core/errors.ts";
import type { DspErrorCode, Issue } from "../core/errors.ts";
import type { JsonValue, Principal, StepMeta, Trigger } from "../core/types.ts";
import type { PlanStep } from "../protocol/plan.ts";
import type { ErrorShape, RunEvent } from "./types.ts";

/** 出错的位置：相关步骤与协议里的路径。 */
export interface Where {
  stepId?: string;
  path?: string;
}

/** 根控制器被中止的原因：外部取消信号，或整次运行的总超时。 */
export type AbortCause = "signal" | "timeout";

export type RunStatus = "ok" | "error" | "cancelled";

/** 轨迹里的主体标识。没有凭据。 */
export type TracePrincipal =
  | { kind: "caller"; id: string; roles: string[]; isAdmin: boolean }
  | { kind: "owner"; id: string };

/** 运行错误：错误码、说明、提示、步骤、路径。 */
export interface TraceError extends ErrorShape {
  stepId?: string;
}

export interface RunTrace {
  runId: string;
  /** 服务标识。 */
  protocolId: string;
  trigger: Trigger;
  /** 主体标识：调用者 id 或负责人 id，不含凭据。 */
  principal: TracePrincipal;
  status: RunStatus;
  /** 开始与结束时间（ISO 字符串）。 */
  startedAt: string;
  endedAt: string;
  elapsedMs: number;
  /** 每个步骤的运行信息，按步骤名。循环里的步骤是各轮的合计。 */
  steps: Record<string, StepMeta>;
  dbCalls: number;
  httpCalls: number;
  error?: TraceError;
  /** 仅调试模式：每个表格步骤的前 100 行样本。 */
  samples?: Record<string, Record<string, unknown>[]>;
}

export interface TraceInput {
  runId: string;
  protocolId: string;
  trigger: Trigger;
  principal: Principal;
  status: RunStatus;
  startedAt: Date;
  endedAt: Date;
  elapsedMs: number;
  steps: ReadonlyMap<string, StepMeta>;
  dbCalls: number;
  httpCalls: number;
  error?: TraceError;
  samples: Readonly<Record<string, Record<string, unknown>[]>>;
  debug: boolean;
}

/** 由运行信息组装轨迹。调试模式下带样本，否则没有 samples 字段。 */
export function buildTrace(input: TraceInput): RunTrace {
  const trace: RunTrace = {
    runId: input.runId,
    protocolId: input.protocolId,
    trigger: input.trigger,
    principal: principalIdentity(input.principal),
    status: input.status,
    startedAt: input.startedAt.toISOString(),
    endedAt: input.endedAt.toISOString(),
    elapsedMs: input.elapsedMs,
    steps: Object.fromEntries(input.steps),
    dbCalls: input.dbCalls,
    httpCalls: input.httpCalls,
  };
  if (input.error !== undefined) trace.error = input.error;
  if (input.debug && Object.keys(input.samples).length > 0) trace.samples = { ...input.samples };
  return trace;
}

/**
 * 运行的结局。步骤失败优先（status 为 error，错误带步骤）；其次是整次运行的总超时
 * （按取消处理，但带 TIMEOUT 错误）；再次是外部取消；都没有就是 ok。
 */
export function outcomeOf(
  failure: DspError | undefined,
  aborted: boolean,
  cause: AbortCause | undefined,
  totalMs: number,
): { status: RunStatus; error?: TraceError } {
  if (failure !== undefined) {
    const error: TraceError = { ...toErrorShape(failure) };
    if (failure.stepId !== undefined) error.stepId = failure.stepId;
    return { status: "error", error };
  }
  if (cause === "timeout") {
    return {
      status: "cancelled",
      error: { code: "TIMEOUT", message: `整次运行超过时限 ${totalMs} 毫秒`, hint: "减少步骤数、缩小每一步的取数量，或把计算下推到数据源" },
    };
  }
  return { status: aborted ? "cancelled" : "ok" };
}

/** 主体的标识信息。只取 id、角色与是否管理员（或负责人 id），绝不带凭据。 */
export function principalIdentity(principal: Principal): TracePrincipal {
  if (principal.kind === "caller") {
    return { kind: "caller", id: principal.caller.id, roles: [...principal.caller.roles], isAdmin: principal.caller.isAdmin };
  }
  return { kind: "owner", id: principal.ownerId };
}

// ───────────── 步骤的运行信息 ─────────────

/** 运行信息与事件的落点。一次运行的共享状态满足这个形状。 */
export interface StepSink {
  emit(event: RunEvent): void;
  now(): Date;
  /** 仅调试模式会写入。 */
  samples: Record<string, Record<string, unknown>[]>;
}

/** 记下一个步骤的运行信息并发 step.end。调试模式下带样本（表格产物的前 100 行）。 */
export function recordStepEnd(
  sink: StepSink,
  metas: Map<string, StepMeta>,
  node: PlanStep,
  meta: StepMeta,
  sample?: Record<string, unknown>[],
): void {
  metas.set(node.id, meta);
  const at = sink.now().getTime();
  if (sample === undefined) sink.emit({ type: "step.end", stepId: node.id, tool: node.tool, meta, at });
  else {
    sink.samples[node.id] = sample;
    sink.emit({ type: "step.end", stepId: node.id, tool: node.tool, meta, at, sample });
  }
}

/** 循环里的步骤在各轮的运行信息合计：状态取最差的，行数、耗时、尝试次数累加，截断取或。 */
export function aggregateMetas(metas: readonly StepMeta[]): StepMeta {
  return {
    status: metas.some((m) => m.status === "failed") ? "failed" : metas.some((m) => m.status === "skipped") ? "skipped" : "ok",
    rows: metas.every((m) => m.rows !== null) ? metas.reduce((sum, m) => sum + (m.rows ?? 0), 0) : null,
    truncated: metas.some((m) => m.truncated),
    elapsedMs: metas.reduce((sum, m) => sum + m.elapsedMs, 0),
    attempts: metas.reduce((sum, m) => sum + m.attempts, 0),
  };
}

// ───────────── 错误工具 ─────────────

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/** 造一个带位置的错误。提示、步骤、路径、诊断只在有值时写进去。 */
export function dspError(code: DspErrorCode, message: string, hint?: string, where: Where = {}, detail?: JsonValue): DspError {
  const issue: Issue = { code, message };
  if (hint !== undefined) issue.hint = hint;
  if (where.stepId !== undefined) issue.stepId = where.stepId;
  if (where.path !== undefined) issue.path = where.path;
  if (detail !== undefined) issue.detail = detail;
  return new DspError(issue);
}

/** 错误里缺步骤或路径时补上。 */
function locate(issue: Issue, where: Where): Issue {
  if (issue.stepId === undefined && where.stepId !== undefined) issue.stepId = where.stepId;
  if (issue.path === undefined && where.path !== undefined) issue.path = where.path;
  return issue;
}

/**
 * 能转成统一错误模型的错误：DspError 与表达式模块的 ExprError 都带 toIssue()，返回一条带错误码的 Issue。
 * 按形状判断，引擎不依赖表达式模块的实现。
 */
function issueOf(err: unknown): Issue | undefined {
  if (err instanceof DspError) return err.toIssue();
  if (typeof err !== "object" || err === null) return undefined;
  const toIssue: unknown = (err as { toIssue?: unknown }).toIssue;
  if (typeof toIssue !== "function") return undefined;
  const issue: unknown = (toIssue as () => unknown).call(err);
  if (typeof issue !== "object" || issue === null) return undefined;
  const { code, message } = issue as { code?: unknown; message?: unknown };
  return typeof code === "string" && typeof message === "string" ? (issue as Issue) : undefined;
}

/** 任意错误 → 事件与轨迹里的错误形状。 */
export function toErrorShape(err: unknown): ErrorShape {
  const issue = issueOf(err);
  if (issue === undefined) return { code: "INTERNAL", message: describe(err) };
  const shape: ErrorShape = { code: issue.code, message: issue.message };
  if (issue.hint !== undefined) shape.hint = issue.hint;
  if (issue.path !== undefined) shape.path = issue.path;
  return shape;
}

/** 引擎自身的意外错误。 */
export function internalError(err: unknown): DspError {
  return new DspError({ code: "INTERNAL", message: `执行引擎发生未预期的错误：${describe(err)}` });
}

/**
 * 把工具或控制结构里的表达式抛出的任何东西归一成 DspError，并补上步骤与路径。
 * 已经是 DspError 的原样保留（只补缺失的位置）；能转成统一错误模型的错误（例如 ExprError）
 * 保留它的错误码与提示；其余的算执行失败（TOOL）。
 */
export function toDspError(err: unknown, where: Where): DspError {
  if (err instanceof DspError && err.stepId !== undefined && err.path !== undefined) return err;
  const issue = issueOf(err) ?? { code: "TOOL" as const, message: `工具执行失败：${describe(err)}` };
  return new DspError(locate({ ...issue }, where), { cause: err });
}

/**
 * 错误所属的重试类别。超时（TIMEOUT）算 timeout；工具可以在 DspError 的 detail 里写 { retryable: [...] }，
 * 例如 5xx、unavailable。没有类别的错误不重试。
 */
export function retryCategories(error: DspError): string[] {
  const categories = new Set<string>();
  if (error.code === "TIMEOUT") categories.add("timeout");
  const detail: unknown = error.detail;
  if (typeof detail === "object" && detail !== null && !Array.isArray(detail)) {
    const retryable: unknown = (detail as { retryable?: unknown }).retryable;
    if (Array.isArray(retryable)) {
      for (const item of retryable) {
        if (typeof item === "string") categories.add(item);
      }
    }
  }
  return [...categories];
}
