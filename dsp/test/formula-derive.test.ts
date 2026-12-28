import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { runDerive } from "../src/formula/derive.ts";
import type { DeriveOp } from "../src/formula/types.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, peopleTable, snapshot } from "./formula-fixtures.ts";

const run = (spec: DeriveOp, table: Table = peopleTable, base: Record<string, unknown> = noBase): Table =>
  runDerive(table, spec, evalExpr, base);

const scores = tableFromRows([
  { player: "a", team: "X", score: 100 },
  { player: "b", team: "X", score: 90 },
  { player: "c", team: "Y", score: 90 },
  { player: "d", team: "X", score: 80 },
  { player: "e", team: "Y", score: null },
]);

describe("derive: value 模式", () => {
  test("逐行求值并追加为新列，类型按结果推断", () => {
    const result = run({ op: "derive", name: "raised", value: "salary + 1000" });
    deepEqual(result.columns, [...peopleTable.columns, { name: "raised", type: "number" }]);
    deepEqual(column(result, "raised"), [13000, 10000, 9000, null, 8000]);
    deepEqual(result.rows[0], { id: 1, name: "张三", dept: "研发", salary: 12000, raised: 13000 });
  });

  test("结果全是字符串时类型为 string", () => {
    const result = run({ op: "derive", name: "who", value: "name" });
    deepEqual(result.columns.at(-1), { name: "who", type: "string" });
  });

  test("结果全是 null 时类型为 null", () => {
    const table = tableFromRows([
      { a: 1, b: null },
      { a: 2, b: null },
    ]);
    const result = run({ op: "derive", name: "copy", value: "b" }, table);
    deepEqual(result.columns.at(-1), { name: "copy", type: "null" });
    deepEqual(column(result, "copy"), [null, null]);
  });

  test("含 null 的数据：其他列的 null 原样保留", () => {
    const result = run({ op: "derive", name: "tag", value: "dept" });
    deepEqual(column(result, "salary"), [12000, 9000, 8000, null, 7000]);
    deepEqual(column(result, "tag"), ["研发", "研发", "市场", "市场", "人事"]);
  });

  test("作用域是 base 与行的合并，行字段覆盖 base", () => {
    const base = { dept: "X", rate: 0.1 };
    const fromRow = run({ op: "derive", name: "d", value: "dept" }, peopleTable, base);
    deepEqual(column(fromRow, "d"), ["研发", "研发", "市场", "市场", "人事"]);
    const fromBase = run({ op: "derive", name: "r", value: "rate" }, peopleTable, base);
    deepEqual(column(fromBase, "r"), [0.1, 0.1, 0.1, 0.1, 0.1]);
    deepEqual(base, { dept: "X", rate: 0.1 });
  });

  test("空表格返回结构正确的空表格", () => {
    const empty = tableFromRows([], [
      { name: "id", type: "number" },
      { name: "name", type: "string" },
    ]);
    const result = run({ op: "derive", name: "extra", value: "id + 1" }, empty);
    deepEqual(result, {
      columns: [
        { name: "id", type: "number" },
        { name: "name", type: "string" },
        { name: "extra", type: "unknown" },
      ],
      rows: [],
    });
  });

  test("列名已存在时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => run({ op: "derive", name: "salary", value: "id" }),
      "derive",
      /新增列 "salary" 已存在，可用列："id"、"name"、"dept"、"salary"/,
    );
  });

  test("既没有 value 也没有 func 时抛错", () => {
    expectFormulaError(() => run({ op: "derive", name: "x" }), "derive", /必须提供 value 或 func/);
  });

  test("value 与 func 同时给时抛错", () => {
    expectFormulaError(
      () => run({ op: "derive", name: "x", value: "id", func: "rank", orderBy: "id" }),
      "derive",
      /value 与 func 只能提供一个/,
    );
  });

  test("value 为空白时抛错", () => {
    expectFormulaError(() => run({ op: "derive", name: "x", value: "  " }), "derive", /表达式（value）必须是非空字符串/);
  });

  test("name 为空时抛错", () => {
    expectFormulaError(() => run({ op: "derive", name: "", value: "id" }), "derive", /新增列名（name）必须是非空字符串/);
  });

  test("不修改输入", () => {
    const before = snapshot(peopleTable);
    run({ op: "derive", name: "raised", value: "salary + 1000" });
    assert.equal(snapshot(peopleTable), before);
    assert.equal("raised" in peopleTable.rows[0]!, false);
  });
});

describe("derive: 窗口函数", () => {
  test("lag 默认往前 1 行：分区内按 orderBy 排序，越界为 null", () => {
    const result = run({ op: "derive", name: "prev", func: "lag", expr: "salary", partitionBy: ["dept"], orderBy: "id" });
    deepEqual(column(result, "prev"), [null, 12000, null, 8000, null]);
    deepEqual(result.columns.at(-1), { name: "prev", type: "number" });
  });

  test("lag 不分区", () => {
    const result = run({ op: "derive", name: "prev", func: "lag", expr: "salary", orderBy: "id" });
    deepEqual(column(result, "prev"), [null, 12000, 9000, 8000, null]);
  });

  test("lag 的 offset 指定往前几行", () => {
    const result = run({ op: "derive", name: "prev2", func: "lag", expr: "salary", orderBy: "id", offset: 2 });
    deepEqual(column(result, "prev2"), [null, null, 12000, 9000, 8000]);
  });

  test("lag 的 offset 为 0 时取当前行", () => {
    const result = run({ op: "derive", name: "same", func: "lag", expr: "salary", orderBy: "id", offset: 0 });
    deepEqual(column(result, "same"), [12000, 9000, 8000, null, 7000]);
  });

  test("lead 往后取行", () => {
    const result = run({ op: "derive", name: "next", func: "lead", expr: "salary", partitionBy: ["dept"], orderBy: "id" });
    deepEqual(column(result, "next"), [9000, null, null, null, null]);
    deepEqual(result.columns.at(-1), { name: "next", type: "number" });
  });

  test("窗口内全部越界时取值全为 null，列类型为 null", () => {
    const result = run({ op: "derive", name: "far", func: "lead", expr: "salary", orderBy: "id", offset: 10 });
    deepEqual(column(result, "far"), [null, null, null, null, null]);
    deepEqual(result.columns.at(-1), { name: "far", type: "null" });
  });

  test("lead 不分区，下一行的 null 就是取到的值", () => {
    const result = run({ op: "derive", name: "next", func: "lead", expr: "salary", orderBy: "id" });
    deepEqual(column(result, "next"), [9000, 8000, null, 7000, null]);
    deepEqual(result.columns.at(-1), { name: "next", type: "number" });
  });

  test("lead 的 offset", () => {
    const result = run({ op: "derive", name: "next2", func: "lead", expr: "name", orderBy: "id", offset: 2 });
    deepEqual(column(result, "next2"), ["王五", "赵六", "孙七", null, null]);
    deepEqual(result.columns.at(-1), { name: "next2", type: "string" });
  });

  test("expr 是表达式，并且在目标行的作用域上求值", () => {
    const result = run({ op: "derive", name: "prevPlus", func: "lag", expr: "salary + 1", orderBy: "id" });
    deepEqual(column(result, "prevPlus"), [null, 12001, 9001, 8001, null]);
  });

  test("输出行序与输入一致", () => {
    const result = run({ op: "derive", name: "r", func: "rank", orderBy: "salary" });
    deepEqual(column(result, "id"), [1, 2, 3, 4, 5]);
  });

  test("orderBy 相同的行保持原有顺序（稳定排序）", () => {
    const table = tableFromRows([
      { g: 1, v: "a", t: 1 },
      { g: 1, v: "b", t: 1 },
      { g: 1, v: "c", t: 0 },
    ]);
    const result = run({ op: "derive", name: "prev", func: "lag", expr: "v", orderBy: "t" }, table);
    deepEqual(column(result, "prev"), ["c", "a", null]);
  });

  test("rank 按 orderBy 降序排名，并列同名次，从 1 开始", () => {
    const result = run({ op: "derive", name: "rk", func: "rank", orderBy: "score" }, scores);
    deepEqual(column(result, "rk"), [1, 2, 2, 4, 5]);
    deepEqual(result.columns.at(-1), { name: "rk", type: "number" });
  });

  test("denseRank 名次连续", () => {
    const result = run({ op: "derive", name: "dr", func: "denseRank", orderBy: "score" }, scores);
    deepEqual(column(result, "dr"), [1, 2, 2, 3, 4]);
  });

  test("含 null 的数据：orderBy 为 null 的行排在最后", () => {
    const result = run({ op: "derive", name: "rk", func: "denseRank", orderBy: "score" }, scores);
    deepEqual(result.rows[4]?.rk, 4);
  });

  test("分区内排名", () => {
    const byTeam = run({ op: "derive", name: "rk", func: "rank", expr: "score", partitionBy: ["team"], orderBy: "score" }, scores);
    deepEqual(column(byTeam, "rk"), [1, 2, 1, 3, 2]);
    const dense = run({ op: "derive", name: "dr", func: "denseRank", partitionBy: ["team"], orderBy: "score" }, scores);
    deepEqual(column(dense, "dr"), [1, 2, 1, 3, 2]);
  });

  test("rowNumber 分区内行号，不需要 orderBy", () => {
    const result = run({ op: "derive", name: "rn", func: "rowNumber", partitionBy: ["dept"] });
    deepEqual(column(result, "rn"), [1, 2, 1, 2, 1]);
  });

  test("rowNumber 不分区时是整表的行号", () => {
    const result = run({ op: "derive", name: "rn", func: "rowNumber" });
    deepEqual(column(result, "rn"), [1, 2, 3, 4, 5]);
  });

  test("rowNumber 给了 orderBy 时按它排序后再编号", () => {
    const result = run({ op: "derive", name: "rn", func: "rowNumber", orderBy: "salary" });
    deepEqual(column(result, "rn"), [4, 3, 2, 5, 1]);
  });

  test("空表格返回结构正确的空表格", () => {
    const empty = tableFromRows([], [
      { name: "id", type: "number" },
      { name: "score", type: "number" },
    ]);
    const result = run({ op: "derive", name: "rk", func: "rank", orderBy: "score", partitionBy: ["id"] }, empty);
    deepEqual(result, {
      columns: [
        { name: "id", type: "number" },
        { name: "score", type: "number" },
        { name: "rk", type: "unknown" },
      ],
      rows: [],
    });
    const rowNumber = run({ op: "derive", name: "rn", func: "rowNumber" }, empty);
    deepEqual(rowNumber.rows, []);
    deepEqual(rowNumber.columns.at(-1), { name: "rn", type: "unknown" });
  });

  test("lag/lead/rank/denseRank 必须给 orderBy", () => {
    for (const func of ["lag", "lead", "rank", "denseRank"] as const) {
      expectFormulaError(
        () => run({ op: "derive", name: "x", func, expr: "salary" }),
        "derive",
        new RegExp(`窗口函数 ${func} 必须提供 orderBy`),
      );
    }
  });

  test("lag/lead 必须给 expr", () => {
    expectFormulaError(() => run({ op: "derive", name: "x", func: "lag", orderBy: "id" }), "derive", /窗口函数 lag 必须提供 expr/);
    expectFormulaError(
      () => run({ op: "derive", name: "x", func: "lead", orderBy: "id", expr: " " }),
      "derive",
      /窗口函数 lead 必须提供 expr/,
    );
  });

  test("offset 不是整数时抛错", () => {
    expectFormulaError(
      () => run({ op: "derive", name: "x", func: "lag", expr: "salary", orderBy: "id", offset: 1.5 }),
      "derive",
      /offset 必须是整数，实际为 1\.5/,
    );
  });

  test("参数校验与数据无关：空表格上缺 expr、offset 不合法、缺 orderBy 同样报错", () => {
    const empty = tableFromRows([], [
      { name: "id", type: "number" },
      { name: "salary", type: "number" },
    ]);
    expectFormulaError(() => run({ op: "derive", name: "x", func: "lag", orderBy: "id" }, empty), "derive", /窗口函数 lag 必须提供 expr/);
    expectFormulaError(
      () => run({ op: "derive", name: "x", func: "lead", expr: "id", orderBy: "id", offset: 1.5 }, empty),
      "derive",
      /offset 必须是整数，实际为 1\.5/,
    );
    expectFormulaError(() => run({ op: "derive", name: "x", func: "rank" }, empty), "derive", /窗口函数 rank 必须提供 orderBy/);
    expectFormulaError(() => run({ op: "derive", name: "x", func: "lag", expr: "id", orderBy: "nope" }, empty), "derive", /列 "nope" 不存在/);
  });

  test("partitionBy 引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => run({ op: "derive", name: "x", func: "rank", orderBy: "id", partitionBy: ["dept", "nope"] }),
      "derive",
      /列 "nope" 不存在，可用列："id"、"name"、"dept"、"salary"/,
    );
  });

  test("orderBy 引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => run({ op: "derive", name: "x", func: "rowNumber", orderBy: "nope" }),
      "derive",
      /列 "nope" 不存在，可用列："id"、"name"、"dept"、"salary"/,
    );
  });

  test("不支持的窗口函数抛错并列出可用函数", () => {
    const bad = { op: "derive", name: "x", func: "ntile", orderBy: "id" } as unknown as DeriveOp;
    expectFormulaError(() => run(bad), "derive", /不支持的窗口函数 ntile，可用函数：lag、lead、rank、denseRank、rowNumber/);
  });

  test("partitionBy 不是数组时抛错", () => {
    const bad = { op: "derive", name: "x", func: "rowNumber", partitionBy: "dept" } as unknown as DeriveOp;
    expectFormulaError(() => run(bad), "derive", /partitionBy 必须是数组/);
  });

  test("不修改输入", () => {
    const before = snapshot(peopleTable);
    run({ op: "derive", name: "prev", func: "lag", expr: "salary", partitionBy: ["dept"], orderBy: "id" });
    run({ op: "derive", name: "rk", func: "rank", orderBy: "id" });
    assert.equal(snapshot(peopleTable), before);
  });
});
