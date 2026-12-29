// 声明式表运算算子：规格类型与统一入口 runFormula。
//
// 每个算子都是纯函数 (input, spec, evalExpr, base) => Table，返回新表格而不修改输入。
// 算子里的表达式（过滤条件、派生列取值等）由外部求值器 evalExpr 求值，
// scope 为 base 与当前行字段的合并（行字段覆盖 base）。
//
// 数值规则：值一旦进入表运算就是十进制数（Decimal）。每个算子的入口都把输入表格里的 number、bigint 规范成 Decimal，
// 算出来的数（求和、计数、名次、行号）也是 Decimal，所以 formula 产出的表格里数值列只有一种类型（见 decimal.ts）。

import type { Table } from "../core/table.ts";
import { runAggregate } from "./aggregate.ts";
import { normalizeTable } from "./decimal.ts";
import { runDerive } from "./derive.ts";
import { FormulaError } from "./errors.ts";
import { runJoin } from "./join.ts";
import { runPivot } from "./pivot.ts";
import { runFilter, runLimit, runSelect, runUnion } from "./rows.ts";
import { runSort } from "./sort.ts";
import { runUnnest } from "./unnest.ts";
import { runUnpivot } from "./unpivot.ts";

/** 表达式求值器：在 scope 上对 expr 求值。 */
export type EvalExpr = (expr: string, scope: Record<string, unknown>) => unknown;

export type WindowFunc = "lag" | "lead" | "rank" | "denseRank" | "rowNumber" | "share" | "runningSum";

export type AggregateFunc = "sum" | "count" | "countDistinct" | "avg" | "min" | "max" | "first" | "last";

export type PivotAgg = "sum" | "count" | "avg" | "min" | "max";

export type JoinKind = "inner" | "left" | "outer";

export interface SelectColumn {
  name: string;
  as?: string;
}

/** 按给定顺序取列并可改名；引用不存在的列名时抛 FormulaError。 */
export interface SelectOp {
  op: "select";
  columns: SelectColumn[];
}

/** 对每行求值 where，结果为真才保留。 */
export interface FilterOp {
  op: "filter";
  where: string;
}

/**
 * 新增一列。
 * - 给 value：逐行求值；
 * - 给 func：窗口函数。lag/lead 取窗口内某一行的 expr 求值结果；rank/denseRank/rowNumber 取名次或行号；
 *   share 是本行的值 ÷ 分区内的和（和为 0 或空得 null）；runningSum 是分区内按 orderBy 的累计和（跳过空值）。
 * 窗口函数必须给 orderBy（rowNumber 与 share 除外）；lag/lead/share/runningSum 还必须给 expr。
 * orderDesc 决定 orderBy 的方向：省略时 rank/denseRank 按降序（最大值名次为 1），其余按升序。
 */
export interface DeriveOp {
  op: "derive";
  name: string;
  value?: string;
  func?: WindowFunc;
  expr?: string;
  partitionBy?: string[];
  orderBy?: string;
  /** orderBy 的方向：true 降序、false 升序；省略时 rank/denseRank 降序，其余升序。 */
  orderDesc?: boolean;
  offset?: number;
}

/** 哈希关联，左表是输入。两侧同名的右表列改名为 `${as}.${列名}`，关联列保留左表的名字。 */
export interface JoinOp {
  op: "join";
  with: Table;
  as: string;
  on: string[];
  kind: JoinKind;
  /** 关联基数（决策 D176）：one-to-one 与 many-to-one 要求右表键唯一，重复键报错。 */
  cardinality?: "one-to-one" | "many-to-one" | "one-to-many";
}

export interface AggregateColumn {
  func: AggregateFunc;
  /** 聚合的字段；只有 count 可以省略（省略时统计行数）。 */
  field?: string;
  as: string;
  /** 仅 first/last 使用：按该列稳定排序后再取值。 */
  orderBy?: string;
}

/** 分组聚合；groupBy 为空数组时输出一行。 */
export interface AggregateOp {
  op: "aggregate";
  groupBy: string[];
  columns: AggregateColumn[];
}

export interface SortField {
  field: string;
  desc?: boolean;
}

/** 稳定排序；null 与 undefined 一律排在最后。 */
export interface SortOp {
  op: "sort";
  by: SortField[];
}

/** 按 rows 分组，把 columns 列的每个取值变成一列，值为对 value 的聚合。 */
export interface PivotOp {
  op: "pivot";
  rows: string[];
  columns: string;
  value: string;
  agg?: PivotAgg;
}

/** 行列互转：把 columns 列的每一列变成一行。没被列出的列原样保留，name 列的值是被列出的列名，value 列的值是该列在这一行上的取值。 */
export interface UnpivotOp {
  op: "unpivot";
  columns: string[];
  name: string;
  value: string;
}

export interface LimitOp {
  op: "limit";
  count: number;
  offset?: number;
}

/** 把输入与各表格按顺序纵向拼接，列取并集，缺失的列填 null。 */
export interface UnionOp {
  op: "union";
  with: Table[];
}

/**
 * 把数组展开成行。
 * - 不给 field：输入的每一行是数组的一个元素。元素是数组时展开它，每个元素成为一行；是对象时它自己成为一行；
 *   是标量时包成 { value: 标量 }。空值元素跳过。
 * - 给 field（字段路径，如 out.data）：对每一行取这个字段里的数组，每个元素成为一行，空值得零行。
 */
export interface UnnestOp {
  op: "unnest";
  field?: string;
}

/** 全部算子的规格联合类型，以 op 为判别字段。 */
export type FormulaOp =
  | SelectOp
  | FilterOp
  | DeriveOp
  | JoinOp
  | AggregateOp
  | SortOp
  | PivotOp
  | UnpivotOp
  | LimitOp
  | UnionOp
  | UnnestOp;

export type FormulaOpName = FormulaOp["op"];

export type FormulaOpSpec<N extends FormulaOpName> = Extract<FormulaOp, { op: N }>;

/** 算子函数的类型：按 op 名 N 取对应的规格类型。 */
export type FormulaOpFn<N extends FormulaOpName = FormulaOpName> = (
  input: Table,
  spec: FormulaOpSpec<N>,
  evalExpr: EvalExpr,
  base: Record<string, unknown>,
) => Table;

/** 全部算子的注册表，键为 op 名。 */
export const formulaOps: { readonly [N in FormulaOpName]: FormulaOpFn<N> } = {
  select: runSelect,
  filter: runFilter,
  derive: runDerive,
  join: runJoin,
  aggregate: runAggregate,
  sort: runSort,
  pivot: runPivot,
  unpivot: runUnpivot,
  limit: runLimit,
  union: runUnion,
  unnest: runUnnest,
};

const OP_NAMES: readonly string[] = Object.keys(formulaOps);

function applyOp<N extends FormulaOpName>(
  input: Table,
  spec: FormulaOpSpec<N>,
  evalExpr: EvalExpr,
  base: Record<string, unknown>,
): Table {
  const fn: FormulaOpFn<N> = formulaOps[spec.op];
  return fn(input, spec, evalExpr, base);
}

/**
 * 统一入口：按顺序执行算子，上一个算子的输出作为下一个的输入。
 * 输入表格先规范成数值为 Decimal 的表格，所以没有算子时返回的也是规范后的新表格，而不是输入本身。
 * 遇到未知的 op 或结构不合法的规格时抛 FormulaError。
 */
export function runFormula(
  input: Table,
  ops: FormulaOp[],
  evalExpr: EvalExpr,
  base: Record<string, unknown>,
): Table {
  if (!Array.isArray(ops)) {
    throw new FormulaError("runFormula", "ops 必须是算子规格数组");
  }
  let table = normalizeTable(input, "runFormula");
  for (const spec of ops) {
    if (typeof spec !== "object" || spec === null || typeof spec.op !== "string") {
      throw new FormulaError("runFormula", "算子规格必须是带 op 字段的对象");
    }
    if (!Object.hasOwn(formulaOps, spec.op)) {
      throw new FormulaError(spec.op, `未知算子 "${spec.op}"，可用算子：${OP_NAMES.join("、")}`);
    }
    table = applyOp(table, spec, evalExpr, base);
  }
  return table;
}
