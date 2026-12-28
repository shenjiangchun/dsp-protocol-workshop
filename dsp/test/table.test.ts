import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import {
  assertNoDuplicateColumns,
  columnNameAt,
  inferColumnType,
  projectColumns,
  renameColumn,
  tableFromRows,
  tableLength,
} from "../src/core/table.ts";
import { expectFormulaError } from "./formula-fixtures.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

describe("inferColumnType", () => {
  test("全是字符串为 string", () => {
    assert.equal(inferColumnType(["a", "b"]), "string");
    assert.equal(inferColumnType(["a"]), "string");
    assert.equal(inferColumnType([""]), "string");
  });

  test("ISO 日期串与普通字符串混在一起时为 string", () => {
    assert.equal(inferColumnType(["2024-01-01", "hello"]), "string");
    assert.equal(inferColumnType(["2024/01/01", "2024-01-01"]), "string");
  });

  test("全是数字（不含 NaN）为 number", () => {
    assert.equal(inferColumnType([1, 2.5, -3, 0]), "number");
    assert.equal(inferColumnType([Infinity]), "number");
    assert.equal(inferColumnType([1, NaN]), "unknown");
    assert.equal(inferColumnType([NaN]), "unknown");
  });

  test("全是布尔为 boolean", () => {
    assert.equal(inferColumnType([true, false]), "boolean");
    assert.equal(inferColumnType([true]), "boolean");
  });

  test("全是 Date 或 ISO 日期字符串为 date", () => {
    assert.equal(inferColumnType([new Date(0), new Date(86400000)]), "date");
    assert.equal(inferColumnType([iso(0), iso(86400000)]), "date");
    assert.equal(inferColumnType(["2024-01-15", "2024-02-15"]), "date");
    assert.equal(inferColumnType(["2024-01-15T10:30Z", "2024-01-15T10:30:00.123+08:00"]), "date");
    assert.equal(inferColumnType([new Date(0), iso(86400000)]), "date");
  });

  test("非法的日期串不算日期", () => {
    assert.equal(inferColumnType(["2024-13-45"]), "string");
    assert.equal(inferColumnType(["abc"]), "string");
  });

  test("全为 null 或 undefined 为 null", () => {
    assert.equal(inferColumnType([null, null]), "null");
    assert.equal(inferColumnType([undefined]), "null");
    assert.equal(inferColumnType([null, undefined, null]), "null");
  });

  test("混合了 null 与某一种类型时取那一种类型", () => {
    assert.equal(inferColumnType([null, 1, 2]), "number");
    assert.equal(inferColumnType(["a", null, undefined]), "string");
    assert.equal(inferColumnType([null, true]), "boolean");
    assert.equal(inferColumnType([null, new Date(0), undefined]), "date");
    assert.equal(inferColumnType([undefined, null, iso(0)]), "date");
  });

  test("多种类型混合为 unknown", () => {
    assert.equal(inferColumnType([1, "a"]), "unknown");
    assert.equal(inferColumnType([true, 1]), "unknown");
    assert.equal(inferColumnType([new Date(0), 1]), "unknown");
    assert.equal(inferColumnType([null, 1, "a"]), "unknown");
    assert.equal(inferColumnType([{ a: 1 }, { a: 2 }]), "unknown");
    assert.equal(inferColumnType([[1], [2]]), "unknown");
  });

  test("空数组为 unknown", () => {
    assert.equal(inferColumnType([]), "unknown");
  });
});

describe("tableFromRows", () => {
  test("未给 columns 时按首次出现的键顺序推断列", () => {
    const table = tableFromRows([{ b: "x", a: 1 }, { c: true, a: 2 }]);
    assert.deepEqual(table.columns, [
      { name: "b", type: "string" },
      { name: "a", type: "number" },
      { name: "c", type: "boolean" },
    ]);
  });

  test("列类型取全部值的公共类型", () => {
    const table = tableFromRows([
      { id: 1, name: "a", at: new Date(0), flag: true, memo: null },
      { id: 2, name: null, at: iso(86400000), flag: null, memo: undefined },
      { id: null, name: "c", at: null, flag: false, memo: null },
    ]);
    assert.deepEqual(table.columns, [
      { name: "id", type: "number" },
      { name: "name", type: "string" },
      { name: "at", type: "date" },
      { name: "flag", type: "boolean" },
      { name: "memo", type: "null" },
    ]);
  });

  test("类型不一致的列为 unknown", () => {
    const table = tableFromRows([{ v: 1 }, { v: "1" }]);
    assert.deepEqual(table.columns, [{ name: "v", type: "unknown" }]);
  });

  test("后面的行才出现的键也参与推断，缺键的行按空值处理", () => {
    const table = tableFromRows([{ a: 1 }, { b: "x" }]);
    assert.deepEqual(table.columns, [
      { name: "a", type: "number" },
      { name: "b", type: "string" },
    ]);
    assert.deepEqual(table.rows, [{ a: 1 }, { b: "x" }]);
  });

  test("行原样保留在新数组里", () => {
    const rows = [{ a: 1 }, { a: 2 }];
    const table = tableFromRows(rows);
    assert.deepEqual(table.rows, rows);
    assert.notEqual(table.rows, rows);
    assert.equal(table.rows[0], rows[0]);
  });

  test("空数组得到没有列的空表格", () => {
    assert.deepEqual(tableFromRows([]), { columns: [], rows: [] });
  });

  test("给了 columns 时原样采用并复制列定义", () => {
    const columns = [{ name: "a", type: "string" as const }];
    const table = tableFromRows([{ a: 1 }], columns);
    assert.deepEqual(table.columns, [{ name: "a", type: "string" }]);
    assert.notEqual(table.columns, columns);
    assert.notEqual(table.columns[0], columns[0]);
  });

  test("显式 columns 重复时抛 FormulaError", () => {
    expectFormulaError(
      () => tableFromRows([], [
        { name: "a", type: "number" },
        { name: "a", type: "string" },
      ]),
      "tableFromRows",
      /列名重复："a"/,
    );
  });
});

describe("columnNameAt", () => {
  const table = tableFromRows([{ a: 1, b: "x", c: true }]);

  test("返回指定序号的列名", () => {
    assert.equal(columnNameAt(table, 0), "a");
    assert.equal(columnNameAt(table, 1), "b");
    assert.equal(columnNameAt(table, 2), "c");
  });

  test("序号超出范围时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(() => columnNameAt(table, 3), "columnNameAt", /列序号 3 超出范围.*可用列："a"、"b"、"c"/);
    expectFormulaError(() => columnNameAt(table, -1), "columnNameAt", /超出范围/);
  });

  test("出错时使用调用方指定的名字作为 op", () => {
    expectFormulaError(() => columnNameAt(table, 9, "myOp"), "myOp", /超出范围/);
  });

  test("空表格上任何序号都超出范围", () => {
    expectFormulaError(() => columnNameAt(tableFromRows([]), 0), "columnNameAt", /可用列：（无列）/);
  });
});

describe("renameColumn", () => {
  const table = tableFromRows([
    { id: 1, name: "a" },
    { id: 2, name: "b" },
  ]);

  test("改列名并同步改每一行的键，位置与类型不变", () => {
    const renamed = renameColumn(table, "name", "title");
    assert.deepEqual(renamed.columns, [
      { name: "id", type: "number" },
      { name: "title", type: "string" },
    ]);
    assert.deepEqual(renamed.rows, [{ id: 1, title: "a" }, { id: 2, title: "b" }]);
  });

  test("不修改原表格", () => {
    const before = JSON.stringify(table);
    renameColumn(table, "name", "title");
    assert.equal(JSON.stringify(table), before);
    assert.deepEqual(table.rows, [
      { id: 1, name: "a" },
      { id: 2, name: "b" },
    ]);
  });

  test("改成相同的名字时返回等价的表格", () => {
    const same = renameColumn(table, "name", "name");
    assert.deepEqual(same, table);
    assert.notEqual(same, table);
  });

  test("源列不存在时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(() => renameColumn(table, "nope", "x"), "renameColumn", /列 "nope" 不存在，无法改名，可用列："id"、"name"/);
  });

  test("新列名与已有列重复时抛错", () => {
    expectFormulaError(() => renameColumn(table, "name", "id"), "renameColumn", /"id" 与已有列重复/);
  });

  test("新列名为空时抛错", () => {
    expectFormulaError(() => renameColumn(table, "name", ""), "renameColumn", /新列名必须是非空字符串/);
  });

  test("空表格上同样可以改名", () => {
    const renamed = renameColumn(tableFromRows([], [{ name: "a", type: "number" }]), "a", "b");
    assert.deepEqual(renamed, { columns: [{ name: "b", type: "number" }], rows: [] });
  });
});

describe("projectColumns", () => {
  const table: Table = tableFromRows([
    { id: 1, name: "a", flag: true },
    { id: 2, name: "b", flag: false },
  ]);

  test("只保留指定的列并按指定顺序排列", () => {
    const projected = projectColumns(table, ["name", "id"]);
    assert.deepEqual(projected.columns, [
      { name: "name", type: "string" },
      { name: "id", type: "number" },
    ]);
    assert.deepEqual(projected.rows, [{ name: "a", id: 1 }, { name: "b", id: 2 }]);
  });

  test("不修改原表格", () => {
    const before = JSON.stringify(table);
    projectColumns(table, ["id"]);
    assert.equal(JSON.stringify(table), before);
  });

  test("列不存在时抛 FormulaError 并列出可用列", () => {
    expectFormulaError(() => projectColumns(table, ["id", "nope"]), "projectColumns", /列 "nope" 不存在，可用列："id"、"name"、"flag"/);
  });

  test("列名重复时抛错", () => {
    expectFormulaError(() => projectColumns(table, ["id", "id"]), "projectColumns", /列重复："id"/);
  });

  test("空列表得到没有列的表格", () => {
    assert.deepEqual(projectColumns(table, []), { columns: [], rows: [{}, {}] });
  });

  test("空表格上同样可以投影", () => {
    const empty = tableFromRows([], [{ name: "a", type: "number" }]);
    assert.deepEqual(projectColumns(empty, ["a"]), empty);
  });
});

describe("tableLength", () => {
  test("返回行数", () => {
    assert.equal(tableLength(tableFromRows([])), 0);
    assert.equal(tableLength(tableFromRows([{ a: 1 }])), 1);
    assert.equal(tableLength(tableFromRows([{ a: 1 }, { a: 2 }, { a: 3 }])), 3);
  });
});

describe("assertNoDuplicateColumns", () => {
  test("列名唯一时正常返回", () => {
    assert.doesNotThrow(() => assertNoDuplicateColumns(tableFromRows([{ a: 1, b: 2 }])));
    assert.doesNotThrow(() => assertNoDuplicateColumns(tableFromRows([])));
  });

  test("列名重复时抛 FormulaError，信息列出重复列与全部列", () => {
    const table: Table = {
      columns: [
        { name: "a", type: "number" },
        { name: "b", type: "number" },
        { name: "a", type: "string" },
      ],
      rows: [],
    };
    expectFormulaError(() => assertNoDuplicateColumns(table), "assertNoDuplicateColumns", /列名重复："a"，当前列："a"、"b"、"a"/);
  });

  test("使用调用方指定的名字作为 op", () => {
    const table: Table = { columns: [{ name: "a", type: "number" }, { name: "a", type: "number" }], rows: [] };
    expectFormulaError(() => assertNoDuplicateColumns(table, "union"), "union", /列名重复/);
  });
});
