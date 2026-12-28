// 模板助手：只能在模板里用的函数。
//
// num、pct、date、json   把一个值格式化成文本
// md、table、image       产出不转义的文本（SafeString），按输出目标各有形态
// column、seriesBy       整理数据，供 json 输出或图表选项使用
// 表达式自己的函数（src/expr/functions.ts）负责“怎么算”，这里只管“长什么样”。

import type { FileRef } from "../core/types.ts";
import { Decimal, decimalToJs, isDecimal, toDecimal } from "../expr/decimal.ts";
import { ExprError } from "../expr/errors.ts";
import { isNullish, type FunctionDef, type Scope } from "../expr/values.ts";
import type { TemplateTarget } from "./compile.ts";
import { SafeString, escapeHtml, escapeMarkdown } from "./escape.ts";
import { dateText, formatFixed, formatNumber, plainText, timezoneOf, toJsonPlain } from "./format.ts";
import { markdownToHtml } from "./markdown.ts";

export const HELPER_NAMES: readonly string[] = ["num", "pct", "date", "json", "md", "table", "column", "seriesBy", "image"];

export interface HelperContext {
  target: TemplateTarget;
  /** 产物库里某个文件的访问地址。 */
  fileUrl: (ref: FileRef) => string;
}

type Apply = (args: unknown[], scope: Scope, ctx: HelperContext) => unknown;

type Row = Record<string, unknown>;

function fail(message: string, hint?: string): never {
  throw new ExprError("EXPR", message, { hint });
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  if (value instanceof Date) return "日期";
  if (isDecimal(value)) return "数值";
  return typeof value === "object" ? "对象" : typeof value === "string" ? `字符串 "${value.length > 30 ? `${value.slice(0, 30)}…` : value}"` : `${typeof value} ${String(value)}`;
}

/** 字符串参数：空值得 null，不是字符串报错。 */
function textArg(value: unknown, name: string, index: number): string | null {
  if (isNullish(value)) return null;
  if (typeof value !== "string") fail(`助手 ${name} 的第 ${index + 1} 个参数应该是字符串，实际是${kindOf(value)}`);
  return value;
}

/** 行数组参数：空值得空数组，不是数组报错；不是对象的元素当作空行。 */
function rowsOf(value: unknown, name: string): Row[] {
  if (isNullish(value)) return [];
  if (!Array.isArray(value)) {
    fail(`助手 ${name} 的第一个参数应该是行数组，实际是${kindOf(value)}`, "表格在模板里就是行数组：把 from 里引用的表格步骤名直接传进来");
  }
  return value.map((row) => (row !== null && typeof row === "object" && !Array.isArray(row) ? (row as Row) : {}));
}

/** 取行里的一列：只读自有属性，没有得 null。 */
function fieldOf(row: Row, name: string): unknown {
  return Object.hasOwn(row, name) ? (row[name] ?? null) : null;
}

/** 分组与类目用的键：数值按十进制文本，空值为空串，其余按普通文本。 */
function keyOf(value: unknown): string {
  if (isNullish(value)) return "";
  if (isDecimal(value)) return value.toString();
  if (typeof value === "object") return JSON.stringify(toJsonPlain(value));
  return String(value);
}

/** 输出成 JSON 时的一个点：十进制数按 15 位有效数字的规则转成 number 或字符串，日期转 ISO 文本。 */
function pointOf(value: unknown): unknown {
  if (isDecimal(value)) return decimalToJs(value);
  if (value instanceof Date) return value.toISOString();
  return value !== null && typeof value === "object" ? toJsonPlain(value) : (value ?? null);
}

function isFileRef(value: unknown): value is FileRef {
  return value !== null && typeof value === "object" && typeof (value as { handle?: unknown }).handle === "string";
}

/** 图片地址：只接受 http、https、base64 的位图与不带协议的相对地址。 */
function isSafeImageSource(url: string): boolean {
  if (url === "" || /[\s<>"'`\\\u0000-\u001f\u007f]/.test(url)) return false;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (scheme === null) return true;
  return /^https?:\/\//i.test(url) || /^data:image\/(?:png|gif|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(url);
}

interface TableColumn {
  name: string;
  label: string;
  /** 数字样式；没有就按普通文本输出。 */
  format?: string;
  /** 这一列出现过数值：网页与 Markdown 表格里靠右对齐。 */
  numeric: boolean;
}

/** 列声明：省略时取第一行的键；字符串写成 "列名:表头:数字样式,…"；也可以是数组。 */
function columnsOf(spec: unknown, rows: Row[]): TableColumn[] {
  const namesOf = (list: Array<string | { name?: unknown; label?: unknown; format?: unknown }>): TableColumn[] => {
    const numeric = new Set<string>();
    for (const row of rows) {
      for (const column of list) {
        const name = typeof column === "string" ? column : typeof column.name === "string" ? column.name : "";
        if (name !== "" && !numeric.has(name)) {
          const value = fieldOf(row, name);
          if (isDecimal(value) || typeof value === "number") numeric.add(name);
        }
      }
    }
    return list.map((column) => {
      if (typeof column === "string") return { name: column, label: column, numeric: numeric.has(column) };
      const name = textArg(column.name, "table", 1);
      if (name === null || name === "") fail("table 的列声明里每一列都要有 name");
      const label = textArg(column.label, "table", 1);
      const format = textArg(column.format, "table", 1);
      const out: TableColumn = { name, label: label === null || label === "" ? name : label, numeric: numeric.has(name) };
      if (format !== null && format !== "") out.format = format;
      return out;
    });
  };
  if (isNullish(spec)) {
    const names: string[] = [];
    for (const row of rows) {
      for (const key of Object.keys(row)) if (!names.includes(key)) names.push(key);
      if (names.length > 0) break;
    }
    return namesOf(names);
  }
  if (typeof spec === "string") {
    // 按逗号切分，但数字样式里的逗号不算分隔：像“列名”或“列名:…”的记号才开始新的一列，其余接在上一列后面。
    const parts: string[] = [];
    for (const raw of spec.split(",")) {
      const token = raw.trim();
      if (/^[A-Za-z_][\w]*(?::|$)/.test(token)) parts.push(token);
      else if (token !== "" && parts.length > 0) parts[parts.length - 1] = `${parts[parts.length - 1]},${token}`;
      else if (token !== "") fail(`table 的列声明里"${token}"不是列名，应写成 列名:表头:样式`, "示例：region_code:大区,amount:销售额:#,##0");
    }
    return namesOf(
      parts.map((part) => {
        const [name = "", label, format] = part.split(":").map((piece) => piece.trim());
        return { name, label: label === undefined ? undefined : label, format };
      }),
    );
  }
  if (Array.isArray(spec)) return namesOf(spec as Array<string | { name?: unknown }>);
  return fail(`table 的列声明应该是一个字符串（"列名:表头:样式,…"）或数组，实际是${kindOf(spec)}`);
}

function cellText(row: Row, column: TableColumn, scope: Scope): string {
  const value = fieldOf(row, column.name);
  return column.format === undefined ? plainText(value, timezoneOf(scope)) : formatNumber(value, column.format);
}

function htmlTable(rows: Row[], columns: TableColumn[], scope: Scope): string {
  const clazz = (column: TableColumn): string => (column.numeric ? ' class="num"' : "");
  const head = columns.map((column) => `<th${clazz(column)}>${escapeHtml(column.label)}</th>`).join("");
  const body = rows.map((row) => `    <tr>${columns.map((column) => `<td${clazz(column)}>${escapeHtml(cellText(row, column, scope))}</td>`).join("")}</tr>`);
  const out = ["<table>", "  <thead>", `    <tr>${head}</tr>`, "  </thead>"];
  if (body.length > 0) out.push("  <tbody>", ...body, "  </tbody>");
  out.push("</table>");
  return out.join("\n");
}

function markdownTable(rows: Row[], columns: TableColumn[], scope: Scope): string {
  const line = (cells: string[]): string => `| ${cells.join(" | ")} |`;
  const head = line(columns.map((column) => escapeMarkdown(column.label)));
  const separator = line(columns.map((column) => (column.numeric ? "---:" : "---")));
  const body = rows.map((row) => line(columns.map((column) => escapeMarkdown(cellText(row, column, scope)))));
  return [head, separator, ...body].join("\n");
}

function textTable(rows: Row[], columns: TableColumn[], scope: Scope): string {
  const cells = (row: Row): string => columns.map((column) => cellText(row, column, scope).replace(/[\r\n\t]+/g, " ")).join("\t");
  return [columns.map((column) => column.label).join("\t"), ...rows.map(cells)].join("\n");
}

/** 建一组模板助手。输出目标决定了 md、table、image 的形态。 */
export function createHelpers(ctx: HelperContext): Map<string, FunctionDef> {
  const helper = (minArgs: number, maxArgs: number | undefined, apply: Apply): FunctionDef => ({
    minArgs,
    maxArgs,
    apply: (args, scope) => apply(args, scope, ctx),
  });
  /** 第二个参数是 0 到 6 的整数时返回它；省略返回 undefined；其余报错。 */
  const smallInt = (value: unknown, name: string): number | undefined => {
    if (isNullish(value)) return undefined;
    const decimal = toDecimal(value);
    if (decimal === null || !decimal.isInteger() || decimal.cmp(Decimal.ZERO) < 0 || decimal.cmp(6) > 0) {
      fail(`助手 ${name} 的第 2 个参数应该是数字样式（例如 "#,##0.00"）或 0 到 6 的整数，实际是${kindOf(value)}`);
    }
    return Number(decimal.toString());
  };
  /** num、pct、date 的输出是这里按样式生成的文本，不是数据原文：不转义的文本，免得日期里的减号、千分位被 Markdown 目标转义。 */
  const safe = (text: string): SafeString => new SafeString(text);
  return new Map<string, FunctionDef>([
    [
      "num",
      helper(1, 2, ([value, pattern]) => {
        if (isNullish(value)) return "";
        if (typeof pattern === "string") return safe(formatNumber(value, pattern));
        const digits = smallInt(pattern, "num");
        return safe(digits === undefined ? formatNumber(value, "#,##0.##") : formatFixed(value, digits));
      }),
    ],
    [
      "pct",
      helper(1, 2, ([value, pattern]) => {
        if (isNullish(value)) return "";
        if (typeof pattern === "string") return safe(formatNumber(value, pattern.includes("%") ? pattern : `${pattern}%`));
        const digits = smallInt(pattern, "pct") ?? 1;
        return safe(formatNumber(value, `${digits === 0 ? "0" : `0.${"0".repeat(digits)}`}%`));
      }),
    ],
    [
      "date",
      helper(1, 2, ([value, pattern], scope) => {
        if (isNullish(value)) return "";
        return safe(dateText(value, textArg(pattern, "date", 1) ?? "YYYY-MM-DD", timezoneOf(scope)));
      }),
    ],
    [
      "json",
      helper(1, 2, ([value, indent]) => JSON.stringify(toJsonPlain(value), null, smallInt(indent, "json")) ?? "null"),
    ],
    [
      "md",
      helper(1, 1, ([value]) => {
        const text = textArg(value, "md", 0) ?? "";
        return new SafeString(ctx.target === "html" ? markdownToHtml(text) : text);
      }),
    ],
    [
      "table",
      helper(1, 2, ([rows, spec], scope) => {
        const list = rowsOf(rows, "table");
        const columns = columnsOf(spec, list);
        // 一列都没有（没有行也没有声明）时什么都不输出。
        const text =
          columns.length === 0
            ? ""
            : ctx.target === "html"
              ? htmlTable(list, columns, scope)
              : ctx.target === "md"
                ? markdownTable(list, columns, scope)
                : textTable(list, columns, scope);
        return new SafeString(text);
      }),
    ],
    [
      "column",
      helper(2, 2, ([rows, field]) => {
        const name = textArg(field, "column", 1);
        if (name === null) fail("column 的第 2 个参数应该是列名");
        return rowsOf(rows, "column").map((row) => fieldOf(row, name));
      }),
    ],
    [
      "seriesBy",
      helper(3, 4, ([rows, category, value, series]) => {
        const list = rowsOf(rows, "seriesBy");
        const categoryField = textArg(category, "seriesBy", 1) ?? fail("seriesBy 的第 2 个参数应该是类目列的列名");
        const valueField = textArg(value, "seriesBy", 2) ?? fail("seriesBy 的第 3 个参数应该是取值列的列名");
        let seriesField: string | undefined;
        if (!isNullish(series)) {
          const name = textArg(series, "seriesBy", 3);
          if (name === null || name === "") fail("seriesBy 的第 4 个参数应该是系列列的列名");
          seriesField = name;
        }
        const categories: string[] = [];
        const seen = new Set<string>();
        // 系列 → 类目 → 值。同一个类目出现多行时取最后一行。
        const buckets = new Map<string, Map<string, unknown>>();
        for (const row of list) {
          const key = keyOf(fieldOf(row, categoryField));
          if (!seen.has(key)) {
            seen.add(key);
            categories.push(key);
          }
          const name = seriesField === undefined ? "" : keyOf(fieldOf(row, seriesField));
          let bucket = buckets.get(name);
          if (bucket === undefined) {
            bucket = new Map<string, unknown>();
            buckets.set(name, bucket);
          }
          bucket.set(key, fieldOf(row, valueField));
        }
        if (seriesField === undefined) {
          const single = buckets.get("");
          return { categories, series: [{ type: "line", data: categories.map((key) => pointOf(single?.get(key) ?? null)) }] };
        }
        const out = [...buckets].map(([name, bucket]) => ({ name, type: "line", data: categories.map((key) => pointOf(bucket.get(key) ?? null)) }));
        return { categories, series: out };
      }),
    ],
    [
      "image",
      helper(1, 2, ([source, alt]) => {
        const url = isFileRef(source) ? ctx.fileUrl(source) : textArg(source, "image", 0);
        if (url === null) return "";
        if (!isSafeImageSource(url)) {
          fail(`图片地址只支持 http、https、站内相对路径与 base64 的位图，实际是"${url.slice(0, 60)}"`, "把图片先存进产物库再引用它的文件引用，或改用网页可以访问的地址");
        }
        // 只给一个参数：只输出地址，图片的写法由模板自己写（例如 ![说明]({{ image(f) }})）。
        // 给了说明文字：输出当前目标的图片写法。
        const label = (textArg(alt, "image", 1) ?? "").trim();
        if (label === "") return new SafeString(url);
        if (ctx.target === "html") return new SafeString(`<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}">`);
        if (ctx.target === "md") return new SafeString(`![${label.replace(/[[\]\\]/g, "")}](${url.includes(" ") ? `<${url}>` : url})`);
        return new SafeString(url);
      }),
    ],
  ]);
}
