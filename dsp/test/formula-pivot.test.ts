import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { runPivot } from "../src/formula/pivot.ts";
import type { PivotOp } from "../src/formula/types.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, plain, snapshot } from "./formula-fixtures.ts";

// Q3 的 amount 为 null；西区的 Q1 有两行。
const sales = tableFromRows([
  { region: "东", quarter: "Q1", amount: 10 },
  { region: "东", quarter: "Q2", amount: 20 },
  { region: "西", quarter: "Q1", amount: 5 },
  { region: "西", quarter: "Q1", amount: 7 },
  { region: "西", quarter: "Q3", amount: null },
]);

const pivot = (spec: PivotOp, table: Table = sales): Table => runPivot(table, spec, evalExpr, noBase);

describe("pivot", () => {
  test("按 rows 分组，把 columns 列的每个取值变成一列，默认对 value 求 sum", () => {
    const result = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount" });
    deepEqual(result.columns, [
      { name: "region", type: "string" },
      { name: "Q1", type: "number" },
      { name: "Q2", type: "number" },
      { name: "Q3", type: "number" },
    ]);
    deepEqual(result.rows, [
      { region: "东", Q1: 10, Q2: 20, Q3: null },
      { region: "西", Q1: 12, Q2: null, Q3: null },
    ]);
  });

  test("显式给出 agg: sum 与默认一致", () => {
    deepEqual(pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "sum" }), plain(pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount" })));
  });

  test("agg: count（忽略 null，缺失的组合为 0）", () => {
    const result = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "count" });
    deepEqual(result.rows, [
      { region: "东", Q1: 1, Q2: 1, Q3: 0 },
      { region: "西", Q1: 2, Q2: 0, Q3: 0 },
    ]);
  });

  test("agg: avg", () => {
    const result = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "avg" });
    deepEqual(result.rows, [
      { region: "东", Q1: 10, Q2: 20, Q3: null },
      { region: "西", Q1: 6, Q2: null, Q3: null },
    ]);
  });

  test("agg: min / max", () => {
    const min = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "min" });
    deepEqual(min.rows, [
      { region: "东", Q1: 10, Q2: 20, Q3: null },
      { region: "西", Q1: 5, Q2: null, Q3: null },
    ]);
    const max = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "max" });
    deepEqual(max.rows, [
      { region: "东", Q1: 10, Q2: 20, Q3: null },
      { region: "西", Q1: 7, Q2: null, Q3: null },
    ]);
  });

  test("新列按取值首次出现的顺序排在 rows 之后，组按首次出现的顺序排列", () => {
    const table = tableFromRows([
      { r: "b", q: "X", v: 1 },
      { r: "a", q: "Y", v: 2 },
      { r: "b", q: "Z", v: 3 },
      { r: "a", q: "X", v: 4 },
    ]);
    const result = pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, table);
    deepEqual(result.columns.map((item) => item.name), ["r", "X", "Y", "Z"]);
    deepEqual(result.rows, [
      { r: "b", X: 1, Y: null, Z: 3 },
      { r: "a", X: 4, Y: 2, Z: null },
    ]);
  });

  test("rows 有多列", () => {
    const detail = tableFromRows([
      { region: "东", product: "A", quarter: "Q1", amount: 1 },
      { region: "东", product: "B", quarter: "Q1", amount: 2 },
      { region: "西", product: "A", quarter: "Q2", amount: 3 },
    ]);
    const result = pivot({ op: "pivot", rows: ["region", "product"], columns: "quarter", value: "amount" }, detail);
    deepEqual(result.columns, [
      { name: "region", type: "string" },
      { name: "product", type: "string" },
      { name: "Q1", type: "number" },
      { name: "Q2", type: "number" },
    ]);
    deepEqual(result.rows, [
      { region: "东", product: "A", Q1: 1, Q2: null },
      { region: "东", product: "B", Q1: 2, Q2: null },
      { region: "西", product: "A", Q1: null, Q2: 3 },
    ]);
  });

  test("rows 为空数组时全部数据聚成一行", () => {
    const result = pivot({ op: "pivot", rows: [], columns: "quarter", value: "amount", agg: "count" });
    deepEqual(result.columns, [
      { name: "Q1", type: "number" },
      { name: "Q2", type: "number" },
      { name: "Q3", type: "number" },
    ]);
    deepEqual(result.rows, [{ Q1: 3, Q2: 1, Q3: 0 }]);
  });

  test("新列类型：sum/count/avg 为 number，min/max 沿用 value 列的类型", () => {
    const table = tableFromRows([
      { r: "a", q: "Q1", v: "b" },
      { r: "a", q: "Q1", v: "a" },
    ]);
    const min = pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v", agg: "min" }, table);
    deepEqual(min, { columns: [{ name: "r", type: "string" }, { name: "Q1", type: "string" }], rows: [{ r: "a", Q1: "a" }] });
    const max = pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v", agg: "max" }, table);
    deepEqual(max.rows, [{ r: "a", Q1: "b" }]);
    const avg = pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v", agg: "count" }, table);
    deepEqual(avg.columns.at(-1), { name: "Q1", type: "number" });
  });

  test("value 含 null 时聚合忽略 null", () => {
    const result = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "sum" });
    deepEqual(column(result, "Q3"), [null, null]);
  });

  test("取值为 null 或 undefined 时新列名为 null", () => {
    const table = tableFromRows([
      { r: "a", q: null, v: 1 },
      { r: "a", q: undefined, v: 2 },
      { r: "b", q: "x", v: 3 },
    ]);
    const result = pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, table);
    deepEqual(result.columns.map((item) => item.name), ["r", "null", "x"]);
    deepEqual(result.rows, [{ r: "a", null: 3, x: null }, { r: "b", null: null, x: 3 }]);
  });

  test("取值为数字、布尔时新列名是取值的字符串形式", () => {
    const table = tableFromRows([
      { r: "a", y: 2023, ok: true, v: 1 },
      { r: "a", y: 2024, ok: false, v: 2 },
    ]);
    const byYear = pivot({ op: "pivot", rows: ["r"], columns: "y", value: "v" }, table);
    deepEqual(byYear.columns.map((item) => item.name), ["r", "2023", "2024"]);
    const byFlag = pivot({ op: "pivot", rows: ["r"], columns: "ok", value: "v" }, table);
    deepEqual(byFlag.columns.map((item) => item.name), ["r", "true", "false"]);
  });

  test("取值为 Date 时新列名是 ISO 字符串", () => {
    const table = tableFromRows([
      { r: "a", d: new Date(0), v: 1 },
      { r: "a", d: new Date(86400000), v: 2 },
    ]);
    const result = pivot({ op: "pivot", rows: ["r"], columns: "d", value: "v" }, table);
    deepEqual(result.columns.map((item) => item.name), ["r", "1970-01-01T00:00:00.000Z", "1970-01-02T00:00:00.000Z"]);
  });

  test("分组列的 null 值归为一组并输出为 null", () => {
    const table = tableFromRows([
      { r: null, q: "Q1", v: 1 },
      { r: null, q: "Q1", v: 2 },
    ]);
    deepEqual(pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, table).rows, [{ r: null, Q1: 3 }]);
  });

  test("空表格返回只含 rows 列的空表格", () => {
    const result = pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount" }, tableFromRows([], sales.columns));
    deepEqual(result, { columns: [{ name: "region", type: "string" }], rows: [] });
  });
});

describe("pivot: 列名冲突", () => {
  test("新列名与 rows 里的列名冲突时抛 FormulaError", () => {
    const table = tableFromRows([
      { region: "东", quarter: "Q1", amount: 1 },
      { region: "西", quarter: "region", amount: 2 },
    ]);
    expectFormulaError(() => pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount" }, table), "pivot", /取值 "region" 转成的新列名与 rows 中的列重复/);
  });

  test("多个不同取值映射到同一个列名时抛错", () => {
    const numbersAndStrings = tableFromRows([
      { r: "a", q: 1, v: 1 },
      { r: "a", q: "1", v: 2 },
    ]);
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, numbersAndStrings),
      "pivot",
      /多个不同取值映射到了同一个列名 "1"/,
    );
    const nullAndText = tableFromRows([
      { r: "a", q: null, v: 1 },
      { r: "a", q: "null", v: 2 },
    ]);
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, nullAndText),
      "pivot",
      /多个不同取值映射到了同一个列名 "null"/,
    );
  });

  test("同一个取值重复出现不算冲突", () => {
    const table = tableFromRows([
      { r: "a", q: 1, v: 1 },
      { r: "a", q: 1, v: 2 },
      { r: "b", q: 1, v: 3 },
    ]);
    deepEqual(pivot({ op: "pivot", rows: ["r"], columns: "q", value: "v" }, table).rows, [{ r: "a", 1: 3 }, { r: "b", 1: 3 }]);
  });
});

describe("pivot: 错误的规格", () => {
  test("rows 引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["region", "nope"], columns: "quarter", value: "amount" }),
      "pivot",
      /列 "nope" 不存在，可用列："region"、"quarter"、"amount"/,
    );
  });

  test("columns 引用不存在的列时抛 FormulaError", () => {
    expectFormulaError(() => pivot({ op: "pivot", rows: ["region"], columns: "nope", value: "amount" }), "pivot", /列 "nope" 不存在，可用列："region"、"quarter"、"amount"/);
  });

  test("value 引用不存在的列时抛 FormulaError", () => {
    expectFormulaError(() => pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "nope" }), "pivot", /列 "nope" 不存在，可用列："region"、"quarter"、"amount"/);
  });

  test("rows 中的列名重复时抛错", () => {
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["region", "region"], columns: "quarter", value: "amount" }),
      "pivot",
      /rows 中的列重复："region"/,
    );
  });

  test("不支持的聚合方式抛错并列出可用方式", () => {
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount", agg: "median" as "sum" }),
      "pivot",
      /不支持的聚合方式 median，可用：sum、count、avg、min、max/,
    );
  });

  test("rows 不是数组时抛错", () => {
    const bad = { op: "pivot", rows: "region", columns: "quarter", value: "amount" } as unknown as PivotOp;
    expectFormulaError(() => pivot(bad), "pivot", /rows 必须是数组/);
  });

  test("空表格上同样校验列名", () => {
    expectFormulaError(
      () => pivot({ op: "pivot", rows: ["region"], columns: "nope", value: "amount" }, tableFromRows([], sales.columns)),
      "pivot",
      /列 "nope" 不存在，可用列："region"、"quarter"、"amount"/,
    );
  });
});

describe("pivot: 不可变性", () => {
  test("不修改输入", () => {
    const before = snapshot(sales);
    pivot({ op: "pivot", rows: ["region"], columns: "quarter", value: "amount" });
    assert.equal(snapshot(sales), before);
    deepEqual(Object.keys(sales.rows[0]!), ["region", "quarter", "amount"]);
  });
});
