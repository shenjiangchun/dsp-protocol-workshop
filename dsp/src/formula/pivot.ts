// pivot 算子：按 rows 分组，把 columns 列的每个取值变成一列，列里的值是对 value 的聚合。

import type { Column, ColumnType, Table } from "../core/table.ts";
import { isNullish, isValidDate } from "../core/table.ts";
import { normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { aggregateValues } from "./aggregate.ts";
import { assertArray, assertUniqueNames, groupKey, requireColumn, requireColumns } from "./shared.ts";
import type { EvalExpr, PivotAgg, PivotOp } from "./types.ts";

const PIVOT_AGGS: readonly string[] = ["sum", "count", "avg", "min", "max"];

/** 取值的字符串形式作为新列名；null/undefined 统一为 "null"，Date 用 ISO 字符串，Decimal 用十进制文本。 */
function pivotColumnName(value: unknown): string {
  if (isNullish(value)) return "null";
  if (value instanceof Date) return isValidDate(value) ? value.toISOString() : String(value);
  return String(value);
}

interface PivotGroup {
  /** 分组列的取值（按 rows 顺序）。 */
  readonly keys: unknown[];
  /** 新列名 → 该组内落入此列的全部 value 取值。 */
  readonly cells: Map<string, unknown[]>;
}

/**
 * 透视表。输出列顺序：rows 中的列在前，新列按取值首次出现的顺序排在后面。
 * 新列名与 rows 里的列名冲突、或多个不同取值映射到同一个列名时抛 FormulaError。
 * 输入的数值规范成 Decimal 后再分组与聚合：数据源的 1 与表达式的 Decimal 1 落在同一行、同一列。
 */
export function runPivot(input: Table, spec: PivotOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.rows, "pivot", "rows");
  const source = normalizeTable(input, "pivot");
  const rowColumns = requireColumns(source, spec.rows, "pivot");
  assertUniqueNames(spec.rows, "pivot", "rows 中的列");
  const valueSource = requireColumn(source, spec.value, "pivot");
  const columnSource = requireColumn(source, spec.columns, "pivot");
  const agg = spec.agg ?? "sum";
  if (typeof agg !== "string" || !PIVOT_AGGS.includes(agg)) {
    throw new FormulaError("pivot", `不支持的聚合方式 ${String(agg)}，可用：${PIVOT_AGGS.join("、")}`);
  }
  const aggType: ColumnType = agg === "min" || agg === "max" ? valueSource.type : "number";

  const rowNames = rowColumns.map((column) => column.name);
  const rowNameSet = new Set(rowNames);
  const groups = new Map<string, PivotGroup>();
  const columnOrder: string[] = [];
  // 新列名 → 首次出现时取值的分组键，用来发现"多个取值映射到同一个列名"。
  const sourceKeyByName = new Map<string, string>();

  for (const row of source.rows) {
    const keys = rowNames.map((name) => row[name]);
    const groupKeyString = groupKey(keys);
    let group = groups.get(groupKeyString);
    if (group === undefined) {
      group = { keys, cells: new Map() };
      groups.set(groupKeyString, group);
    }

    const raw = row[columnSource.name];
    const name = pivotColumnName(raw);
    if (rowNameSet.has(name)) {
      throw new FormulaError("pivot", `列 "${columnSource.name}" 的取值 "${name}" 转成的新列名与 rows 中的列重复`);
    }
    const sourceKey = groupKey([raw]);
    const known = sourceKeyByName.get(name);
    if (known === undefined) {
      sourceKeyByName.set(name, sourceKey);
      columnOrder.push(name);
    } else if (known !== sourceKey) {
      throw new FormulaError("pivot", `列 "${columnSource.name}" 的多个不同取值映射到了同一个列名 "${name}"`);
    }

    const cell = group.cells.get(name);
    if (cell === undefined) group.cells.set(name, [row[valueSource.name]]);
    else cell.push(row[valueSource.name]);
  }

  const columns: Column[] = [
    ...rowColumns.map((column) => ({ name: column.name, type: column.type })),
    ...columnOrder.map((name) => ({ name, type: aggType })),
  ];
  const rows = [...groups.values()].map((group) =>
    Object.fromEntries([
      ...rowNames.map((name, index) => [name, group.keys[index] ?? null]),
      ...columnOrder.map((name) => [name, aggregateValues(agg as PivotAgg, group.cells.get(name) ?? [], "pivot", valueSource.name)]),
    ]),
  );
  return { columns, rows };
}
