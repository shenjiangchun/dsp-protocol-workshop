import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { runSort } from "../src/formula/sort.ts";
import type { SortOp } from "../src/formula/types.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, snapshot } from "./formula-fixtures.ts";

// score 含 null（2 号）与 undefined（5 号）。
const table = tableFromRows([
  { id: 1, g: "a", score: 90 },
  { id: 2, g: "a", score: null },
  { id: 3, g: "b", score: 90 },
  { id: 4, g: "a", score: 70 },
  { id: 5, g: "b", score: undefined },
]);

const sort = (by: SortOp["by"], input: Table = table): Table => runSort(input, { op: "sort", by }, evalExpr, noBase);
const ids = (result: Table): unknown[] => column(result, "id");

describe("sort", () => {
  test("按单个字段升序", () => {
    deepEqual(ids(sort([{ field: "score" }])), [4, 1, 3, 2, 5]);
  });

  test("按单个字段降序", () => {
    deepEqual(ids(sort([{ field: "score", desc: true }])), [1, 3, 4, 2, 5]);
  });

  test("稳定排序：键值相等的行保持原有顺序", () => {
    // 1 号与 3 号都是 90，无论升降序 1 号都在 3 号前面。
    deepEqual(ids(sort([{ field: "score" }])), [4, 1, 3, 2, 5]);
    deepEqual(ids(sort([{ field: "score", desc: true }])), [1, 3, 4, 2, 5]);
    const allEqual = tableFromRows([
      { id: 3, v: 1 },
      { id: 1, v: 1 },
      { id: 2, v: 1 },
    ]);
    deepEqual(column(sort([{ field: "v" }], allEqual), "id"), [3, 1, 2]);
    deepEqual(column(sort([{ field: "v", desc: true }], allEqual), "id"), [3, 1, 2]);
  });

  test("null 与 undefined 一律排在最后，不论升降序", () => {
    deepEqual(ids(sort([{ field: "score" }])), [4, 1, 3, 2, 5]);
    deepEqual(ids(sort([{ field: "score", desc: true }])), [1, 3, 4, 2, 5]);
  });

  test("null 与 undefined 都排在最后，它们之间视为相等并保持原有顺序", () => {
    // 无论 null 与 undefined 谁先出现、无论升降序，尾部都保持 2、1、3 的原顺序。
    const nulls = tableFromRows([
      { id: 2, v: undefined },
      { id: 1, v: null },
      { id: 3, v: null },
    ]);
    deepEqual(column(sort([{ field: "v" }], nulls), "id"), [2, 1, 3]);
    deepEqual(column(sort([{ field: "v", desc: true }], nulls), "id"), [2, 1, 3]);
    const reversed = tableFromRows([
      { id: 1, v: null },
      { id: 2, v: undefined },
      { id: 3, v: 1 },
    ]);
    deepEqual(column(sort([{ field: "v" }], reversed), "id"), [3, 1, 2]);
    deepEqual(column(sort([{ field: "v", desc: true }], reversed), "id"), [3, 1, 2]);
  });

  test("多字段排序中前一字段都为空时继续比较后一字段", () => {
    const table = tableFromRows([
      { id: 1, a: null, b: 2 },
      { id: 2, a: null, b: 1 },
      { id: 3, a: 1, b: 9 },
    ]);
    deepEqual(column(sort([{ field: "a" }, { field: "b" }], table), "id"), [3, 2, 1]);
  });

  test("按多个字段依次排序，各字段升降序独立", () => {
    // g 升序、score 降序：a 组 [1(90), 4(70), 2(null)]，b 组 [3(90), 5(undefined)]。
    deepEqual(ids(sort([{ field: "g" }, { field: "score", desc: true }])), [1, 4, 2, 3, 5]);
    // g 降序、score 升序：b 组在前 [3(90), 5(null)]，a 组在后 [4(70), 1(90), 2(null)]。
    deepEqual(ids(sort([{ field: "g", desc: true }, { field: "score" }])), [3, 5, 4, 1, 2]);
  });

  test("整列都是 null 时顺序不变", () => {
    const nulls = tableFromRows([
      { id: 2, v: null },
      { id: 1, v: null },
    ]);
    deepEqual(column(sort([{ field: "v" }], nulls), "id"), [2, 1]);
  });

  test("字符串按字典序", () => {
    const strings = tableFromRows([
      { id: 1, v: "b" },
      { id: 2, v: "c" },
      { id: 3, v: "a" },
    ]);
    deepEqual(column(sort([{ field: "v" }], strings), "id"), [3, 1, 2]);
    deepEqual(column(sort([{ field: "v", desc: true }], strings), "id"), [2, 1, 3]);
  });

  test("日期按时间先后", () => {
    const dates = tableFromRows([
      { id: 1, v: new Date(86400000) },
      { id: 2, v: new Date(0) },
      { id: 3, v: null },
    ]);
    deepEqual(column(sort([{ field: "v" }], dates), "id"), [2, 1, 3]);
    deepEqual(column(sort([{ field: "v", desc: true }], dates), "id"), [1, 2, 3]);
  });

  test("布尔值 false 排在 true 前面", () => {
    const flags = tableFromRows([
      { id: 1, v: true },
      { id: 2, v: false },
    ]);
    deepEqual(column(sort([{ field: "v" }], flags), "id"), [2, 1]);
  });

  test("行是完整的原行对象，列定义保持不变", () => {
    const result = sort([{ field: "score" }]);
    deepEqual(result.columns, table.columns);
    deepEqual(result.rows[0], { id: 4, g: "a", score: 70 });
  });

  test("空表格返回空表格", () => {
    const empty = tableFromRows([], [{ name: "id", type: "number" }]);
    deepEqual(sort([{ field: "id", desc: true }], empty), empty);
  });

  test("by 为空数组时顺序不变，返回新表格", () => {
    const result = sort([]);
    deepEqual(result, table);
    assert.notEqual(result, table);
    assert.notEqual(result.rows, table.rows);
    assert.notEqual(result.columns, table.columns);
  });

  test("引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(() => sort([{ field: "g" }, { field: "nope" }]), "sort", /列 "nope" 不存在，可用列："id"、"g"、"score"/);
    expectFormulaError(() => sort([{ field: "nope" }], tableFromRows([])), "sort", /列 "nope" 不存在，可用列：（无列）/);
  });

  test("by 不是数组或其中的项不是对象时抛错", () => {
    expectFormulaError(
      () => runSort(table, { op: "sort", by: "score" as unknown as SortOp["by"] }, evalExpr, noBase),
      "sort",
      /by 必须是数组/,
    );
    expectFormulaError(
      () => runSort(table, { op: "sort", by: ["score"] as unknown as SortOp["by"] }, evalExpr, noBase),
      "sort",
      /by 的每一项必须是 \{ field, desc\? \} 对象/,
    );
  });

  test("不修改输入", () => {
    const before = snapshot(table);
    sort([{ field: "score", desc: true }]);
    assert.equal(snapshot(table), before);
    deepEqual(ids(table), [1, 2, 3, 4, 5]);
  });
});
