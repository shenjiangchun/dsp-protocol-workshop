// render 工具的表格序列化目标：csv、jsonl。
//
// 没有模板正文：把 from 里第一个表格产物序列化。列的选择、改名、格式化请在上游用 formula 做。
// CSV：RFC 4180，UTF-8 带 BOM，CRLF 换行，需要时加引号。防公式注入：以 = + - @ 开头的文本单元格前面加一个单引号，
// 数值不受影响（数值不可能是公式）。JSONL：一行一个 JSON 对象，LF 换行。

import { Decimal, isDecimal } from "../../expr/decimal.ts";
import { isNullish } from "../../expr/values.ts";
import type { Table } from "../../core/table.ts";
import type { ToolCall, ToolResult } from "../../engine/types.ts";
import { plainText, toJsonPlain } from "../../template/index.ts";
import { fail, isTable } from "../expr.ts";
import { textProduct } from "./text.ts";

export interface CsvOptions {
  /** 分隔符，默认逗号。 */
  delimiter?: string;
  /** 是否输出表头，默认输出。 */
  header?: boolean;
  /** 是否带 UTF-8 BOM，默认带（Excel 才能认出中文）。 */
  bom?: boolean;
  /** 日期用的时区，默认协议时区 Asia/Shanghai。 */
  tz?: string;
}

const BOM = "\uFEFF";
const FORMULA_PREFIX = /^\s*[=+\-@]/;

/** 单元格文本：空值为空串，数值按十进制文本，其余按普通文本。 */
function cellText(value: unknown, tz: string): string {
  if (isNullish(value)) return "";
  if (isDecimal(value)) return value.toString();
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "string") return value;
  return plainText(value, tz);
}

/** 防公式注入：文本单元格以 = + - @ 开头，或以制表符、回车开头时，前面加一个单引号。数值不处理。 */
export function neutralizeFormula(text: string, numeric: boolean): string {
  if (numeric || text === "") return text;
  return FORMULA_PREFIX.test(text) || /^[\t\r]/.test(text) ? `'${text}` : text;
}

function csvField(text: string, delimiter: string): string {
  const needsQuotes = /[",\r\n]/.test(text) || text.includes(delimiter);
  return needsQuotes ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 表格 → CSV 文本。 */
export function csvText(table: Table, options: CsvOptions = {}): string {
  const delimiter = options.delimiter ?? ",";
  const tz = options.tz ?? "Asia/Shanghai";
  const names = table.columns.map((column) => column.name);
  const lines: string[] = [];
  if (options.header ?? true) lines.push(names.map((name) => csvField(neutralizeFormula(name, false), delimiter)).join(delimiter));
  for (const row of table.rows) {
    const cells = names.map((name) => {
      const value = row[name];
      return csvField(neutralizeFormula(cellText(value, tz), isDecimal(value) || typeof value === "number"), delimiter);
    });
    lines.push(cells.join(delimiter));
  }
  return `${options.bom ?? true ? BOM : ""}${lines.join("\r\n")}${lines.length > 0 ? "\r\n" : ""}`;
}

/** 表格 → JSON Lines 文本：一行一个 JSON 对象，十进制数转成 number 或字符串。 */
export function jsonlText(table: Table): string {
  const names = table.columns.map((column) => column.name);
  return table.rows.map((row) => JSON.stringify(toJsonPlain(Object.fromEntries(names.map((name) => [name, row[name] ?? null]))))).join("\n");
}

/** 从步骤的选项里读 CSV 设置：delimiter、header、bom。 */
function csvOptionsOf(call: ToolCall): CsvOptions {
  const body = call.node.body;
  const options = body.kind === "render" ? body.options : {};
  let delimiter = ",";
  const raw = options.delimiter?.trim();
  if (raw !== undefined && raw !== "") {
    delimiter = /^tab$/i.test(raw) || raw === "\\t" ? "\t" : raw;
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
      fail(call, {
        code: "INPUT",
        message: `CSV 的分隔符只能是单个字符（逗号、分号、制表符），实际是"${raw}"`,
        hint: '写 <opt name="delimiter" value=","/>；制表符写 tab',
      });
    }
  }
  return {
    delimiter,
    header: (options.header ?? "true").trim().toLowerCase() !== "false",
    bom: (options.bom ?? "true").trim().toLowerCase() !== "false",
    tz: call.rt.tz,
  };
}

/** from 里第一个表格产物；没有就报 TOOL。 */
function tableOf(call: ToolCall): Table {
  for (const ref of call.node.from) {
    const value = call.resolve(ref)?.value ?? call.bindings[ref.slice(ref.lastIndexOf(".") + 1)];
    if (isTable(value)) return value;
  }
  const target = call.node.body.kind === "render" ? call.node.body.to : "";
  return fail(call, {
    code: "TOOL",
    message: `${target} 目标需要一个表格产物`,
    hint: "在 from 里引用表格步骤（sql 或 formula 的产物）；要输出文本请用 md、txt 目标",
  });
}

/** csv、jsonl：把表格序列化。 */
export async function serializeTable(call: ToolCall, target: "csv" | "jsonl"): Promise<ToolResult> {
  const table = tableOf(call);
  const text = target === "csv" ? csvText(table, csvOptionsOf(call)) : jsonlText(table);
  const declared = call.node.outs[0];
  return textProduct(call, target, text, declared?.name ?? "out", declared?.media);
}
