// unnest 算子：把数组展开成行。
//
// - 不给 field：输入的每一行是数组的一个元素（循环的产物在循环外就是这种数组，没有产出的轮次对应 null）。
//   元素是数组时展开它，每个元素成为一行；是对象时它自己成为一行；是标量时包成 { value: 标量 }；
//   是表格时取它的各行（用 repeat 分批取数时，循环产物是表格组成的数组）。空值元素跳过。
// - 给 field：字段路径（列名.字段名，协议限定最多三层），对每一行取这个字段里的数组，每个元素成为一行，空值得零行。
//   元素是对象时这一行就是这个对象，不再带父行的其他列；是标量时这一行是父行去掉这个字段、
//   再加上以字段名最后一段为列名的这个元素。
//
// 产出的行同样规范成 Decimal。列按输出里各行的键推断（首次出现的顺序），与 tableFromRows 一致。

import { isNullish, tableFromRows, type Column, type Row, type Table } from "../core/table.ts";
import { isDecimal } from "../expr/decimal.ts";
import { normalizeRow, normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { requireColumn, requireColumnName } from "./shared.ts";
import type { EvalExpr, UnnestOp } from "./types.ts";

/** 是否为普通对象：不是 null、数组、日期与十进制数。展开时它直接作为一行。 */
function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date) && !isDecimal(value);
}

function isTableLike(value: unknown): value is Table {
  return isRecord(value) && Array.isArray(value.columns) && Array.isArray(value.rows);
}

/** 一个取值变成一行：对象就是它本身，标量包成 { value }；空值得 null（跳过）。 */
function rowOf(value: unknown): Row | null {
  if (isNullish(value)) return null;
  return isRecord(value) ? value : { value };
}

/** 不给 field：输入的每一行是数组的一个元素，逐个展开。 */
function expandElements(elements: readonly unknown[]): Row[] {
  const rows: Row[] = [];
  for (const element of elements) {
    // 循环里没有产出的轮次是 null：跳过。
    if (isNullish(element)) continue;
    if (isTableLike(element)) {
      rows.push(...element.rows);
      continue;
    }
    for (const item of Array.isArray(element) ? element : [element]) {
      const row = rowOf(item);
      if (row !== null) rows.push(row);
    }
  }
  return rows;
}

/** 字段路径按 "." 切开，每一段都要有名字。 */
function fieldPath(field: string, op: string): string[] {
  const path = field.split(".");
  if (path.some((segment) => segment.trim() === "")) {
    throw new FormulaError(op, `字段路径 "${field}" 不合法：用 "." 分隔列名与字段名，每一段都要有名字`);
  }
  return path;
}

/** 沿路径找到拥有最后一段键的对象；中途没有值或不是对象时得 null（这一行不产出任何行）。 */
function holderOf(row: Row, path: readonly string[]): Row | null {
  let current: unknown = row;
  for (const segment of path.slice(0, -1)) {
    current = isRecord(current) ? current[segment] : undefined;
  }
  return isRecord(current) ? current : null;
}

function omitKey(row: Row, key: string): Row {
  return Object.fromEntries(Object.keys(row)
    .filter((name) => name !== key)
    .map((name) => [name, row[name]]));
}

/** 父行去掉 path 指向的键：返回新的行，路径上的各级对象也是新的，原对象不被修改。 */
function omitPath(row: Row, path: readonly string[]): Row {
  const [head, ...rest] = path;
  if (head === undefined) return row;
  const inner = row[head];
  if (rest.length === 0 || !isRecord(inner)) return omitKey(row, head);
  return { ...row, [head]: omitPath(inner, rest) };
}

/** 没有展开出任何行时，列按“父行去掉字段、再加上以最后一段命名的列”给出；新列没有取值，类型为 unknown。 */
function emptyColumns(table: Table, path: readonly string[]): Column[] {
  const leaf = path[path.length - 1] ?? "";
  const kept = table.columns.filter((column) => column.name !== leaf || path.length > 1);
  const columns = kept.map((column) => ({ name: column.name, type: column.type }));
  return columns.some((column) => column.name === leaf) ? columns : [...columns, { name: leaf, type: "unknown" }];
}

/** 把数组展开成行。field 不是非空字符串、第一段不是输入的列、或字段的取值不是数组时抛 FormulaError。 */
export function runUnnest(input: Table, spec: UnnestOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  if (spec.field === undefined) {
    // 不先规范整张表：这里的“行”是数组的元素，可能是标量或空值而不是行对象；展开出的行在最后统一规范。
    return tableFromRows(expandElements(input.rows).map((row) => normalizeRow(row, "unnest")));
  }

  const source = normalizeTable(input, "unnest");
  const field = requireColumnName(spec.field, "unnest", "字段路径（field）");
  const path = fieldPath(field, "unnest");
  requireColumn(source, path[0] ?? "", "unnest");
  const leaf = path[path.length - 1] ?? "";
  const rows: Row[] = [];
  for (const row of source.rows) {
    const list = holderOf(row, path)?.[leaf];
    if (isNullish(list)) continue; // 空值得零行
    if (!Array.isArray(list)) {
      throw new FormulaError("unnest", `列 "${field}" 的取值不是数组，无法展开`);
    }
    for (const element of list) {
      if (isNullish(element)) continue; // 空值元素跳过
      rows.push(isRecord(element) ? element : { ...omitPath(row, path), [leaf]: element });
    }
  }
  const expanded = rows.map((row) => normalizeRow(row, "unnest"));
  return expanded.length === 0 ? { columns: emptyColumns(source, path), rows: [] } : tableFromRows(expanded);
}
