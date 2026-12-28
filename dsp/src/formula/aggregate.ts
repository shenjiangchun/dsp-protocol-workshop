// aggregate 算子：分组聚合（sum/count/countDistinct/avg/min/max/first/last）。
// 数值一律按十进制数（Decimal）计算：进入聚合的 number、bigint 先规范，计数与求和的结果也是 Decimal。

import type { Column, ColumnType, Row, Table } from "../core/table.ts";
import { isNullish } from "../core/table.ts";
import { Decimal } from "../expr/decimal.ts";
import { asDecimal, normalizeTable, normalized, sumOf, withinLimit } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import {
  assertArray,
  assertUniqueNames,
  availableColumns,
  compareRowsBy,
  compareValues,
  groupKey,
  isOrderable,
  requireColumn,
  requireColumnName,
  requireColumns,
} from "./shared.ts";
import type { AggregateColumn, AggregateFunc, AggregateOp, EvalExpr } from "./types.ts";

const AGGREGATE_FUNCS: readonly string[] = ["sum", "count", "countDistinct", "avg", "min", "max", "first", "last"];

interface ResolvedAggregate {
  readonly func: AggregateFunc;
  readonly as: string;
  readonly field?: Column;
  readonly orderBy?: Column;
  readonly type: ColumnType;
}

function isNumericResult(func: string): boolean {
  return func === "sum" || func === "count" || func === "countDistinct" || func === "avg";
}

function describeValue(value: unknown): string {
  if (value instanceof Date) return "Date";
  if (Array.isArray(value)) return "数组";
  if (typeof value === "object" && value !== null) return "对象";
  return `${typeof value} 类型的值 ${JSON.stringify(value) ?? String(value)}`;
}

/**
 * 对一组取值做聚合。聚合忽略 null 与 undefined：
 * sum/avg/min/max 在没有有效值时为 null，count 为 0。
 * 进入聚合的 number、bigint 先规范成 Decimal（NaN、Infinity 按空值处理），数值字符串仍然是文本：
 * sum/avg 遇到数值以外的非空值时抛 FormulaError；min/max 忽略无法比较的值。
 */
export function aggregateValues(func: AggregateFunc, values: readonly unknown[], op: string, field: string): unknown {
  const label = `列 "${field}" 的`;
  const present: unknown[] = [];
  for (const value of values) {
    const converted = normalized(value, op, label);
    if (!isNullish(converted)) present.push(converted);
  }
  switch (func) {
    case "count":
      return Decimal.from(present.length);
    case "countDistinct":
      return Decimal.from(new Set(present.map((value) => groupKey([value]))).size);
    case "sum":
    case "avg": {
      const numbers: Decimal[] = [];
      for (const value of present) {
        const number = asDecimal(value);
        if (number === null) {
          throw new FormulaError(op, `列 "${field}" 含${describeValue(value)}，无法执行 ${func}`);
        }
        numbers.push(number);
      }
      const total = sumOf(numbers, op, label);
      if (total === null || func === "sum") return total;
      return withinLimit(op, label, () => total.div(Decimal.from(numbers.length)));
    }
    case "min":
    case "max": {
      const comparable = present.filter(isOrderable);
      if (comparable.length === 0) return null;
      const wantSmaller = func === "min";
      return comparable.reduce((best, value) => ((compareValues(value, best) < 0) === wantSmaller ? value : best));
    }
    case "first":
    case "last": {
      if (present.length === 0) return null;
      return func === "first" ? present[0] ?? null : present[present.length - 1] ?? null;
    }
    default:
      throw new FormulaError(op, `不支持的聚合函数 ${String(func)}，可用函数：${AGGREGATE_FUNCS.join("、")}`);
  }
}

function resolveAggregate(input: Table, column: AggregateColumn): ResolvedAggregate {
  const { func } = column;
  if (typeof func !== "string" || !AGGREGATE_FUNCS.includes(func)) {
    throw new FormulaError("aggregate", `不支持的聚合函数 ${String(func)}，可用函数：${AGGREGATE_FUNCS.join("、")}`);
  }
  const as = requireColumnName(column.as, "aggregate", "聚合列的输出名（as）");
  const field = column.field === undefined ? undefined : requireColumn(input, column.field, "aggregate");
  if (field === undefined) {
    if (func !== "count") {
      throw new FormulaError("aggregate", `聚合函数 ${func}（输出列 "${as}"）必须提供 field，${availableColumns(input)}`);
    }
    return { func: func as AggregateFunc, as, type: "number" };
  }
  // orderBy 只对 first/last 有意义，其他函数忽略它。
  const needsOrder = func === "first" || func === "last";
  const orderBy = needsOrder && column.orderBy !== undefined ? requireColumn(input, column.orderBy, "aggregate") : undefined;
  return { func: func as AggregateFunc, as, field, orderBy, type: isNumericResult(func) ? "number" : field.type };
}

function computeAggregate(aggregate: ResolvedAggregate, rows: readonly Row[]): unknown {
  const field = aggregate.field;
  if (field === undefined) return Decimal.from(rows.length); // 不带 field 的 count：统计行数
  const orderBy = aggregate.orderBy;
  const ordered = orderBy === undefined ? rows : [...rows].sort((a, b) => compareRowsBy(a, b, [{ name: orderBy.name }]));
  return aggregateValues(aggregate.func, ordered.map((row) => row[field.name]), "aggregate", field.name);
}

/**
 * 分组聚合。输出列顺序：分组列在前，聚合列按声明顺序；组按首次出现的顺序排列。
 * groupBy 为空数组时输出一行（空表格也一样）；有分组而表格为空时输出空表格。
 * 分组键不分数值的来源：数据源的 1 与表达式的 Decimal 1 落到同一组。
 */
export function runAggregate(input: Table, spec: AggregateOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.groupBy, "aggregate", "groupBy");
  assertArray(spec.columns, "aggregate", "columns");
  const source = normalizeTable(input, "aggregate");
  const groupColumns = requireColumns(source, spec.groupBy, "aggregate");
  assertUniqueNames(spec.groupBy, "aggregate", "groupBy 中的列");
  const aggregates = spec.columns.map((column) => resolveAggregate(source, column));

  const columns: Column[] = [
    ...groupColumns.map((column) => ({ name: column.name, type: column.type })),
    ...aggregates.map((aggregate) => ({ name: aggregate.as, type: aggregate.type })),
  ];
  assertUniqueNames(columns.map((column) => column.name), "aggregate", "聚合结果的列");

  const groups = new Map<string, Row[]>();
  const keyNames = groupColumns.map((column) => column.name);
  for (const row of source.rows) {
    const key = groupKey(keyNames.map((name) => row[name]));
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [row]);
    else members.push(row);
  }
  if (groupColumns.length === 0 && groups.size === 0) {
    groups.set("[]", []); // 无分组时空表格也输出一行
  }

  const rows = [...groups.values()].map((members) => {
    const first = members[0];
    return Object.fromEntries([
      ...keyNames.map((name) => [name, first === undefined ? null : first[name] ?? null]),
      ...aggregates.map((aggregate) => [aggregate.as, computeAggregate(aggregate, members)]),
    ]);
  });
  return { columns, rows };
}
