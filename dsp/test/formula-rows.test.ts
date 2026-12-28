import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, peopleTable, snapshot } from "./formula-fixtures.ts";
import { runFilter, runLimit, runSelect, runUnion } from "../src/formula/rows.ts";

const source: Table = tableFromRows([
  { id: 1, name: "张三", dept: "研发", salary: 12000 },
  { id: 2, name: "李四", dept: "研发", salary: 9000 },
  { id: 3, name: "王五", dept: "市场", salary: null },
]);

describe("select", () => {
  test("按给定顺序取列，行只保留这些列", () => {
    const result = runSelect(source, { op: "select", columns: [{ name: "name" }, { name: "id" }] }, evalExpr, noBase);
    deepEqual(result.columns, [
      { name: "name", type: "string" },
      { name: "id", type: "number" },
    ]);
    deepEqual(result.rows, [{ name: "张三", id: 1 }, { name: "李四", id: 2 }, { name: "王五", id: 3 }]);
  });

  test("用 as 改名", () => {
    const result = runSelect(source, { op: "select", columns: [{ name: "id", as: "编号" }, { name: "name" }] }, evalExpr, noBase);
    deepEqual(result.columns, [
      { name: "编号", type: "number" },
      { name: "name", type: "string" },
    ]);
    deepEqual(result.rows[0], { 编号: 1, name: "张三" });
  });

  test("保留 null 值", () => {
    const result = runSelect(source, { op: "select", columns: [{ name: "salary" }] }, evalExpr, noBase);
    deepEqual(result.rows, [{ salary: 12000 }, { salary: 9000 }, { salary: null }]);
  });

  test("空表格返回结构正确的空表格", () => {
    const empty = tableFromRows([], [
      { name: "id", type: "number" },
      { name: "name", type: "string" },
    ]);
    const result = runSelect(empty, { op: "select", columns: [{ name: "name", as: "姓名" }] }, evalExpr, noBase);
    deepEqual(result, { columns: [{ name: "姓名", type: "string" }], rows: [] });
  });

  test("引用不存在的列时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(
      () => runSelect(source, { op: "select", columns: [{ name: "id" }, { name: "nope" }] }, evalExpr, noBase),
      "select",
      /列 "nope" 不存在，可用列："id"、"name"、"dept"、"salary"/,
    );
  });

  test("空表格上也按列定义校验列名", () => {
    expectFormulaError(
      () => runSelect(tableFromRows([]), { op: "select", columns: [{ name: "a" }] }, evalExpr, noBase),
      "select",
      /列 "a" 不存在，可用列：（无列）/,
    );
  });

  test("改名后列名重复时抛错", () => {
    expectFormulaError(
      () => runSelect(source, { op: "select", columns: [{ name: "id" }, { name: "name", as: "id" }] }, evalExpr, noBase),
      "select",
      /列名重复："id"/,
    );
  });

  test("同一列取两次且没有别名时抛错", () => {
    expectFormulaError(
      () => runSelect(source, { op: "select", columns: [{ name: "id" }, { name: "id" }] }, evalExpr, noBase),
      "select",
      /列名重复："id"/,
    );
  });

  test("同一列取两次并分别起别名是允许的", () => {
    const result = runSelect(
      source,
      { op: "select", columns: [{ name: "id", as: "a" }, { name: "id", as: "b" }] },
      evalExpr,
      noBase,
    );
    deepEqual(result.rows, [{ a: 1, b: 1 }, { a: 2, b: 2 }, { a: 3, b: 3 }]);
  });

  test("别名为空时抛错", () => {
    expectFormulaError(
      () => runSelect(source, { op: "select", columns: [{ name: "id", as: "" }] }, evalExpr, noBase),
      "select",
      /别名（as）必须是非空字符串/,
    );
  });

  test("columns 不是数组时抛错", () => {
    expectFormulaError(
      () => runSelect(source, { op: "select", columns: "id" as unknown as [] }, evalExpr, noBase),
      "select",
      /columns 必须是数组/,
    );
  });

  test("不修改输入", () => {
    const before = snapshot(source);
    runSelect(source, { op: "select", columns: [{ name: "name", as: "x" }] }, evalExpr, noBase);
    assert.equal(snapshot(source), before);
    assert.notEqual(runSelect(source, { op: "select", columns: [{ name: "id" }] }, evalExpr, noBase).columns, source.columns);
  });
});

describe("filter", () => {
  test("只保留条件为真的行", () => {
    const result = runFilter(source, { op: "filter", where: "salary > 10000" }, evalExpr, noBase);
    deepEqual(result.rows, [{ id: 1, name: "张三", dept: "研发", salary: 12000 }]);
  });

  test("列定义保持不变", () => {
    const result = runFilter(source, { op: "filter", where: "id > 100" }, evalExpr, noBase);
    deepEqual(result.columns, source.columns);
    assert.notEqual(result.columns, source.columns);
  });

  test("null、undefined、0、空串、false 视为假", () => {
    const table = tableFromRows([
      { id: 1, flag: 1 },
      { id: 2, flag: null },
      { id: 3, flag: 0 },
      { id: 4, flag: "" },
      { id: 5, flag: false },
      { id: 6, flag: true },
      { id: 7 },
    ]);
    const result = runFilter(table, { op: "filter", where: "flag" }, evalExpr, noBase);
    deepEqual(column(result, "id"), [1, 6]);
  });

  test("含 null 的数据：比较条件对 null 为假", () => {
    const result = runFilter(source, { op: "filter", where: "salary != null" }, evalExpr, noBase);
    deepEqual(column(result, "id"), [1, 2]);
    const kept = runFilter(source, { op: "filter", where: "salary === null" }, evalExpr, noBase);
    deepEqual(column(kept, "id"), [3]);
  });

  test("字段名 === 值", () => {
    const result = runFilter(source, { op: "filter", where: 'dept === "市场"' }, evalExpr, noBase);
    deepEqual(column(result, "id"), [3]);
    const byNumber = runFilter(source, { op: "filter", where: "id === 2" }, evalExpr, noBase);
    deepEqual(column(byNumber, "id"), [2]);
  });

  test("作用域是 base 与行字段的合并，行字段覆盖 base", () => {
    const base = { dept: "市场", marker: "m" };
    const result = runFilter(source, { op: "filter", where: "dept === '市场'" }, evalExpr, base);
    deepEqual(column(result, "id"), [3]);
    const byBase = runFilter(source, { op: "filter", where: "marker === 'm'" }, evalExpr, base);
    deepEqual(column(byBase, "id"), [1, 2, 3]);
  });

  test("空表格返回空表格", () => {
    const result = runFilter(tableFromRows([]), { op: "filter", where: "id > 0" }, evalExpr, noBase);
    deepEqual(result, { columns: [], rows: [] });
  });

  test("没有行满足条件时得到空表格", () => {
    const result = runFilter(source, { op: "filter", where: "id > 999" }, evalExpr, noBase);
    deepEqual(result, { columns: source.columns, rows: [] });
  });

  test("不修改输入", () => {
    const before = snapshot(source);
    runFilter(source, { op: "filter", where: "id > 0" }, evalExpr, noBase);
    assert.equal(snapshot(source), before);
    assert.equal(source.rows.length, 3);
  });

  test("where 为空时抛 FormulaError", () => {
    expectFormulaError(() => runFilter(source, { op: "filter", where: "" }, evalExpr, noBase), "filter", /必须提供过滤条件/);
    expectFormulaError(() => runFilter(source, { op: "filter", where: "  " }, evalExpr, noBase), "filter", /必须提供过滤条件/);
  });

  test("求值器抛出的错误原样向外抛出", () => {
    assert.throws(() => runFilter(source, { op: "filter", where: "不支持的表达式 !" }, evalExpr, noBase), /测试求值器不支持的表达式/);
  });
});

describe("limit", () => {
  test("取前 count 行", () => {
    const result = runLimit(source, { op: "limit", count: 2 }, evalExpr, noBase);
    deepEqual(column(result, "id"), [1, 2]);
    deepEqual(result.columns, source.columns);
  });

  test("offset 跳过前面的行", () => {
    const result = runLimit(source, { op: "limit", count: 2, offset: 1 }, evalExpr, noBase);
    deepEqual(column(result, "id"), [2, 3]);
  });

  test("count 超过剩余行数时取全部剩余行", () => {
    const result = runLimit(source, { op: "limit", count: 100, offset: 2 }, evalExpr, noBase);
    deepEqual(column(result, "id"), [3]);
  });

  test("count 为 0 或 offset 超出行数时得到空表格", () => {
    deepEqual(runLimit(source, { op: "limit", count: 0 }, evalExpr, noBase).rows, []);
    deepEqual(runLimit(source, { op: "limit", count: 5, offset: 10 }, evalExpr, noBase).rows, []);
  });

  test("空表格返回空表格", () => {
    const result = runLimit(tableFromRows([]), { op: "limit", count: 3, offset: 1 }, evalExpr, noBase);
    deepEqual(result, { columns: [], rows: [] });
  });

  test("不修改输入", () => {
    const before = snapshot(source);
    runLimit(source, { op: "limit", count: 1 }, evalExpr, noBase);
    assert.equal(snapshot(source), before);
  });

  test("count 或 offset 不是非负整数时抛 FormulaError", () => {
    expectFormulaError(() => runLimit(source, { op: "limit", count: -1 }, evalExpr, noBase), "limit", /count 必须是非负整数/);
    expectFormulaError(() => runLimit(source, { op: "limit", count: 1.5 }, evalExpr, noBase), "limit", /count 必须是非负整数/);
    expectFormulaError(() => runLimit(source, { op: "limit", count: NaN }, evalExpr, noBase), "limit", /count 必须是非负整数/);
    expectFormulaError(() => runLimit(source, { op: "limit", count: 1, offset: -1 }, evalExpr, noBase), "limit", /offset 必须是非负整数/);
  });
});

describe("union", () => {
  test("按顺序纵向拼接，列取并集并按首次出现排序，缺失的列填 null", () => {
    const a = tableFromRows([{ a: 1 }, { a: 2 }]);
    const b = tableFromRows([{ b: "x" }]);
    const c = tableFromRows([{ b: "y", d: true, a: 3 }]);
    const result = runUnion(a, { op: "union", with: [b, c] }, evalExpr, noBase);
    deepEqual(result.columns, [
      { name: "a", type: "number" },
      { name: "b", type: "string" },
      { name: "d", type: "boolean" },
    ]);
    deepEqual(result.rows, [
      { a: 1, b: null, d: null },
      { a: 2, b: null, d: null },
      { a: null, b: "x", d: null },
      { a: 3, b: "y", d: true },
    ]);
  });

  test("列完全对齐时直接拼接", () => {
    const result = runUnion(source, { op: "union", with: [source] }, evalExpr, noBase);
    deepEqual(result.columns, source.columns);
    deepEqual(result.rows, [...source.rows, ...source.rows]);
  });

  test("同一列在各表格中类型不一致时为 unknown", () => {
    const numbers = tableFromRows([{ v: 1 }, { v: null }]);
    const strings = tableFromRows([{ v: "1" }]);
    const result = runUnion(numbers, { op: "union", with: [strings] }, evalExpr, noBase);
    deepEqual(result.columns, [{ name: "v", type: "unknown" }]);
  });

  test("同一列在各表格中类型一致（含整列为 null 的情况）时保留该类型", () => {
    const numbers = tableFromRows([{ v: 1 }]);
    const nulls = tableFromRows([{ v: null }]);
    const result = runUnion(numbers, { op: "union", with: [nulls] }, evalExpr, noBase);
    deepEqual(result.columns, [{ name: "v", type: "number" }]);
  });

  test("输入是空表格时结果只包含各表格的列", () => {
    const result = runUnion(tableFromRows([]), { op: "union", with: [tableFromRows([{ a: 1 }])] }, evalExpr, noBase);
    deepEqual(result, { columns: [{ name: "a", type: "number" }], rows: [{ a: 1 }] });
  });

  test("各表格都是空表格时得到空表格", () => {
    const empty = tableFromRows([], [{ name: "a", type: "number" }]);
    const other = tableFromRows([], [{ name: "b", type: "string" }]);
    const result = runUnion(empty, { op: "union", with: [other] }, evalExpr, noBase);
    deepEqual(result, {
      columns: [
        { name: "a", type: "number" },
        { name: "b", type: "string" },
      ],
      rows: [],
    });
  });

  test("with 为空数组时等于复制输入", () => {
    const result = runUnion(source, { op: "union", with: [] }, evalExpr, noBase);
    deepEqual(result, source);
    assert.notEqual(result, source);
  });

  test("with 不是数组或元素不是表格时抛 FormulaError", () => {
    expectFormulaError(() => runUnion(source, { op: "union", with: null as unknown as Table[] }, evalExpr, noBase), "union", /with 必须是数组/);
    expectFormulaError(
      () => runUnion(source, { op: "union", with: [{} as unknown as Table] }, evalExpr, noBase),
      "union",
      /with\[0\] 必须是表格/,
    );
  });

  test("参与拼接的表格有重复列时抛错", () => {
    const broken: Table = {
      columns: [
        { name: "a", type: "number" },
        { name: "a", type: "number" },
      ],
      rows: [],
    };
    expectFormulaError(() => runUnion(source, { op: "union", with: [broken] }, evalExpr, noBase), "union", /列名重复："a"/);
  });

  test("不修改输入", () => {
    const other = tableFromRows([{ a: 1 }]);
    const before = snapshot(source);
    const otherBefore = snapshot(other);
    const result = runUnion(source, { op: "union", with: [other] }, evalExpr, noBase);
    assert.equal(snapshot(source), before);
    assert.equal(snapshot(other), otherBefore);
    assert.equal(result.rows.length, source.rows.length + 1);
  });

  test("与 people 样例拼接后各列类型保持正确", () => {
    const extra = tableFromRows([{ id: 6, name: "周八", dept: "研发", salary: 1 }]);
    const result = runUnion(peopleTable, { op: "union", with: [extra] }, evalExpr, noBase);
    deepEqual(result.columns, peopleTable.columns);
    assert.equal(result.rows.length, 6);
  });
});
