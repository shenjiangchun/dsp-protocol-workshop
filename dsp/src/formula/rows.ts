// 行级算子：select（取列并改名）、filter（过滤）、limit（截取）、union（纵向拼接）。

import type { Column, ColumnType, Row, Table } from "../core/table.ts";
import { assertNoDuplicateColumns, cloneColumns, findDuplicateNames, formatColumnList } from "../core/table.ts";
import { normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { assertArray, assertTable, isTruthy, mergeColumnTypes, requireColumn, requireColumnName, scopeOf } from "./shared.ts";
import type { EvalExpr, FilterOp, LimitOp, SelectOp, UnionOp } from "./types.ts";

/** [源列名, 输出列名] */
type Pick = readonly [string, string];

function projectRow(row: Row, picks: readonly Pick[]): Row {
  return Object.fromEntries(picks.map(([from, to]) => [to, row[from]]));
}

/** 按给定顺序取列并可改名。引用不存在的列、改名后列名重复时抛 FormulaError。 */
export function runSelect(input: Table, spec: SelectOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.columns, "select", "columns");
  const source = normalizeTable(input, "select");
  const columns: Column[] = [];
  const picks: Pick[] = [];
  for (const pick of spec.columns) {
    if (typeof pick !== "object" || pick === null) {
      throw new FormulaError("select", "columns 的每一项必须是 { name, as? } 对象");
    }
    const column = requireColumn(source, pick.name, "select");
    const name = pick.as === undefined ? column.name : requireColumnName(pick.as, "select", `列 "${column.name}" 的别名（as）`);
    columns.push({ name, type: column.type });
    picks.push([column.name, name]);
  }
  const duplicates = findDuplicateNames(columns.map((column) => column.name));
  if (duplicates.length > 0) {
    throw new FormulaError("select", `取列后列名重复：${formatColumnList(duplicates)}，结果列：${formatColumnList(columns.map((column) => column.name))}`);
  }
  return { columns, rows: source.rows.map((row) => projectRow(row, picks)) };
}

/** 对每行求值 where，结果为真才保留；null、undefined、数值零、""、false 视为假。 */
export function runFilter(input: Table, spec: FilterOp, evalExpr: EvalExpr, base: Record<string, unknown>): Table {
  const { where } = spec;
  if (typeof where !== "string" || where.trim() === "") {
    throw new FormulaError("filter", "必须提供过滤条件 where（表达式）");
  }
  const source = normalizeTable(input, "filter");
  const rows = source.rows.filter((row) => isTruthy(evalExpr(where, scopeOf(base, row))));
  return { columns: cloneColumns(source), rows };
}

/** 取从 offset 开始的 count 行（offset 默认 0）。count、offset 必须是非负整数。 */
export function runLimit(input: Table, spec: LimitOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  const { count, offset = 0 } = spec;
  if (!Number.isInteger(count) || count < 0) {
    throw new FormulaError("limit", `count 必须是非负整数，实际为 ${String(count)}`);
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new FormulaError("limit", `offset 必须是非负整数，实际为 ${String(offset)}`);
  }
  const source = normalizeTable(input, "limit");
  return { columns: cloneColumns(source), rows: source.rows.slice(offset, offset + count) };
}

/** 把输入与各表格按顺序纵向拼接；列取并集并按首次出现排序，某表格没有的列填 null。各表格的数值同样规范成 Decimal。 */
export function runUnion(input: Table, spec: UnionOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.with, "union", "with");
  const given: Table[] = [input];
  spec.with.forEach((table, index) => {
    assertTable(table, "union", `with[${index}]`);
    given.push(table);
  });
  for (const table of given) {
    assertNoDuplicateColumns(table, "union");
  }
  const tables = given.map((table, index) => normalizeTable(table, "union", index === 0 ? "" : `with[${index - 1}] 的`));
  const names: string[] = [];
  const typesByName = new Map<string, ColumnType[]>();
  for (const table of tables) {
    for (const column of table.columns) {
      let types = typesByName.get(column.name);
      if (types === undefined) {
        types = [];
        typesByName.set(column.name, types);
        names.push(column.name);
      }
      types.push(column.type);
    }
  }
  const columns = names.map((name) => ({ name, type: mergeColumnTypes(typesByName.get(name) ?? []) }));
  const rows = tables.flatMap((table) => {
    const owned = new Set(table.columns.map((column) => column.name));
    return table.rows.map((row) => Object.fromEntries(names.map((name) => [name, owned.has(name) ? row[name] : null])));
  });
  return { columns, rows };
}
