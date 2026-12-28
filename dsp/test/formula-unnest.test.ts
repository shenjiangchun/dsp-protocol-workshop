import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tableFromRows, type Column, type Row, type Table } from "../src/core/table.ts";
import { Decimal } from "../src/expr/decimal.ts";
import { runUnnest } from "../src/formula/unnest.ts";
import type { UnnestOp, UnpivotOp } from "../src/formula/types.ts";
import { runUnpivot } from "../src/formula/unpivot.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, plain } from "./formula-fixtures.ts";

/** 不给 columns 时输入表格没有列定义（行可以是任意元素）；给了就按它校验字段路径。 */
const run = (spec: Omit<UnnestOp, "op">, rows: unknown[], columns?: readonly Column[]): Table =>
  runUnnest({ columns: columns === undefined ? [] : [...columns], rows: rows as Row[] }, { op: "unnest", ...spec }, evalExpr, noBase);

const orders = tableFromRows([
  { id: 1, tags: ["a", "b"] },
  { id: 2, tags: [] },
  { id: 3, tags: null },
]);

describe("unnest：不给 field", () => {
  test("元素是对象时它自己成为一行，列按首次出现的顺序推断", () => {
    deepEqual(run({}, [{ id: 1, name: "张三" }, { id: 2 }]), {
      columns: [
        { name: "id", type: "number" },
        { name: "name", type: "string" },
      ],
      rows: [{ id: 1, name: "张三" }, { id: 2 }],
    });
  });

  test("元素是标量时包成 value 列；空值元素跳过", () => {
    deepEqual(run({}, ["x", 2, null, undefined, true]), { columns: [{ name: "value", type: "unknown" }], rows: [{ value: "x" }, { value: 2 }, { value: true }] });
  });

  test("元素是数组时再展开一层", () => {
    deepEqual(run({}, [[1, 2], [3]]), { columns: [{ name: "value", type: "number" }], rows: [{ value: 1 }, { value: 2 }, { value: 3 }] });
  });

  test("元素是表格时取它的各行", () => {
    const part = tableFromRows([{ id: 9 }, { id: 10 }]);
    deepEqual(run({}, [part, orders]), {
      columns: [
        { name: "id", type: "number" },
        { name: "tags", type: "unknown" },
      ],
      rows: [{ id: 9 }, { id: 10 }, { id: 1, tags: ["a", "b"] }, { id: 2, tags: [] }, { id: 3, tags: null }],
    });
  });

  test("空数组得到没有列的空表格；数值规范成 Decimal", () => {
    deepEqual(run({}, []), { columns: [], rows: [] });
    const result = run({}, [5]);
    assert.ok((result.rows[0]?.value as unknown) instanceof Decimal);
  });
});

describe("unnest：给 field", () => {
  test("字段里的数组逐元素成行，元素是对象就是这一行", () => {
    const tickets = tableFromRows([
      { page: 1, data: [{ id: 7, title: "a" }, { id: 8, title: "b" }] },
      { page: 2, data: [] },
      { page: 3, data: null },
    ]);
    deepEqual(run({ field: "data" }, tickets.rows, tickets.columns), {
      columns: [
        { name: "id", type: "number" },
        { name: "title", type: "string" },
      ],
      rows: [{ id: 7, title: "a" }, { id: 8, title: "b" }],
    });
  });

  test("元素是标量时并回父行，列名是字段的最后一段，空值元素跳过", () => {
    deepEqual(run({ field: "tags" }, orders.rows, orders.columns), {
      columns: [
        { name: "id", type: "number" },
        { name: "tags", type: "string" },
      ],
      rows: [
        { id: 1, tags: "a" },
        { id: 1, tags: "b" },
      ],
    });
  });

  test("字段路径：沿路径找到数组，父行去掉这个键", () => {
    const rows = [{ page: 1, resp: { list: [1, 2], total: 2 } }];
    const columns = tableFromRows(rows).columns;
    deepEqual(run({ field: "resp.list" }, rows, columns), {
      columns: [
        { name: "page", type: "number" },
        { name: "resp", type: "unknown" },
        { name: "list", type: "number" },
      ],
      rows: [
        { page: 1, resp: { total: 2 }, list: 1 },
        { page: 1, resp: { total: 2 }, list: 2 },
      ],
    });
    // 原来的行对象不被修改
    assert.deepEqual(rows[0]?.resp, { list: [1, 2], total: 2 });
  });

  test("一行都没有展开出来时给出完整的列：父行的列加上以最后一段命名的列", () => {
    const result = run({ field: "tags" }, [{ id: 1, tags: [] }], orders.columns);
    deepEqual(result, {
      columns: [
        { name: "id", type: "number" },
        { name: "tags", type: "unknown" },
      ],
      rows: [],
    });
  });

  test("字段不是数组时报 FormulaError", () => {
    expectFormulaError(() => run({ field: "id" }, orders.rows, orders.columns), "unnest", /列 "id" 的取值不是数组，无法展开/);
  });

  test("字段路径不合法、第一段不是列时报 FormulaError", () => {
    expectFormulaError(() => run({ field: "a..b" }, orders.rows, orders.columns), "unnest", /字段路径 "a\.\.b" 不合法/);
    expectFormulaError(() => run({ field: "" }, orders.rows, orders.columns), "unnest", /字段路径（field）必须是非空字符串/);
    expectFormulaError(() => run({ field: "nope.list" }, orders.rows, orders.columns), "unnest", /列 "nope" 不存在，可用列："id"、"tags"/);
  });
});

describe("unpivot", () => {
  const sales = tableFromRows([
    { region: "东", q1: 10, q2: 20, note: "a" },
    { region: "西", q1: 5, q2: null, note: null },
  ]);
  const run_ = (spec: Omit<UnpivotOp, "op">) => runUnpivot(sales, { op: "unpivot", ...spec }, evalExpr, noBase);

  test("被列出的每一列变成一行，其余列原样保留；空值也产出一行", () => {
    deepEqual(run_({ columns: ["q1", "q2"], name: "quarter", value: "amount" }), {
      columns: [
        { name: "region", type: "string" },
        { name: "note", type: "string" },
        { name: "quarter", type: "string" },
        { name: "amount", type: "number" },
      ],
      rows: [
        { region: "东", note: "a", quarter: "q1", amount: 10 },
        { region: "东", note: "a", quarter: "q2", amount: 20 },
        { region: "西", note: null, quarter: "q1", amount: 5 },
        { region: "西", note: null, quarter: "q2", amount: null },
      ],
    });
  });

  test("取值列的类型取各被列出列的公共类型；全部列出时只剩 name 与 value", () => {
    const result = run_({ columns: ["q1", "note"], name: "k", value: "v" });
    deepEqual(result.columns, [
      { name: "region", type: "string" },
      { name: "q2", type: "number" },
      { name: "k", type: "string" },
      { name: "v", type: "unknown" },
    ]);
    deepEqual(column(result, "v"), [10, "a", 5, null]);
    const all = run_({ columns: ["region", "q1", "q2", "note"], name: "k", value: "v" });
    deepEqual(all.rows.length, 8);
    deepEqual(plain(all.rows[0]), { k: "region", v: "东" });
  });

  test("不修改输入", () => {
    const before = JSON.stringify(sales);
    run_({ columns: ["q1"], name: "k", value: "v" });
    assert.equal(JSON.stringify(sales), before);
  });

  test("错误的规格", () => {
    expectFormulaError(() => run_({ columns: [], name: "k", value: "v" }), "unpivot", /必须至少提供一个要转换的列/);
    expectFormulaError(() => run_({ columns: ["nope"], name: "k", value: "v" }), "unpivot", /列 "nope" 不存在，可用列："region"、"q1"、"q2"、"note"/);
    expectFormulaError(() => run_({ columns: ["q1", "q1"], name: "k", value: "v" }), "unpivot", /columns 中的列重复："q1"/);
    expectFormulaError(() => run_({ columns: ["q1"], name: "", value: "v" }), "unpivot", /列名（name）必须是非空字符串/);
    expectFormulaError(() => run_({ columns: ["q1"], name: "k", value: "note" }), "unpivot", /转换后的列重复："note"/);
    expectFormulaError(() => run_({ columns: "q1" as unknown as string[], name: "k", value: "v" }), "unpivot", /columns 必须是数组/);
  });
});
