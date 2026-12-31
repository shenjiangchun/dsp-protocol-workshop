// join 算子：哈希关联，左表是输入，右表取自 spec.with。

import type { Column, Table } from "../core/table.ts";
import { assertNoDuplicateColumns, cloneColumns, columnNames, isNullish } from "../core/table.ts";
import { normalizeTable } from "./decimal.ts";
import { FormulaError } from "./errors.ts";
import { assertArray, assertTable, assertUniqueNames, groupKey, requireColumnName, requireColumns, type Row } from "./shared.ts";
import type { EvalExpr, JoinOp } from "./types.ts";

const JOIN_KINDS: readonly string[] = ["inner", "left", "outer"];

/** 关联键：任一键值为 null 或 undefined 时不与任何值匹配。数值不分来源：数据源的 1 与表达式的 Decimal 1 是同一个键。 */
function joinKey(row: Row, keyNames: readonly string[]): string | null {
  const values: unknown[] = [];
  for (const name of keyNames) {
    const value = row[name];
    if (isNullish(value)) return null;
    values.push(value);
  }
  return groupKey(values);
}

/**
 * 哈希关联。两侧都有的列名，右表的改名为 `${as}.${列名}`；用来关联的列保留左表的名字（右表的不重复输出）。
 * 输出列顺序：左表全部列在前，右表新增列按右表列顺序在后。
 * kind 为 left 时右表没有匹配的行，右表的列填 null；kind 为 outer 时左表没有匹配的行也保留，左表列填 null。
 * 两侧的数值都规范成 Decimal 后再关联。
 */
export function runJoin(input: Table, spec: JoinOp, _evalExpr: EvalExpr, _base: Record<string, unknown>): Table {
  assertTable(spec.with, "join", "with");
  assertNoDuplicateColumns(input, "join");
  assertNoDuplicateColumns(spec.with, "join");
  const left = normalizeTable(input, "join", "左表的");
  const right = normalizeTable(spec.with, "join", "右表的");
  const { kind } = spec;
  if (typeof kind !== "string" || !JOIN_KINDS.includes(kind)) {
    throw new FormulaError("join", `不支持的关联类型 ${String(kind)}，可用：${JOIN_KINDS.join("、")}`);
  }
  const alias = requireColumnName(spec.as, "join", "右表别名（as）");
  assertArray(spec.on, "join", "on");
  if (spec.on.length === 0) {
    throw new FormulaError("join", "必须至少提供一个关联列 on");
  }
  // on 支持「同名列」或「左列=右列」（决策 D186）
  const pairs = spec.on.map((entry) => {
    const [leftName = "", rightName] = String(entry).split("=");
    const right = rightName === undefined ? leftName : rightName;
    if (leftName === "" || right === "") throw new FormulaError("join", `关联列 "${String(entry)}" 写法不对，应为「列名」或「左列=右列」`);
    return [leftName, right] as const;
  });
  const leftKeys = requireColumns(left, pairs.map(([leftName]) => leftName), "join", "左表");
  const rightKeys = requireColumns(right, pairs.map(([, rightName]) => rightName), "join", "右表");
  const leftKeyNames = leftKeys.map((column) => column.name);
  const rightKeyNames = rightKeys.map((column) => column.name);
  const rightKeySet = new Set(rightKeyNames);
  const leftNames = columnNames(left);

  // 右表输出列：[右表源列名, 输出列名]
  const rightPicks: Array<readonly [string, string]> = [];
  const rightColumns: Column[] = [];
  const leftNameSet = new Set(leftNames);
  for (const column of right.columns) {
    if (rightKeySet.has(column.name)) continue;
    const target = leftNameSet.has(column.name) ? `${alias}.${column.name}` : column.name;
    rightPicks.push([column.name, target]);
    rightColumns.push({ name: target, type: column.type });
  }
  const columns = [...cloneColumns(left), ...rightColumns];
  assertUniqueNames(columns.map((column) => column.name), "join", "关联后的列");

  // 右表按键建立哈希桶，键为各关联列取值的分组键。
  const buckets = new Map<string, number[]>();
  right.rows.forEach((row, index) => {
    const key = joinKey(row, rightKeyNames);
    if (key === null) return;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [index]);
    else bucket.push(index);
  });

  // 关联基数（决策 D176）：右表键声明了唯一时，重复键直接报错并列出键值——不然求和会静默翻倍。
  if (spec.cardinality === "one-to-one" || spec.cardinality === "many-to-one") {
    const dups: string[] = [];
    for (const bucket of buckets.values()) {
      if (bucket.length <= 1 || dups.length >= 5) continue;
      const row = right.rows[bucket[0] ?? 0];
      dups.push(`${rightKeyNames.map((name) => `${name}=${String(row?.[name] ?? "null")}`).join("、")}（${bucket.length} 行）`);
    }
    if (dups.length > 0) {
      throw new FormulaError(
        "join",
        `关联的右表键不唯一（声明了 ${spec.cardinality}）：${dups.join("；")}。核对右表的数据：目标表、维度表这类键唯一的表出现了重复键；或按协议语义把 cardinality 改成 one-to-many`,
      );
    }
  }

  function combine(leftRow: Row | undefined, rightRow: Row | undefined): Row {
    return Object.fromEntries([
      ...leftNames.map((name) => [name, leftRow === undefined ? null : leftRow[name]]),
      ...rightPicks.map(([from, to]) => [to, rightRow === undefined ? null : rightRow[from]]),
    ]);
  }

  const matched = new Set<number>();
  const rows: Row[] = [];
  for (const leftRow of left.rows) {
    const key = joinKey(leftRow, leftKeyNames);
    const hits = key === null ? undefined : buckets.get(key);
    if (hits === undefined) {
      if (kind !== "inner") rows.push(combine(leftRow, undefined));
      continue;
    }
    for (const index of hits) {
      matched.add(index);
      rows.push(combine(leftRow, right.rows[index]));
    }
  }
  if (kind === "outer") {
    right.rows.forEach((row, index) => {
      if (!matched.has(index)) rows.push(combine(undefined, row));
    });
  }
  return { columns, rows };
}
