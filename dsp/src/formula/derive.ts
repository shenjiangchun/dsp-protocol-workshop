// derive 算子：新增一列。
// - value 模式：对每一行求值 value；
// - func 模式：窗口函数 lag/lead/rank/denseRank/rowNumber/share/runningSum。
//
// 数值一律是 Decimal：输入先规范，表达式求出来的 number、bigint 也规范（NaN、Infinity 得 null），名次与行号直接是 Decimal。

import type { ColumnType, Table } from "../core/table.ts";
import { cloneColumns, inferColumnType, isNullish } from "../core/table.ts";
import { Decimal } from "../expr/decimal.ts";
import { asDecimal, normalizeTable, normalized, sumOf, withinLimit } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import {
  assertArray,
  availableColumns,
  compareRowsBy,
  compareValues,
  groupKey,
  requireColumn,
  requireColumnName,
  requireColumns,
  scopeOf,
  type Row,
} from "./shared.ts";
import type { DeriveOp, EvalExpr, WindowFunc } from "./types.ts";

const WINDOW_FUNCS: readonly string[] = ["lag", "lead", "rank", "denseRank", "rowNumber", "share", "runningSum"];

interface Slot {
  /** 在输入表格中的行号，结果按它写回，保证输出行序与输入一致。 */
  readonly index: number;
  readonly row: Row;
  readonly partition: string;
}

/** 新增一列。列名已存在、既没给 value 也没给 func、窗口函数参数不全时抛 FormulaError。 */
export function runDerive(input: Table, spec: DeriveOp, evalExpr: EvalExpr, base: Record<string, unknown>): Table {
  const name = requireColumnName(spec.name, "derive", "新增列名（name）");
  if (input.columns.some((column) => column.name === name)) {
    throw new FormulaError("derive", `新增列 "${name}" 已存在，${availableColumns(input)}`);
  }
  const hasValue = spec.value !== undefined;
  const hasFunc = spec.func !== undefined;
  if (hasValue && hasFunc) {
    throw new FormulaError("derive", `新增列 "${name}" 的 value 与 func 只能提供一个`);
  }
  const source = normalizeTable(input, "derive");
  let values: unknown[];
  if (hasValue) {
    const value = requireColumnName(spec.value, "derive", "表达式（value）");
    values = source.rows.map((row) => evalExpr(value, scopeOf(base, row)));
  } else if (hasFunc) {
    values = windowValues(source, spec, evalExpr, base);
  } else {
    throw new FormulaError("derive", `新增列 "${name}" 必须提供 value 或 func`);
  }
  // 表达式求出来的数也规范成 Decimal：formula 产出的表格里数值列只有这一种类型。
  const columnValues = values.map((value) => normalized(value, "derive", `列 "${name}" 的`));
  const column: { name: string; type: ColumnType } = { name, type: inferColumnType(columnValues) };
  return {
    columns: [...cloneColumns(source), column],
    rows: source.rows.map((row, index) => ({ ...row, [name]: columnValues[index] })),
  };
}

function windowValues(input: Table, spec: DeriveOp, evalExpr: EvalExpr, base: Record<string, unknown>): unknown[] {
  const func = spec.func;
  if (typeof func !== "string" || !WINDOW_FUNCS.includes(func)) {
    throw new FormulaError("derive", `不支持的窗口函数 ${String(func)}，可用函数：${WINDOW_FUNCS.join("、")}`);
  }
  // partitionBy 可省略：省略时整张表格是同一个分区。
  const partitionBy = spec.partitionBy ?? [];
  assertArray(partitionBy, "derive", "partitionBy");
  const partitionColumns = requireColumns(input, partitionBy, "derive");
  const orderColumn = spec.orderBy === undefined ? undefined : requireColumn(input, spec.orderBy, "derive");
  // share 是本行的值在分区和里的占比，与行序无关，不需要 orderBy。
  if (orderColumn === undefined && func !== "rowNumber" && func !== "share") {
    throw new FormulaError("derive", `窗口函数 ${func} 必须提供 orderBy`);
  }

  // 参数校验与数据无关：即使表格为空，缺 expr、offset 不合法也要报错。
  const assign = createAssigner(func as WindowFunc, spec, evalExpr, base, orderColumn?.name ?? "");

  // 分区：partitionBy 各列的取值相同的行属于同一分区，保持原有行序。
  const partitions = new Map<string, Slot[]>();
  input.rows.forEach((row, index) => {
    const slot: Slot = { index, row, partition: groupKey(partitionColumns.map((column) => row[column.name])) };
    const members = partitions.get(slot.partition);
    if (members === undefined) partitions.set(slot.partition, [slot]);
    else members.push(slot);
  });

  // rank/denseRank 默认按 orderBy 降序（最大值名次为 1），其余默认升序；给了 orderDesc 就按它。排序是稳定的。
  const descending = spec.orderDesc ?? (func === "rank" || func === "denseRank");
  // share 与行序无关：给了 orderBy 也不用它排。
  const orderKeys = orderColumn === undefined || func === "share" ? [] : [{ name: orderColumn.name, desc: descending }];
  const values: unknown[] = new Array(input.rows.length).fill(null);

  for (const members of partitions.values()) {
    const ordered = orderKeys.length === 0 ? members : [...members].sort((x, y) => compareRowsBy(x.row, y.row, orderKeys));
    assign(ordered, values);
  }
  return values;
}

/** lag/lead/share/runningSum 必须给 expr。 */
function requiredExpr(func: string, spec: DeriveOp): string {
  const expr = spec.expr;
  if (typeof expr !== "string" || expr.trim() === "") {
    throw new FormulaError("derive", `窗口函数 ${func} 必须提供 expr`);
  }
  return expr;
}

/** share、runningSum 被计算的值：对 expr 求值后规范成 Decimal。空值得 null；数值以外的取值抛 FormulaError。 */
function amountOf(expr: string, scope: Record<string, unknown>, evalExpr: EvalExpr, func: string, name: string): Decimal | null {
  const value = normalized(evalExpr(expr, scope), "derive", `列 "${name}" 的`);
  if (isNullish(value)) return null;
  const amount = asDecimal(value);
  if (amount === null) {
    throw new FormulaError("derive", `窗口函数 ${func} 只能对数值计算，列 "${name}" 含 ${typeof value} 类型的值 ${JSON.stringify(value) ?? String(value)}`);
  }
  return amount;
}

/** 按窗口函数生成"把取值写入结果"的函数：入参是分区内排好序的行，结果写到 values 中各行原来的位置上。 */
function createAssigner(
  func: WindowFunc,
  spec: DeriveOp,
  evalExpr: EvalExpr,
  base: Record<string, unknown>,
  orderName: string,
): (ordered: readonly Slot[], values: unknown[]) => void {
  switch (func) {
    case "lag":
    case "lead": {
      const expr = requiredExpr(func, spec);
      const offset = spec.offset ?? 1;
      if (!Number.isInteger(offset)) {
        throw new FormulaError("derive", `窗口函数 ${func} 的 offset 必须是整数，实际为 ${String(offset)}`);
      }
      const step = func === "lag" ? -offset : offset;
      return (ordered, values) => {
        ordered.forEach((slot, position) => {
          // 越界（分区里没有这么靠前/靠后的行）时为 null。
          const target = ordered[position + step];
          values[slot.index] = target === undefined ? null : evalExpr(expr, scopeOf(base, target.row));
        });
      };
    }
    case "rank":
    case "denseRank":
      return (ordered, values) => {
        let rank = 0;
        let dense = 0;
        let previous: unknown = null;
        ordered.forEach((slot, position) => {
          // 取值相同（并列）的行名次相同；rank 跳号，denseRank 连续。
          const current = slot.row[orderName];
          if (position === 0 || compareValues(current, previous) !== 0) {
            rank = position + 1;
            dense += 1;
          }
          values[slot.index] = Decimal.from(func === "rank" ? rank : dense);
          previous = current;
        });
      };
    case "rowNumber":
      return (ordered, values) => {
        ordered.forEach((slot, position) => {
          values[slot.index] = Decimal.from(position + 1);
        });
      };
    case "share": {
      const expr = requiredExpr(func, spec);
      const name = spec.name;
      return (ordered, values) => {
        const amounts = ordered.map((slot) => amountOf(expr, scopeOf(base, slot.row), evalExpr, func, name));
        const total = sumOf(amounts.filter((amount): amount is Decimal => amount !== null), "derive", `窗口函数 share 对列 "${name}" 求和时`);
        // 本行的值为空、或分区的和为空（全是空值）或为 0 时得 null。
        ordered.forEach((slot, position) => {
          const amount = amounts[position];
          if (isNullish(amount) || total === null || total.isZero()) {
            values[slot.index] = null;
            return;
          }
          const part = amount;
          const sum = total;
          values[slot.index] = withinLimit("derive", `列 "${name}" 的占比`, () => part.div(sum));
        });
      };
    }
    case "runningSum": {
      const expr = requiredExpr(func, spec);
      const name = spec.name;
      return (ordered, values) => {
        // 累计和跳过空值：取值为空的行得到到它为止的累计和，还没有有效值时为 null。
        let total: Decimal | null = null;
        for (const slot of ordered) {
          const amount = amountOf(expr, scopeOf(base, slot.row), evalExpr, func, name);
          if (amount !== null) {
            total = withinLimit("derive", `窗口函数 runningSum 对列 "${name}" 累计时`, () => (total ?? Decimal.ZERO).add(amount));
          }
          values[slot.index] = total;
        }
      };
    }
  }
}
