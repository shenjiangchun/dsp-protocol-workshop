// sort 算子：稳定排序。

import type { Table } from "../core/table.ts";
import { cloneColumns } from "../core/table.ts";
import { normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { assertArray, compareRowsBy, requireColumn, type OrderKey } from "./shared.ts";
import type { EvalExpr, SortOp } from "./types.ts";

/**
 * 稳定排序：依次按 by 中的字段排序（desc 为 true 时降序），字段相等的行保持原有顺序。
 * null 与 undefined（以及 NaN）一律排在最后，不论升降序。数值按十进制数比较，不分来源。
 */
export function runSort(input: Table, spec: SortOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.by, "sort", "by");
  const source = normalizeTable(input, "sort");
  const keys: OrderKey[] = spec.by.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new FormulaError("sort", "by 的每一项必须是 { field, desc? } 对象");
    }
    const column = requireColumn(source, item.field, "sort");
    return { name: column.name, desc: item.desc === true };
  });
  // Array.prototype.sort 自 ES2019 起保证稳定。
  const rows = [...source.rows].sort((a, b) => compareRowsBy(a, b, keys));
  return { columns: cloneColumns(source), rows };
}
