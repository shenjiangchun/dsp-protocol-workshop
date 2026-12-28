// 表格数据结构与列类型推断。
//
// 约定：表格是不可变的。本文件的辅助函数与 src/formula 下的所有算子都只返回新表格，
// 不会修改传入的表格、列定义或行对象。

import { FormulaError } from "./errors.ts";

/** 列类型。null 表示整列都是空值；unknown 表示类型无法判定或多种类型混合。 */
export type ColumnType = "string" | "number" | "boolean" | "date" | "null" | "unknown";

export interface Column {
  name: string;
  type: ColumnType;
}

/** 行对象：键为列名。 */
export type Row = Record<string, unknown>;

export interface Table {
  columns: Column[];
  rows: Row[];
}

/** 值是否为 null 或 undefined（表格中两者都表示"没有值"）。 */
export function isNullish(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

/** 是否为有效的 Date 对象。 */
export function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

// ISO 8601：YYYY-MM-DD，可带时间（时分、时分秒、小数秒）与时区（Z 或 ±HH:MM）。
const ISO_DATE_STRING = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** 是否为 ISO 日期字符串（YYYY-MM-DD，或带时间的完整形式）。 */
export function isIsoDateString(value: unknown): value is string {
  return typeof value === "string" && ISO_DATE_STRING.test(value) && !Number.isNaN(Date.parse(value));
}

function isDateLike(value: unknown): boolean {
  return value instanceof Date ? isValidDate(value) : isIsoDateString(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && !Number.isNaN(value);
}

/**
 * 是否为十进制定点数。它由表达式模块提供（expr 的 Decimal），数值一旦进入表运算就是这种类型；
 * 而 core 不能依赖 expr，所以和引擎一样按形状判断：带有 cmp、add、isZero 这几个它特有的方法的对象。
 */
function isDecimalLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<"cmp" | "add" | "isZero", unknown>>;
  return typeof candidate.cmp === "function" && typeof candidate.add === "function" && typeof candidate.isZero === "function";
}

/** 是否为数值：JS 的 number（不含 NaN）或十进制定点数。 */
function isNumberValue(value: unknown): boolean {
  return isFiniteNumber(value) || isDecimalLike(value);
}

/**
 * 推断一组值的列类型。
 *
 * - 全是字符串为 string，全是数字（不含 NaN）为 number，十进制定点数也算 number，全是布尔为 boolean；
 * - 全是 Date 或 ISO 日期字符串为 date（ISO 日期串优先于 string 判定）；
 * - 全为 null 或 undefined 为 null；混合了 null 与某一种类型时取那一种类型；
 * - 其余情况为 unknown；空数组没有信息，同样为 unknown。
 */
export function inferColumnType(values: readonly unknown[]): ColumnType {
  if (values.length === 0) return "unknown";
  const present = values.filter((value) => !isNullish(value));
  if (present.length === 0) return "null";
  if (present.every(isDateLike)) return "date";
  if (present.every((value) => typeof value === "string")) return "string";
  if (present.every(isNumberValue)) return "number";
  if (present.every((value) => typeof value === "boolean")) return "boolean";
  return "unknown";
}

/**
 * 由对象数组构造表格。
 * 未给 columns 时按首次出现的键推断列，类型取全部值的公共类型（见 inferColumnType）。
 * 给了 columns 时原样采用（列对象会被复制，重复列名抛 FormulaError）。
 */
export function tableFromRows(rows: readonly Row[], columns?: readonly Column[]): Table {
  if (columns !== undefined) {
    const copied = columns.map((column) => ({ name: column.name, type: column.type }));
    assertNoDuplicateColumns({ columns: copied, rows: [] }, "tableFromRows");
    return { columns: copied, rows: [...rows] };
  }
  const names: string[] = [];
  const valuesByKey = new Map<string, unknown[]>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      let values = valuesByKey.get(key);
      if (values === undefined) {
        values = [];
        valuesByKey.set(key, values);
        names.push(key);
      }
      values.push(row[key]);
    }
  }
  return {
    columns: names.map((name) => ({ name, type: inferColumnType(valuesByKey.get(name) ?? []) })),
    rows: [...rows],
  };
}

/** 表格的全部列名（按列顺序）。 */
export function columnNames(table: Table): string[] {
  return table.columns.map((column) => column.name);
}

export function findColumn(table: Table, name: string): Column | undefined {
  return table.columns.find((column) => column.name === name);
}

/** 返回重复出现的列名，按首次重复出现的顺序，每个只出现一次。 */
export function findDuplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) duplicates.add(name);
    else seen.add(name);
  }
  return [...duplicates];
}

/** 把列名列表格式化为 "a"、"b" 的形式，用于错误信息。 */
export function formatColumnList(names: readonly string[]): string {
  return names.length === 0 ? "（无列）" : names.map((name) => `"${name}"`).join("、");
}

function requireNonEmpty(value: unknown, op: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new FormulaError(op, `${label}必须是非空字符串`);
  }
}

/** 复制列定义（新的数组与新的列对象）。 */
export function cloneColumns(table: Table): Column[] {
  return table.columns.map((column) => ({ name: column.name, type: column.type }));
}

function copyTable(table: Table): Table {
  return { columns: cloneColumns(table), rows: [...table.rows] };
}

/** 第 index 列的列名；序号超出范围时抛 FormulaError 并列出可用列。 */
export function columnNameAt(table: Table, index: number, op = "columnNameAt"): string {
  const column = table.columns[index];
  if (column === undefined) {
    throw new FormulaError(
      op,
      `列序号 ${String(index)} 超出范围（共 ${table.columns.length} 列），可用列：${formatColumnList(columnNames(table))}`,
    );
  }
  return column.name;
}

/**
 * 把列 from 改名为 to，返回新表格：列的位置与类型不变，每一行的键同步改名。
 * from 不存在、to 为空或与已有列重复时抛 FormulaError。
 */
export function renameColumn(table: Table, from: string, to: string): Table {
  const source = findColumn(table, from);
  if (source === undefined) {
    throw new FormulaError("renameColumn", `列 "${from}" 不存在，无法改名，可用列：${formatColumnList(columnNames(table))}`);
  }
  requireNonEmpty(to, "renameColumn", "新列名");
  if (from === to) return copyTable(table);
  if (findColumn(table, to) !== undefined) {
    throw new FormulaError("renameColumn", `改名后的列 "${to}" 与已有列重复，可用列：${formatColumnList(columnNames(table))}`);
  }
  return {
    columns: table.columns.map((column) => (column.name === from ? { name: to, type: source.type } : { ...column })),
    rows: table.rows.map((row) => renameKey(row, from, to)),
  };
}

function renameKey(row: Row, from: string, to: string): Row {
  if (!Object.hasOwn(row, from)) return row;
  // 用 fromEntries 逐键构造，保持键的原有顺序。
  return Object.fromEntries(Object.keys(row).map((key) => [key === from ? to : key, row[key]]));
}

/**
 * 只保留 names 中列出的列并按该顺序排列，返回新表格。
 * 列不存在或 names 有重复时抛 FormulaError。
 */
export function projectColumns(table: Table, names: readonly string[], op = "projectColumns"): Table {
  const columns = names.map((name) => {
    const column = findColumn(table, name);
    if (column === undefined) {
      throw new FormulaError(op, `列 "${name}" 不存在，可用列：${formatColumnList(columnNames(table))}`);
    }
    return { name: column.name, type: column.type };
  });
  const duplicates = findDuplicateNames(names);
  if (duplicates.length > 0) {
    throw new FormulaError(op, `列重复：${formatColumnList(duplicates)}`);
  }
  return { columns, rows: table.rows.map((row) => Object.fromEntries(names.map((name) => [name, row[name]]))) };
}

/** 表格的行数。 */
export function tableLength(table: Table): number {
  return table.rows.length;
}

/** 断言表格没有重复列名，否则抛 FormulaError（信息中列出重复的列名与全部列）。 */
export function assertNoDuplicateColumns(table: Table, op = "assertNoDuplicateColumns"): void {
  const duplicates = findDuplicateNames(columnNames(table));
  if (duplicates.length > 0) {
    throw new FormulaError(
      op,
      `列名重复：${formatColumnList(duplicates)}，当前列：${formatColumnList(columnNames(table))}`,
    );
  }
}
