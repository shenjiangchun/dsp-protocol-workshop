// unpivot 算子：行列互转。把 columns 列的每一列变成一行。
//
// <unpivot columns="q1,q2,q3" name="quarter" value="sales"/>：输入的每一行变成多行，没被列出的列原样保留，
// name 列的值是被列出的列名，value 列的值是该列在这一行上的取值（空值也产出一行）。
// 输出列顺序：没被列出的列按原顺序在前，然后是 name、value。value 列的类型取各被列出列的公共类型。

import type { Column, Row, Table } from "../core/table.ts";
import { normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { assertArray, assertUniqueNames, mergeColumnTypes, requireColumnName, requireColumns } from "./shared.ts";
import type { EvalExpr, UnpivotOp } from "./types.ts";

/** 行列互转。columns 为空、列不存在或重复、name 或 value 为空、转换后的列名重复时抛 FormulaError。 */
export function runUnpivot(input: Table, spec: UnpivotOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertArray(spec.columns, "unpivot", "columns");
  const source = normalizeTable(input, "unpivot");
  if (spec.columns.length === 0) {
    throw new FormulaError("unpivot", "必须至少提供一个要转换的列 columns");
  }
  const listed = requireColumns(source, spec.columns, "unpivot");
  assertUniqueNames(spec.columns, "unpivot", "columns 中的列");
  const name = requireColumnName(spec.name, "unpivot", "列名（name）");
  const value = requireColumnName(spec.value, "unpivot", "取值列（value）");
  const listedNames = new Set(listed.map((column) => column.name));
  const kept = source.columns.filter((column) => !listedNames.has(column.name));
  const columns: Column[] = [
    ...kept.map((column) => ({ name: column.name, type: column.type })),
    { name, type: "string" },
    { name: value, type: mergeColumnTypes(listed.map((column) => column.type)) },
  ];
  assertUniqueNames(columns.map((column) => column.name), "unpivot", "转换后的列");

  const rows = source.rows.flatMap((row): Row[] => {
    const rest = Object.fromEntries(kept.map((column) => [column.name, row[column.name]]));
    return listed.map((column) => ({ ...rest, [name]: column.name, [value]: row[column.name] }));
  });
  return { columns, rows };
}
