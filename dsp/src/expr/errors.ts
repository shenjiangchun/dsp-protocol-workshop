// 表达式模块的错误类型。
//
// EXPR：语法错误、不允许的语法、未登记的函数、参数个数不对、运行期的取值错误。
// LIMIT：超过上限——数值超出 38 位有效数字、表达式节点过多或嵌套过深。
// 行与列都从 1 开始（列按 Unicode 码点计）；与源码位置无关的错误行、列为 0。

import type { Issue } from "../core/errors.ts";

export type ExprErrorCode = "EXPR" | "LIMIT";

export interface ExprErrorInfo {
  line?: number;
  column?: number;
  /** 给智能体的修复提示。 */
  hint?: string;
}

/** 源码里的一个位置：行与列都从 1 开始。 */
export interface SourcePos {
  line: number;
  column: number;
}

export class ExprError extends Error {
  readonly code: ExprErrorCode;
  readonly line: number;
  readonly column: number;
  readonly hint: string | undefined;

  constructor(code: ExprErrorCode, message: string, info: ExprErrorInfo = {}, options?: ErrorOptions) {
    super(message, options);
    this.name = "ExprError";
    this.code = code;
    this.line = info.line ?? 0;
    this.column = info.column ?? 0;
    this.hint = info.hint;
  }

  /** 错误是否落在源码的某个位置上。 */
  hasPosition(): boolean {
    return this.line > 0 && this.column > 0;
  }

  /** 换成带位置的新错误；已经有位置的原样返回。 */
  at(line: number, column: number): ExprError {
    return this.hasPosition() ? this : new ExprError(this.code, this.message, { line, column, hint: this.hint }, { cause: this });
  }

  /** 转成统一错误模型的一条问题。 */
  toIssue(): Issue {
    const issue: Issue = { code: this.code, message: this.message };
    if (this.hasPosition()) {
      issue.line = this.line;
      issue.column = this.column;
    }
    if (this.hint !== undefined) issue.hint = this.hint;
    return issue;
  }
}

/**
 * 把 error 补上位置后抛出：只有还没有位置的 ExprError 才补，其余错误原样抛出。
 * 统一用这个函数，运行期错误（溢出、函数报错）才能指到出错的那段表达式上。
 */
export function rethrowAt(error: unknown, pos: SourcePos): never {
  if (error instanceof ExprError) throw error.at(pos.line, pos.column);
  throw error;
}
