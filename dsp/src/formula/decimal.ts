// formula 模块的数值规则：值一旦进入表运算就是十进制数（表达式模块的 Decimal）。
//
// 数据源返回的表格里是 JS 的 number，表达式产出的却是 Decimal，两种数混在一列里比较与分组都会出错
// （Decimal 是对象，Map 与 Set 按身份区分）。所以每个算子的入口都把表格里的 number、bigint 规范成 Decimal，
// 聚合、窗口函数算出的数也一律是 Decimal；数值字符串不转（它是文本，要不要当数由表达式决定）；
// NaN 与 Infinity 不是十进制数，按空值处理。只规范单元格本身的值，不深入对象与数组内部。
//
// 比较、分组键、求和都经过本文件：数值不分来源（number、bigint、Decimal）按大小来，
// 所以 1（来自数据源）与 1（来自表达式）比较相等、落到同一组。

import { cloneColumns, type Row, type Table } from "../core/table.ts";
import { Decimal, isDecimal } from "../expr/decimal.ts";
import { ExprError } from "../expr/errors.ts";
import { FormulaError } from "./errors.ts";

/**
 * 把一个取值规范成 Decimal：number、bigint 转成 Decimal，NaN 与 Infinity 得 null，其余（包括数值字符串）原样返回。
 * 数值超出 38 位有效数字时抛表达式模块的 ExprError（LIMIT），需要带算子名报错时用 normalized。
 */
export function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") return Decimal.from(value);
  if (typeof value === "number") return Number.isFinite(value) ? Decimal.from(value) : null;
  return value;
}

/**
 * 规范一个取值；超出 38 位有效数字时抛带算子名的 FormulaError。
 * label 说明是哪个取值出了问题，以“的”结尾，例如 `列 "amount" 的`。
 */
export function normalized(value: unknown, op: string, label: string): unknown {
  try {
    return normalizeValue(value);
  } catch (error) {
    throw limitError(error, op, label);
  }
}

/** 执行一步 Decimal 运算；超出 38 位有效数字时抛带算子名的 FormulaError，其余错误原样抛出。label 的写法同 normalized。 */
export function withinLimit(op: string, label: string, calculate: () => Decimal): Decimal {
  try {
    return calculate();
  } catch (error) {
    throw limitError(error, op, label);
  }
}

/** 表达式模块的 LIMIT 错误换成 FormulaError 并保留它给的修复提示；不是这种错误的原样返回，由调用方抛出。 */
function limitError(error: unknown, op: string, label: string): unknown {
  if (error instanceof ExprError && error.code === "LIMIT") {
    return new FormulaError(op, `${label}${error.message}。${error.hint ?? ""}`, { cause: error });
  }
  return error;
}

/** 规范一行：需要转换的值放进新的行对象，其余键原样复制；没有要转换的值时沿用原来的行对象。不修改输入。 */
export function normalizeRow(row: Row, op: string, side = ""): Row {
  let copy: Row | undefined;
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (typeof value !== "number" && typeof value !== "bigint") continue;
    if (copy === undefined) copy = { ...row };
    copy[key] = normalized(value, op, `${side}列 "${key}" 的`);
  }
  return copy ?? row;
}

/** 规范一张表格：每一行的 number、bigint 换成 Decimal，其余不变。总是返回新的表格，不修改输入。side 说明是哪一侧的表格，如“右表的”。 */
export function normalizeTable(table: Table, op: string, side = ""): Table {
  return { columns: cloneColumns(table), rows: table.rows.map((row) => normalizeRow(row, op, side)) };
}

/** 是否为数值类型：number、bigint 或 Decimal（数值字符串不算）。 */
export function isNumericValue(value: unknown): value is number | bigint | Decimal {
  return typeof value === "number" || typeof value === "bigint" || isDecimal(value);
}

/** 数值转成 Decimal：Decimal 原样返回，number（不含 NaN、Infinity）与 bigint 转换，其余类型的值得 null。 */
export function asDecimal(value: unknown): Decimal | null {
  if (isDecimal(value)) return value;
  if (typeof value !== "number" && typeof value !== "bigint") return null;
  const converted = normalizeValue(value);
  return isDecimal(converted) ? converted : null;
}

/** 比较两个数值（number、bigint、Decimal 不分来源）的大小：-1、0、1。NaN、Infinity 这类不是十进制数的按 JS 的规则比。 */
export function compareNumbers(a: unknown, b: unknown): number {
  if (isDecimal(a) && isDecimal(b)) return a.cmp(b);
  const x = asDecimal(a);
  const y = asDecimal(b);
  if (x !== null && y !== null) return x.cmp(y);
  const left = Number(a);
  const right = Number(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 数值的十进制文本，用作分组键：number、bigint 先转成 Decimal 再 toString，所以与 Decimal 的同一数值得到同一个文本。 */
export function decimalText(value: number | bigint | Decimal): string {
  const decimal = asDecimal(value);
  return decimal === null ? String(value) : decimal.toString();
}

/** 对一组非空的 Decimal 求和（调用方先滤掉空值）；一个值也没有时为 null。超出 38 位有效数字时抛带算子名的 FormulaError。 */
export function sumOf(values: readonly Decimal[], op: string, label: string): Decimal | null {
  if (values.length === 0) return null;
  return withinLimit(op, label, () => values.reduce((total, value) => total.add(value), Decimal.ZERO));
}
