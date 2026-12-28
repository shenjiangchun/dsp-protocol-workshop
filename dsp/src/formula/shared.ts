// 算子共用的内部工具：列查找与校验、行作用域、取值比较、分组键、列类型合并。
//
// 数值不分来源：表格进入算子时已经规范成 Decimal（见 decimal.ts），这里比较与编码时仍然兼容
// 直接传进来的 number、bigint，保证 1 与 Decimal 的 1 比较相等、落到同一组。

import type { Column, ColumnType, Table } from "../core/table.ts";
import { columnNames, findDuplicateNames, formatColumnList, isNullish } from "../core/table.ts";
import { isDecimal } from "../expr/decimal.ts";
import { compareNumbers, decimalText, isNumericValue } from "./decimal.ts";
import { FormulaError } from "./errors.ts";

export type Row = Record<string, unknown>;

/** 生成"可用列：..."的错误信息片段。 */
export function availableColumns(table: Table): string {
  return `可用列：${formatColumnList(columnNames(table))}`;
}

/**
 * 查找列，不存在时抛 FormulaError。
 * side 用于涉及两张表的算子（如 join 的"左表""右表"），用来说明是哪一侧的列。
 */
export function requireColumn(table: Table, name: string, op: string, side?: string): Column {
  const column = table.columns.find((item) => item.name === name);
  if (column === undefined) {
    const prefix = side === undefined ? "" : `${side}的`;
    throw new FormulaError(op, `${prefix}列 "${String(name)}" 不存在，${availableColumns(table)}`);
  }
  return column;
}

export function requireColumns(table: Table, names: readonly string[], op: string, side?: string): Column[] {
  return names.map((name) => requireColumn(table, name, op, side));
}

/**
 * 校验一个必须是非空字符串的规格字段（列名、别名等），返回它本身。
 * label 说明是哪个字段，建议以中文结尾，例如"右表别名（as）"。
 */
export function requireColumnName(value: unknown, op: string, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new FormulaError(op, `${label}必须是非空字符串`);
  }
  return value;
}

/** 断言规格字段是数组，否则抛 FormulaError。label 为英文字段名。 */
export function assertArray(value: unknown, op: string, label: string): void {
  if (!Array.isArray(value)) {
    throw new FormulaError(op, `${label} 必须是数组`);
  }
}

/** 断言规格字段是表格（含 columns 与 rows 两个数组），否则抛 FormulaError。 */
export function assertTable(value: unknown, op: string, label: string): asserts value is Table {
  if (typeof value !== "object" || value === null) {
    throw new FormulaError(op, `${label} 必须是表格（含 columns 与 rows 两个数组）`);
  }
  const candidate = value as Partial<Table>;
  if (!Array.isArray(candidate.columns) || !Array.isArray(candidate.rows)) {
    throw new FormulaError(op, `${label} 必须是表格（含 columns 与 rows 两个数组）`);
  }
}

/** 断言名称列表没有重复，否则抛 FormulaError。 */
export function assertUniqueNames(names: readonly string[], op: string, label: string): void {
  const duplicates = findDuplicateNames(names);
  if (duplicates.length > 0) {
    throw new FormulaError(op, `${label}重复：${formatColumnList(duplicates)}，完整列表：${formatColumnList(names)}`);
  }
}

/** 表达式求值的作用域：base 与当前行字段的合并，行字段覆盖 base。 */
export function scopeOf(base: Record<string, unknown>, row: Row): Record<string, unknown> {
  return { ...base, ...row };
}

/** filter 的真值判定：null、undefined、数值零、""、false 为假，其余为真。数值零包括 Decimal 的零（它是对象，不能直接用 Boolean）。 */
export function isTruthy(value: unknown): boolean {
  if (isDecimal(value)) return !value.isZero();
  return Boolean(value);
}

/** 值能否参与排序与比较：null、undefined、NaN、Infinity、无效 Date 不能（Decimal 总能）。 */
export function isOrderable(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  return true;
}

// 不同类型的值混在一起时按此顺序排列，保证结果确定。数值（number、bigint、Decimal）不分来源，同为一类。
function typeRank(value: unknown): number {
  if (isNumericValue(value)) return 0;
  if (value instanceof Date) return 1;
  if (typeof value === "boolean") return 2;
  if (typeof value === "string") return 3;
  return 4;
}

/**
 * 比较两个值：数值（number、bigint、Decimal 不分来源）与日期按大小，布尔 false 小于 true，字符串按字典序。
 * 无法比较的值（null、undefined、NaN、Infinity、无效 Date）视为最大、排在后面。
 */
export function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const aLast = !isOrderable(a);
  const bLast = !isOrderable(b);
  if (aLast || bLast) return aLast ? (bLast ? 0 : 1) : -1;
  const rankA = typeRank(a);
  const rankB = typeRank(b);
  if (rankA !== rankB) return rankA < rankB ? -1 : 1;
  switch (rankA) {
    case 0:
      return compareNumbers(a, b);
    case 1: {
      const x = (a as Date).getTime();
      const y = (b as Date).getTime();
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 2:
      return a === false ? -1 : 1;
    default: {
      const x = String(a);
      const y = String(b);
      return x < y ? -1 : x > y ? 1 : 0;
    }
  }
}

export interface OrderKey {
  readonly name: string;
  readonly desc?: boolean;
}

/**
 * 按多个字段比较两行。无法比较的值（null、undefined 等）一律排在最后，不受升降序影响，
 * 并且它们之间视为相等（null 与 undefined 都表示"没有值"）。
 * 全部字段相等时返回 0，由调用方借助稳定排序保持原顺序。
 */
export function compareRowsBy(a: Row, b: Row, keys: readonly OrderKey[]): number {
  for (const key of keys) {
    const valueA = a[key.name];
    const valueB = b[key.name];
    const lastA = !isOrderable(valueA);
    const lastB = !isOrderable(valueB);
    // 两个都无法比较：视为相等，继续比较下一个字段。
    if (lastA && lastB) continue;
    if (lastA || lastB) return lastA ? 1 : -1;
    const result = compareValues(valueA, valueB);
    if (result !== 0) return key.desc ? -result : result;
  }
  return 0;
}

/**
 * 把一组取值编码成分组键：相等的值得到相同的键。
 * 数值不分来源：number、bigint 先转成 Decimal 再取十进制文本，与 Decimal 的同一数值是同一个键；
 * null 与 undefined 视为相同；Date 按时间值比较；NaN、Infinity 各自成一个键。
 */
export function groupKey(values: readonly unknown[]): string {
  return JSON.stringify(values.map(encodeKeyValue));
}

function encodeKeyValue(value: unknown): unknown {
  if (isNullish(value)) return null;
  if (value instanceof Date) return { "\u0000d": value.getTime() };
  if (isNumericValue(value)) return { "\u0000n": decimalText(value) };
  return value;
}

/** 多张表格对同一列的类型取公共类型：都为 null 时是 null，否则类型一致取该类型，不一致为 unknown。 */
export function mergeColumnTypes(types: readonly ColumnType[]): ColumnType {
  let merged: ColumnType = "null";
  for (const type of types) {
    if (type === "null") continue;
    if (merged !== "null" && merged !== type) return "unknown";
    merged = type;
  }
  return merged;
}
