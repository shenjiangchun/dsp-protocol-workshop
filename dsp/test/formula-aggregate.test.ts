import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { runAggregate } from "../src/formula/aggregate.ts";
import type { AggregateOp } from "../src/formula/types.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, snapshot } from "./formula-fixtures.ts";

// amount 含 null（第 4 行）；day 用于 first/last 的 orderBy。
const sales = tableFromRows([
  { region: "东", product: "A", amount: 10, day: 2 },
  { region: "东", product: "B", amount: 20, day: 1 },
  { region: "西", product: "A", amount: 5, day: 3 },
  { region: "西", product: "A", amount: null, day: 4 },
]);

const run = (spec: AggregateOp, table: Table = sales): Table => runAggregate(table, spec, evalExpr, noBase);

describe("aggregate: 全部聚合函数", () => {
  test("sum", () => {
    deepEqual(run({ op: "aggregate", groupBy: [], columns: [{ func: "sum", field: "amount", as: "total" }] }).rows, [
      { total: 35 },
    ]);
  });

  test("count 统计非空值的个数", () => {
    deepEqual(run({ op: "aggregate", groupBy: [], columns: [{ func: "count", field: "amount", as: "n" }] }).rows, [{ n: 3 }]);
  });

  test("count 不给 field 时统计行数（含空值的行）", () => {
    deepEqual(run({ op: "aggregate", groupBy: [], columns: [{ func: "count", as: "rows" }] }).rows, [{ rows: 4 }]);
  });

  test("countDistinct", () => {
    deepEqual(
      run({ op: "aggregate", groupBy: [], columns: [{ func: "countDistinct", field: "product", as: "kinds" }] }).rows,
      [{ kinds: 2 }],
    );
  });

  test("avg", () => {
    deepEqual(run({ op: "aggregate", groupBy: [], columns: [{ func: "avg", field: "amount", as: "mean" }] }).rows, [
      // 除不尽时保留 18 位小数：有效数字超过 15 位，按输出规则是字符串；要定位数就用 round。
      { mean: "11.666666666666666667" },
    ]);
  });

  test("min / max 对数字比大小", () => {
    const result = run({
      op: "aggregate",
      groupBy: [],
      columns: [
        { func: "min", field: "amount", as: "lo" },
        { func: "max", field: "amount", as: "hi" },
      ],
    });
    deepEqual(result.rows, [{ lo: 5, hi: 20 }]);
  });

  test("min / max 对字符串按字典序比较", () => {
    const result = run({
      op: "aggregate",
      groupBy: [],
      columns: [
        { func: "min", field: "product", as: "lo" },
        { func: "max", field: "product", as: "hi" },
      ],
    });
    deepEqual(result.rows, [{ lo: "A", hi: "B" }]);
  });

  test("min / max 对日期按先后比较", () => {
    const events = tableFromRows([
      { at: new Date(86400000), v: 1 },
      { at: new Date(0), v: 2 },
      { at: null, v: 3 },
    ]);
    const result = run(
      {
        op: "aggregate",
        groupBy: [],
        columns: [
          { func: "min", field: "at", as: "lo" },
          { func: "max", field: "at", as: "hi" },
        ],
      },
      events,
    );
    deepEqual(result.rows, [{ lo: new Date(0), hi: new Date(86400000) }]);
  });

  test("first / last 不给 orderBy 时按出现顺序取", () => {
    const result = run({
      op: "aggregate",
      groupBy: [],
      columns: [
        { func: "first", field: "amount", as: "first" },
        { func: "last", field: "amount", as: "last" },
      ],
    });
    // 末行的 null 被忽略，last 取最后一个有值的行。
    deepEqual(result.rows, [{ first: 10, last: 5 }]);
  });

  test("first / last 给了 orderBy 时按它稳定排序后取", () => {
    const result = run({
      op: "aggregate",
      groupBy: [],
      columns: [
        { func: "first", field: "amount", as: "firstByDay", orderBy: "day" },
        { func: "last", field: "amount", as: "lastByDay", orderBy: "day" },
      ],
    });
    deepEqual(result.rows, [{ firstByDay: 20, lastByDay: 5 }]);
  });

  test("first / last 的 orderBy 相同时保持出现顺序", () => {
    const table = tableFromRows([
      { g: 1, v: "a", t: 1 },
      { g: 1, v: "b", t: 1 },
    ]);
    const result = run(
      {
        op: "aggregate",
        groupBy: [],
        columns: [
          { func: "first", field: "v", as: "f", orderBy: "t" },
          { func: "last", field: "v", as: "l", orderBy: "t" },
        ],
      },
      table,
    );
    deepEqual(result.rows, [{ f: "a", l: "b" }]);
  });

  test("全部函数可以在同一次聚合中声明", () => {
    const result = run({
      op: "aggregate",
      groupBy: [],
      columns: [
        { func: "sum", field: "amount", as: "total" },
        { func: "count", field: "amount", as: "n" },
        { func: "count", as: "rows" },
        { func: "countDistinct", field: "product", as: "kinds" },
        { func: "avg", field: "amount", as: "mean" },
        { func: "min", field: "amount", as: "lo" },
        { func: "max", field: "amount", as: "hi" },
        { func: "first", field: "amount", as: "first" },
        { func: "last", field: "amount", as: "last" },
      ],
    });
    deepEqual(result.rows, [{ total: 35, n: 3, rows: 4, kinds: 2, mean: "11.666666666666666667", lo: 5, hi: 20, first: 10, last: 5 }]);
    deepEqual(
      result.columns.map((item) => item.type),
      ["number", "number", "number", "number", "number", "number", "number", "number", "number"],
    );
  });
});

describe("aggregate: 分组", () => {
  test("按一列分组，聚合忽略 null", () => {
    const result = run({
      op: "aggregate",
      groupBy: ["region"],
      columns: [
        { func: "sum", field: "amount", as: "total" },
        { func: "count", field: "amount", as: "n" },
        { func: "avg", field: "amount", as: "mean" },
        { func: "min", field: "amount", as: "lo" },
        { func: "max", field: "amount", as: "hi" },
      ],
    });
    deepEqual(result.columns, [
      { name: "region", type: "string" },
      { name: "total", type: "number" },
      { name: "n", type: "number" },
      { name: "mean", type: "number" },
      { name: "lo", type: "number" },
      { name: "hi", type: "number" },
    ]);
    deepEqual(result.rows, [
      { region: "东", total: 30, n: 2, mean: 15, lo: 10, hi: 20 },
      { region: "西", total: 5, n: 1, mean: 5, lo: 5, hi: 5 },
    ]);
  });

  test("按多列分组，组按首次出现的顺序排列", () => {
    const result = run({
      op: "aggregate",
      groupBy: ["region", "product"],
      columns: [{ func: "sum", field: "amount", as: "total" }],
    });
    deepEqual(result.columns, [
      { name: "region", type: "string" },
      { name: "product", type: "string" },
      { name: "total", type: "number" },
    ]);
    deepEqual(result.rows, [
      { region: "东", product: "A", total: 10 },
      { region: "东", product: "B", total: 20 },
      { region: "西", product: "A", total: 5 },
    ]);
  });

  test("组顺序由首次出现决定，而不是取值大小", () => {
    const table = tableFromRows([
      { g: "b", v: 1 },
      { g: "a", v: 1 },
      { g: "b", v: 1 },
    ]);
    deepEqual(column(run({ op: "aggregate", groupBy: ["g"], columns: [{ func: "count", as: "n" }] }, table), "g"), ["b", "a"]);
  });

  test("分组列的 null 值归为一组", () => {
    const table = tableFromRows([
      { g: null, v: 1 },
      { g: "a", v: 1 },
      { g: null, v: 1 },
    ]);
    const result = run({ op: "aggregate", groupBy: ["g"], columns: [{ func: "count", as: "n" }] }, table);
    deepEqual(result.rows, [{ g: null, n: 2 }, { g: "a", n: 1 }]);
  });

  test("groupBy 为空数组时输出一行", () => {
    const result = run({ op: "aggregate", groupBy: [], columns: [{ func: "count", as: "n" }] });
    deepEqual(result, { columns: [{ name: "n", type: "number" }], rows: [{ n: 4 }] });
  });

  test("不声明聚合列时只做去重", () => {
    const result = run({ op: "aggregate", groupBy: ["product"], columns: [] });
    deepEqual(result, {
      columns: [{ name: "product", type: "string" }],
      rows: [{ product: "A" }, { product: "B" }],
    });
  });
});

describe("aggregate: 空表格与空值", () => {
  test("空表格且无分组时输出一行：计数为 0，其余为 null", () => {
    const result = run(
      {
        op: "aggregate",
        groupBy: [],
        columns: [
          { func: "sum", field: "amount", as: "total" },
          { func: "count", field: "amount", as: "n" },
          { func: "count", as: "rows" },
          { func: "countDistinct", field: "product", as: "kinds" },
          { func: "avg", field: "amount", as: "mean" },
          { func: "min", field: "amount", as: "lo" },
          { func: "max", field: "amount", as: "hi" },
          { func: "first", field: "amount", as: "first" },
          { func: "last", field: "amount", as: "last" },
        ],
      },
      tableFromRows([], sales.columns),
    );
    deepEqual(result.rows, [{ total: null, n: 0, rows: 0, kinds: 0, mean: null, lo: null, hi: null, first: null, last: null }]);
    deepEqual(result.columns.map((item) => item.name), ["total", "n", "rows", "kinds", "mean", "lo", "hi", "first", "last"]);
  });

  test("空表格且有分组时输出空表格，列结构完整", () => {
    const result = run(
      { op: "aggregate", groupBy: ["region"], columns: [{ func: "sum", field: "amount", as: "total" }] },
      tableFromRows([], sales.columns),
    );
    deepEqual(result, {
      columns: [
        { name: "region", type: "string" },
        { name: "total", type: "number" },
      ],
      rows: [],
    });
  });

  test("一组里全是 null 时 sum/avg/min/max/first/last 为 null，count 为 0", () => {
    const table = tableFromRows([
      { g: "x", v: null },
      { g: "x", v: undefined },
      { g: "y", v: 3 },
    ]);
    const result = run(
      {
        op: "aggregate",
        groupBy: ["g"],
        columns: [
          { func: "sum", field: "v", as: "s" },
          { func: "avg", field: "v", as: "a" },
          { func: "min", field: "v", as: "lo" },
          { func: "max", field: "v", as: "hi" },
          { func: "count", field: "v", as: "n" },
          { func: "first", field: "v", as: "f" },
          { func: "last", field: "v", as: "l" },
        ],
      },
      table,
    );
    deepEqual(result.rows, [
      { g: "x", s: null, a: null, lo: null, hi: null, n: 0, f: null, l: null },
      { g: "y", s: 3, a: 3, lo: 3, hi: 3, n: 1, f: 3, l: 3 },
    ]);
  });

  test("countDistinct 忽略 null，并按严格相等去重", () => {
    const table = tableFromRows([
      { v: 1 },
      { v: 1 },
      { v: "1" },
      { v: new Date(0) },
      { v: new Date(0) },
      { v: null },
    ]);
    deepEqual(run({ op: "aggregate", groupBy: [], columns: [{ func: "countDistinct", field: "v", as: "k" }] }, table).rows, [
      { k: 3 },
    ]);
  });
});

describe("aggregate: 列类型", () => {
  test("数值类函数的输出类型为 number，min/max/first/last 沿用源列类型", () => {
    const result = run(
      {
        op: "aggregate",
        groupBy: [],
        columns: [
          { func: "countDistinct", field: "product", as: "kinds" },
          { func: "min", field: "product", as: "lo" },
          { func: "max", field: "day", as: "hi" },
          { func: "first", field: "product", as: "f" },
          { func: "last", field: "amount", as: "l" },
        ],
      },
      tableFromRows([], sales.columns),
    );
    deepEqual(result.columns, [
      { name: "kinds", type: "number" },
      { name: "lo", type: "string" },
      { name: "hi", type: "number" },
      { name: "f", type: "string" },
      { name: "l", type: "number" },
    ]);
  });
});

describe("aggregate: 错误的规格", () => {
  test("groupBy 引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: ["region", "nope"], columns: [{ func: "count", as: "n" }] }),
      "aggregate",
      /列 "nope" 不存在，可用列："region"、"product"、"amount"、"day"/,
    );
  });

  test("field 引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: [], columns: [{ func: "sum", field: "nope", as: "s" }] }),
      "aggregate",
      /列 "nope" 不存在，可用列："region"、"product"、"amount"、"day"/,
    );
  });

  test("orderBy 引用不存在的列时抛 FormulaError", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: [], columns: [{ func: "first", field: "amount", as: "f", orderBy: "nope" }] }),
      "aggregate",
      /列 "nope" 不存在，可用列："region"、"product"、"amount"、"day"/,
    );
  });

  test("groupBy 中列名重复时抛错", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: ["region", "region"], columns: [{ func: "count", as: "n" }] }),
      "aggregate",
      /groupBy 中的列重复："region"/,
    );
  });

  test("输出名 as 重复时抛错", () => {
    expectFormulaError(
      () =>
        run({
          op: "aggregate",
          groupBy: [],
          columns: [
            { func: "sum", field: "amount", as: "x" },
            { func: "count", as: "x" },
          ],
        }),
      "aggregate",
      /聚合结果的列重复："x"/,
    );
  });

  test("输出名 as 与分组列重名时抛错", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: ["region"], columns: [{ func: "count", as: "region" }] }),
      "aggregate",
      /聚合结果的列重复："region"/,
    );
  });

  test("除 count 外的函数必须给 field", () => {
    for (const func of ["sum", "avg", "min", "max", "first", "last", "countDistinct"] as const) {
      expectFormulaError(
        () => run({ op: "aggregate", groupBy: [], columns: [{ func, as: "x" }] }),
        "aggregate",
        new RegExp(`聚合函数 ${func}（输出列 "x"）必须提供 field`),
      );
    }
  });

  test("as 为空时抛错", () => {
    expectFormulaError(
      () => run({ op: "aggregate", groupBy: [], columns: [{ func: "count", as: "" }] }),
      "aggregate",
      /聚合列的输出名（as）必须是非空字符串/,
    );
  });

  test("不支持的聚合函数抛错并列出可用函数", () => {
    const bad = { op: "aggregate", groupBy: [], columns: [{ func: "median", field: "amount", as: "m" }] } as unknown as AggregateOp;
    expectFormulaError(() => run(bad), "aggregate", /不支持的聚合函数 median，可用函数：sum、count、countDistinct、avg、min、max、first、last/);
  });

  test("sum/avg 遇到非数值时抛 FormulaError", () => {
    const table = tableFromRows([
      { v: 1 },
      { v: "abc" },
    ]);
    expectFormulaError(() => run({ op: "aggregate", groupBy: [], columns: [{ func: "sum", field: "v", as: "s" }] }, table), "aggregate", /列 "v" 含.*无法执行 sum/);
    expectFormulaError(() => run({ op: "aggregate", groupBy: [], columns: [{ func: "avg", field: "v", as: "a" }] }, table), "aggregate", /列 "v" 含.*无法执行 avg/);
  });

  test("groupBy 不是数组时抛错", () => {
    const bad = { op: "aggregate", groupBy: "region", columns: [] } as unknown as AggregateOp;
    expectFormulaError(() => run(bad), "aggregate", /groupBy 必须是数组/);
  });
});

describe("aggregate: 不可变性", () => {
  test("不修改输入", () => {
    const before = snapshot(sales);
    run({ op: "aggregate", groupBy: ["region"], columns: [{ func: "sum", field: "amount", as: "total" }] });
    assert.equal(snapshot(sales), before);
    assert.equal(sales.rows.length, 4);
    assert.equal("total" in sales.rows[0]!, false);
  });
});
