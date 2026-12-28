/**
 * 统一错误模型。每个错误都带：错误码、给用户的中文说明、给智能体的修复提示、位置。
 * 错误信息里不得出现任何凭据的值。
 */
import type { JsonValue } from "./types.ts";

export type DspErrorCode =
  | "XML_PARSE" // XML 语法错误
  | "SCHEMA" // 结构不合规
  | "SEMANTIC" // 引用、依赖、登记项等语义问题
  | "EXPR" // 表达式语法或语义错误
  | "SQL" // SQL 渲染或约束不满足
  | "INPUT" // 入参不合法
  | "AUTH" // 未登录或凭据无效
  | "FORBIDDEN" // 已登录但无权
  | "RATE" // 超过限流
  | "NOT_FOUND" // 服务、版本、产物不存在
  | "CONFLICT" // 状态冲突，例如版本不可变、依赖已禁用
  | "TOOL" // 工具执行失败
  | "TIMEOUT" // 超时
  | "TRUNCATED" // 结果被截断且步骤不允许
  | "LIMIT" // 超过行数、单元格、字节、节点、调用次数上限
  | "INTERNAL"; // 未预期错误

/** 一条问题。校验阶段产生 Issue 列表；运行阶段抛 DspError。 */
export interface Issue {
  code: DspErrorCode;
  /** 给用户的中文说明，一句话。 */
  message: string;
  /** 给智能体的修复提示。 */
  hint?: string;
  /** 位置：协议里的路径，例如 flow/step[@id='summary']/derive[2]。 */
  path?: string;
  /** 相关步骤。 */
  stepId?: string;
  /** XML 或模板里的行列。 */
  line?: number;
  column?: number;
  /** 附带的诊断数据，不含凭据。 */
  detail?: JsonValue;
}

export class DspError extends Error {
  readonly code: DspErrorCode;
  readonly hint: string | undefined;
  readonly path: string | undefined;
  readonly stepId: string | undefined;
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly detail: JsonValue | undefined;

  constructor(issue: Issue, options?: { cause?: unknown }) {
    super(issue.message, options);
    this.name = "DspError";
    this.code = issue.code;
    this.hint = issue.hint;
    this.path = issue.path;
    this.stepId = issue.stepId;
    this.line = issue.line;
    this.column = issue.column;
    this.detail = issue.detail;
  }

  toIssue(): Issue {
    const issue: Issue = { code: this.code, message: this.message };
    if (this.hint !== undefined) issue.hint = this.hint;
    if (this.path !== undefined) issue.path = this.path;
    if (this.stepId !== undefined) issue.stepId = this.stepId;
    if (this.line !== undefined) issue.line = this.line;
    if (this.column !== undefined) issue.column = this.column;
    if (this.detail !== undefined) issue.detail = this.detail;
    return issue;
  }
}

/**
 * 算子与表格辅助函数的执行错误。
 *
 * op 记录出错的算子名（select、join 等；表格辅助函数出错时记录函数名），
 * message 以 "[op] " 开头，正文用中文说明是哪个列名出了问题以及可用列是什么。
 * 定义在 core 是因为表格辅助函数也要抛它，而 formula 反过来依赖 core。
 */
export class FormulaError extends Error {
  /** 出错的算子名。 */
  readonly op: string;

  constructor(op: string, message: string, options?: ErrorOptions) {
    super(`[${op}] ${message}`, options);
    this.name = "FormulaError";
    this.op = op;
  }
}

/** 校验结果。 */
export interface ValidationReport {
  ok: boolean;
  /** 阻断激活或执行的问题。 */
  errors: Issue[];
  /** 不阻断，但需要人知道的问题，例如同源的表用了 formula 关联。 */
  warnings: Issue[];
}

export function report(errors: Issue[], warnings: Issue[] = []): ValidationReport {
  return { ok: errors.length === 0, errors, warnings };
}

/** 问题附带的数据（detail 里除 rule 以外的字段）。detail 不是对象时返回空对象。 */
export function detailOf(issue: Issue | DspError): Record<string, JsonValue> {
  const detail = issue.detail;
  return typeof detail === "object" && detail !== null && !Array.isArray(detail) ? detail : {};
}
