// expr 工具：对编译好的表达式求值，按 out 声明挑选并校验产物。
//
// 本文件还放着各工具共用的小函数并对外导出：带位置的错误、端口错误的归类、产物校验。
// 本轮约定只新增指定的文件，没有单独的 shared.ts，所以暂放在这里。
// TODO：文件清单放开后把它们挪到 src/tools/shared.ts，让工具之间不再互相引用。

import { DspError, type DspErrorCode } from "../core/errors.ts";
import { tableFromRows, type Table } from "../core/table.ts";
import type { FileRef, JsonValue, ProductType } from "../core/types.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import type { PortContext } from "../platform/ports.ts";

// ───────────── expr 工具 ─────────────

export const exprTool: Tool = { name: "expr", run: runExpr };

async function runExpr(call: ToolCall): Promise<ToolResult> {
  const body = call.node.body;
  if (body.kind !== "expr") fail(call, bodyMismatch(body.kind, "expr"));
  let value: unknown;
  try {
    value = body.expr(call.scope);
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `表达式求值失败：${errorText(error)}`, hint: "检查表达式里引用的名字与函数参数；名字要在本步骤的作用域内" },
      error,
    );
  }
  return { products: validateProducts(call, value) };
}

// ───────────── 产物校验（expr、script、http 共用同一套规则）─────────────

const TYPE_NAME: Record<ProductType, string> = { table: "表格", json: "JSON", text: "文本", file: "文件" };
const TYPE_HINT: Record<ProductType, string> = {
  table: "表格产物的值必须是 Table 或对象数组；数组里有数组或标量元素时，先用表达式把它们变成对象",
  text: "文本产物的值必须是字符串；数字与对象要先转成字符串",
  json: "JSON 产物可以是任意值",
  file: "文件产物的值必须是产物库给出的引用（含 handle、name、media）",
};

export function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && Array.isArray((value as Table).columns) && Array.isArray((value as Table).rows);
}

export function isFileRef(value: unknown): value is FileRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Partial<FileRef>;
  return typeof ref.handle === "string" && typeof ref.name === "string" && typeof ref.media === "string";
}

/** 是否为普通对象（不是 null、数组、表格）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isTable(value);
}

/** 值的形状描述，用于错误信息。只描述类型与结构，不回显取值。 */
export function shapeOf(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (isTable(value)) return "表格";
  if (value instanceof Date) return "日期（Date）";
  switch (typeof value) {
    case "string":
      return "字符串";
    case "number":
      return "数字";
    case "boolean":
      return "布尔";
    case "object":
      return `对象（键：${Object.keys(value).join("、") || "无"}）`;
    default:
      return typeof value;
  }
}

/**
 * 按声明的产物类型校验并规整一个值。
 * table：Table 或对象数组（转成 Table）；text：字符串；file：看起来是 FileRef；json 与未声明：不限。
 * 不符时抛 TOOL，信息里写明期望与实际。
 */
export function productValue(call: ToolCall, name: string, type: ProductType | undefined, value: unknown): unknown {
  if (type === undefined || type === "json") return value;
  let extra = "";
  switch (type) {
    case "table":
      if (isTable(value)) return value;
      if (Array.isArray(value)) {
        if (value.every(isRecord)) return tableFromRows(value);
        extra = "，数组的元素不都是对象";
      }
      break;
    case "text":
      if (typeof value === "string") return value;
      break;
    case "file":
      if (isFileRef(value)) return value;
      extra = "，缺少 handle、name 或 media";
      break;
  }
  fail(call, {
    code: "TOOL",
    message: `产物 "${name}" 声明的类型是${TYPE_NAME[type]}，实际是${shapeOf(value)}${extra}`,
    hint: `${TYPE_HINT[type]}；按声明修改返回值，或改 out 的 type`,
  });
}

/**
 * 把一个返回值按 out 声明拆成产物。
 * - 没有声明 out：整个值是主产物 out。
 * - 返回值是“按产物名的对象”（键正好是声明的那些名字）：每个键是一个产物。
 * - 只声明一个 out 且返回值不是按产物名的对象：整个值就是该产物。
 * - 声明了多个 out：返回值必须是对象，键要与声明完全一致，少键或多键都报 TOOL。
 */
export function validateProducts(call: ToolCall, value: unknown): Record<string, unknown> {
  const outs = call.node.outs;
  if (outs.length === 0) return { out: value };
  const names = outs.map((out) => out.name);
  const wrapped = isRecord(value) && sameNames(Object.keys(value), names);
  const single = outs.length === 1 ? outs[0] : undefined;
  if (single !== undefined && !wrapped) {
    return { [single.name]: productValue(call, single.name, single.type, value) };
  }
  if (!isRecord(value)) {
    fail(call, {
      code: "TOOL",
      message: `声明了 ${outs.length} 个产物（${names.join("、")}），返回值必须是带这些键的对象，实际是${shapeOf(value)}`,
      hint: `返回对象里要正好有 ${names.join("、")} 这些键`,
    });
  }
  const missing = names.filter((name) => !Object.hasOwn(value, name));
  const extra = Object.keys(value).filter((key) => !names.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    fail(call, {
      code: "TOOL",
      message: `返回值与声明的产物不一致：${[
        ...missing.map((name) => `缺少 "${name}"`),
        ...extra.map((name) => `多出 "${name}"`),
      ].join("，")}`,
      hint: `返回对象的键必须与 out 声明完全一致：${names.join("、")}`,
    });
  }
  return Object.fromEntries(outs.map((out) => [out.name, productValue(call, out.name, out.type, value[out.name])]));
}

function sameNames(keys: readonly string[], names: readonly string[]): boolean {
  return keys.length === names.length && names.every((name) => keys.includes(name));
}

// ───────────── 错误与端口调用（各工具共用）─────────────

/** 工具抛错时给出的问题。位置（步骤、路径）由 fail 统一补上。 */
export interface ToolIssue {
  code: DspErrorCode;
  /** 给用户的一句话中文说明。 */
  message: string;
  /** 给智能体的修复提示。 */
  hint: string;
  /** 附带的诊断数据，不含凭据。 */
  detail?: JsonValue;
}

/** 构造并抛出 DspError，带上步骤标识与协议路径。 */
export function fail(call: ToolCall, issue: ToolIssue, cause?: unknown): never {
  throw new DspError({ ...issue, stepId: call.stepId, path: call.node.path }, { cause });
}

/** 步骤正文与工具不匹配时的错误。 */
export function bodyMismatch(actual: string, expected: string): ToolIssue {
  return {
    code: "TOOL",
    message: `步骤的正文不是 ${expected}，而是 ${actual}`,
    hint: "检查步骤的 tool 属性与正文元素是否匹配",
  };
}

/** 错误摘要：错误码加信息，截到 200 字，用于拼进错误说明。 */
export function errorText(error: unknown): string {
  const text = error instanceof Error ? `${codeOf(error)}${error.message}` : String(error);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function codeOf(error: Error): string {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code !== "" ? `${code} ` : "";
}

/** 调用端口时附带的上下文。 */
export function portContext(call: ToolCall): PortContext {
  return { runId: call.rt.runId, principal: call.rt.principal, signal: call.rt.signal };
}

/** 步骤的超时：步骤上声明了正数就用它，否则用本次运行的上限。 */
export function stepTimeoutMs(call: ToolCall): number {
  const declared = call.node.timeoutMs;
  return typeof declared === "number" && declared > 0 ? declared : call.rt.limits.timeoutMs;
}

/** 端口抛出的错误是否像超时：本模块的 TIMEOUT、DOMException 的超时与中止、常见的超时错误码。 */
export function isTimeoutError(error: unknown): boolean {
  if (error instanceof DspError) return error.code === "TIMEOUT";
  if (typeof error !== "object" || error === null) return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    code === "ECONNABORTED" ||
    code === "ABORT_ERR"
  );
}

export interface PortErrorOptions {
  /** 发生了什么，例如“查询执行失败”。超时与原因接在后面。 */
  message: string;
  /** 不是超时的错误给出的修复提示。 */
  hint: string;
  /** 归为可重试的类别（写进 detail.retryable），例如 "unavailable"。 */
  retryable?: string;
  /**
   * 为真时不带出原始错误的信息，也不把它挂成 cause。
   * 用于原始错误里可能回显敏感内容的情况：大模型服务的报错会回显提示词，凭据服务的报错可能带凭据材料。
   */
  hideCause?: boolean;
}

/**
 * 端口抛出的错误转成 DspError：已是 DspError 的原样返回；超时转 TIMEOUT（可重试类别 timeout）；
 * 其余转 TOOL。运行已被取消时保留原始错误，交给引擎按取消处理。用法：throw portError(...)。
 */
export function portError(call: ToolCall, error: unknown, options: PortErrorOptions): unknown {
  if (error instanceof DspError) return error;
  if (call.rt.signal.aborted) return error;
  const exposed = options.hideCause !== true;
  if (isTimeoutError(error)) {
    return new DspError(
      {
        code: "TIMEOUT",
        message: `${options.message}：超时（上限 ${String(stepTimeoutMs(call))} 毫秒）`,
        hint: "缩小这一步的工作量（聚合、加过滤条件），或在步骤上延长 timeout 并声明 retry",
        stepId: call.stepId,
        path: call.node.path,
        detail: { retryable: ["timeout"] },
      },
      { cause: exposed ? error : undefined },
    );
  }
  return new DspError(
    {
      code: "TOOL",
      message: `${options.message}：${exposed ? errorText(error) : "对方返回错误"}`,
      hint: options.hint,
      stepId: call.stepId,
      path: call.node.path,
      detail: options.retryable === undefined ? undefined : { retryable: [options.retryable] },
    },
    { cause: exposed ? error : undefined },
  );
}
