import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { runJoin } from "../src/formula/join.ts";
import type { JoinKind, JoinOp } from "../src/formula/types.ts";
import { column, deepEqual, evalExpr, expectFormulaError, noBase, snapshot } from "./formula-fixtures.ts";

// 左表：订单。customerId 含 null（3 号）与右表没有的值（99）。
const orders = tableFromRows([
  { orderId: 1, customerId: 10, amount: 100 },
  { orderId: 2, customerId: 20, amount: 250 },
  { orderId: 3, customerId: null, amount: 80 },
  { orderId: 4, customerId: 99, amount: 60 },
]);

// 右表：客户。customerId 是关联列，amount 与左表同名，name 是右表独有的列。
const customers = tableFromRows([
  { customerId: 10, name: "甲", amount: 999 },
  { customerId: 20, name: "乙", amount: 100 },
  { customerId: 30, name: "丙", amount: 300 },
]);

const expectedColumns = [
  { name: "orderId", type: "number" },
  { name: "customerId", type: "number" },
  { name: "amount", type: "number" },
  { name: "name", type: "string" },
  { name: "c.amount", type: "number" },
];

const matchedRows = [
  { orderId: 1, customerId: 10, amount: 100, name: "甲", "c.amount": 999 },
  { orderId: 2, customerId: 20, amount: 250, name: "乙", "c.amount": 100 },
];

const unmatchedLeftRows = [
  { orderId: 3, customerId: null, amount: 80, name: null, "c.amount": null },
  { orderId: 4, customerId: 99, amount: 60, name: null, "c.amount": null },
];

const join = (kind: JoinKind, left: Table = orders, right: Table = customers, on = ["customerId"]): Table =>
  runJoin(left, { op: "join", with: right, as: "c", on, kind }, evalExpr, noBase);

describe("join: 列名重叠与输出列", () => {
  test("右表与左表同名的列改名为 `${as}.${列名}`，关联列保留左表的名字", () => {
    const result = join("inner");
    deepEqual(result.columns, expectedColumns);
    deepEqual(result.rows, matchedRows);
  });

  test("输出列顺序：左表全部列在前，右表新增列按右表列顺序在后", () => {
    deepEqual(
      join("inner").columns.map((item) => item.name),
      ["orderId", "customerId", "amount", "name", "c.amount"],
    );
  });

  test("右表列顺序中关联列被跳过，其余保持相对顺序", () => {
    const right = tableFromRows([
      { z: 1, customerId: 10, name: "甲", a: 2 },
      { z: 3, customerId: 20, name: "乙", a: 4 },
    ]);
    const result = join("inner", orders, right);
    deepEqual(result.columns.map((item) => item.name), ["orderId", "customerId", "amount", "z", "name", "a"]);
  });
});

describe("join: inner", () => {
  test("只保留两表都能匹配的行", () => {
    const result = join("inner");
    deepEqual(result.rows, matchedRows);
    deepEqual(column(result, "orderId"), [1, 2]);
  });

  test("左表为空时返回带全部输出列的空表格", () => {
    const result = join("inner", tableFromRows([], orders.columns));
    deepEqual(result, { columns: expectedColumns, rows: [] });
  });

  test("右表为空时返回空表格", () => {
    const result = join("inner", orders, tableFromRows([], customers.columns));
    deepEqual(result, { columns: expectedColumns, rows: [] });
  });
});

describe("join: left", () => {
  test("右表没有匹配的行也保留，右表的列填 null", () => {
    const result = join("left");
    deepEqual(result.rows, [...matchedRows, ...unmatchedLeftRows]);
    deepEqual(result.columns, expectedColumns);
  });

  test("右表为空时全部保留，右表列全为 null", () => {
    const result = join("left", orders, tableFromRows([], customers.columns));
    deepEqual(result.rows, [
      { orderId: 1, customerId: 10, amount: 100, name: null, "c.amount": null },
      { orderId: 2, customerId: 20, amount: 250, name: null, "c.amount": null },
      { orderId: 3, customerId: null, amount: 80, name: null, "c.amount": null },
      { orderId: 4, customerId: 99, amount: 60, name: null, "c.amount": null },
    ]);
  });

  test("左表为空时返回空表格", () => {
    deepEqual(join("left", tableFromRows([], orders.columns)).rows, []);
  });
});

describe("join: outer（full outer）", () => {
  test("两表没有匹配的行都保留，缺失一侧的列填 null", () => {
    const result = join("outer");
    deepEqual(result.rows, [
      ...matchedRows,
      ...unmatchedLeftRows,
      { orderId: null, customerId: null, amount: null, name: "丙", "c.amount": 300 },
    ]);
    deepEqual(result.columns, expectedColumns);
  });

  test("左表为空时保留右表全部行，左表列填 null", () => {
    const result = join("outer", tableFromRows([], orders.columns));
    deepEqual(result.rows, [
      { orderId: null, customerId: null, amount: null, name: "甲", "c.amount": 999 },
      { orderId: null, customerId: null, amount: null, name: "乙", "c.amount": 100 },
      { orderId: null, customerId: null, amount: null, name: "丙", "c.amount": 300 },
    ]);
  });

  test("右表为空时保留左表全部行，右表列填 null", () => {
    const result = join("outer", orders, tableFromRows([], customers.columns));
    assert.equal(result.rows.length, 4);
    deepEqual(column(result, "name"), [null, null, null, null]);
  });

  test("两侧都为空时返回空表格", () => {
    deepEqual(join("outer", tableFromRows([], orders.columns), tableFromRows([], customers.columns)), {
      columns: expectedColumns,
      rows: [],
    });
  });
});

describe("join: 关联键", () => {
  test("null 不与任何值匹配（包括 null）", () => {
    // 右表只有 10 号与一个 null 键：3 号订单（null 键）不会与右表的 null 行匹配。
    const right = tableFromRows([
      { customerId: 10, name: "甲" },
      { customerId: null, name: "无" },
    ]);
    const inner = join("inner", orders, right);
    deepEqual(column(inner, "orderId"), [1]);
    const outer = join("outer", orders, right);
    // 2 号订单（20）在右表没有对应客户，同样是未匹配行。
    deepEqual(column(outer, "orderId"), [1, 2, 3, 4, null]);
    deepEqual(column(outer, "name"), ["甲", null, null, null, "无"]);
  });

  test("按严格相等比较：数字 1 与字符串 '1' 不匹配", () => {
    const left = tableFromRows([{ k: 1, v: "n" }]);
    const right = tableFromRows([{ k: "1", w: "s" }]);
    deepEqual(join("inner", left, right, ["k"]).rows, []);
    deepEqual(join("outer", left, right, ["k"]).rows, [
      { k: 1, v: "n", w: null },
      { k: null, v: null, w: "s" },
    ]);
  });

  test("Date 键按时间值匹配", () => {
    const left = tableFromRows([{ d: new Date(0), v: 1 }]);
    const right = tableFromRows([{ d: new Date(0), w: 2 }]);
    deepEqual(join("inner", left, right, ["d"]).rows, [{ d: new Date(0), v: 1, w: 2 }]);
  });

  test("多个关联列必须全部相等", () => {
    const left = tableFromRows([
      { a: 1, b: "x", v: "L1" },
      { a: 1, b: "y", v: "L2" },
    ]);
    const right = tableFromRows([
      { a: 1, b: "x", w: "R1" },
      { a: 1, b: "z", w: "R2" },
    ]);
    deepEqual(join("inner", left, right, ["a", "b"]).rows, [{ a: 1, b: "x", v: "L1", w: "R1" }]);
  });

  test("一行匹配多行时全部输出，顺序为左表行序、再右表行序", () => {
    const left = tableFromRows([{ k: 1, v: "a" }]);
    const right = tableFromRows([
      { k: 1, w: 1 },
      { k: 1, w: 2 },
    ]);
    deepEqual(join("inner", left, right, ["k"]).rows, [
      { k: 1, v: "a", w: 1 },
      { k: 1, v: "a", w: 2 },
    ]);
  });

  test("多对多关联时同一右表行可以匹配多次", () => {
    const left = tableFromRows([
      { k: 1, v: "a" },
      { k: 1, v: "b" },
    ]);
    const right = tableFromRows([
      { k: 1, w: 1 },
      { k: 1, w: 2 },
    ]);
    deepEqual(join("inner", left, right, ["k"]).rows, [
      { k: 1, v: "a", w: 1 },
      { k: 1, v: "a", w: 2 },
      { k: 1, v: "b", w: 1 },
      { k: 1, v: "b", w: 2 },
    ]);
    // outer 下这些右表行都已匹配，不会再追加只有右表的行。
    assert.equal(join("outer", left, right, ["k"]).rows.length, 4);
  });
});

describe("join: 别名与列名冲突", () => {
  test("别名决定右表同名列的新名字", () => {
    const result = runJoin(orders, { op: "join", with: customers, as: "cust", on: ["customerId"], kind: "left" }, evalExpr, noBase);
    deepEqual(result.columns.map((item) => item.name), ["orderId", "customerId", "amount", "name", "cust.amount"]);
  });

  test("右表列改名后与左表已有的列重名时抛错", () => {
    const left = tableFromRows([{ k: 1, x: "L", "c.x": "L2" }]);
    const right = tableFromRows([{ k: 1, x: "R" }]);
    expectFormulaError(() => join("inner", left, right, ["k"]), "join", /关联后的列重复："c\.x"/);
  });

  test("没有别名 as 或别名为空时抛错", () => {
    expectFormulaError(
      () => runJoin(orders, { op: "join", with: customers, as: "", on: ["customerId"], kind: "inner" }, evalExpr, noBase),
      "join",
      /右表别名（as）必须是非空字符串/,
    );
  });
});

describe("join: 错误的规格", () => {
  test("引用左表不存在的列时抛 FormulaError 并列出左表可用列", () => {
    expectFormulaError(() => join("inner", orders, customers, ["customerId", "nope"]), "join", /左表的列 "nope" 不存在，可用列："orderId"、"customerId"、"amount"/);
  });

  test("引用右表不存在的列时抛 FormulaError 并列出右表可用列", () => {
    // 左表有 amount 与 orderId，右表没有 orderId：错误指向右表，并列出右表的列。
    expectFormulaError(() => join("inner", orders, customers, ["amount", "orderId"]), "join", /右表的列 "orderId" 不存在，可用列："customerId"、"name"、"amount"/);
  });

  test("on 为空数组时抛错", () => {
    expectFormulaError(() => join("inner", orders, customers, []), "join", /必须至少提供一个关联列 on/);
  });

  test("on 不是数组时抛错", () => {
    expectFormulaError(
      () => runJoin(orders, { op: "join", with: customers, as: "c", on: "customerId" as unknown as string[], kind: "inner" }, evalExpr, noBase),
      "join",
      /on 必须是数组/,
    );
  });

  test("不支持的关联类型抛错", () => {
    const bad = { op: "join", with: customers, as: "c", on: ["customerId"], kind: "right" } as unknown as JoinOp;
    expectFormulaError(() => runJoin(orders, bad, evalExpr, noBase), "join", /不支持的关联类型 right，可用：inner、left、outer/);
  });

  test("with 不是表格时抛错", () => {
    const bad = { op: "join", with: { columns: [] }, as: "c", on: ["customerId"], kind: "inner" } as unknown as JoinOp;
    expectFormulaError(() => runJoin(orders, bad, evalExpr, noBase), "join", /with 必须是表格/);
  });

  test("参与关联的表格有重复列时抛错", () => {
    const broken: Table = {
      columns: [
        { name: "k", type: "number" },
        { name: "k", type: "number" },
      ],
      rows: [],
    };
    expectFormulaError(() => join("inner", broken, customers, ["k"]), "join", /列名重复："k"/);
    expectFormulaError(() => join("inner", orders, broken, ["customerId"]), "join", /列名重复："k"/);
  });
});

describe("join: 不可变性", () => {
  test("不修改两张输入表格", () => {
    const ordersBefore = snapshot(orders);
    const customersBefore = snapshot(customers);
    join("outer");
    assert.equal(snapshot(orders), ordersBefore);
    assert.equal(snapshot(customers), customersBefore);
    assert.equal(orders.rows.length, 4);
    assert.equal(customers.rows.length, 3);
  });

  test("输出的列定义是新的对象", () => {
    const result = join("inner");
    assert.notEqual(result.columns, orders.columns);
    assert.notEqual(result.columns[0], orders.columns[0]);
  });
});

describe("join: 关联基数（决策 D176）", () => {
  const dupCustomers = tableFromRows([
    { customerId: 10, name: "甲", amount: 999 },
    { customerId: 10, name: "甲2", amount: 888 },
    { customerId: 20, name: "乙", amount: 100 },
  ]);

  test("声明 many-to-one：右表键重复报错并列出键值", () => {
    const err = expectFormulaError(() =>
      runJoin(orders, { op: "join", with: dupCustomers, as: "c", on: ["customerId"], kind: "inner", cardinality: "many-to-one" }, evalExpr, noBase),
      "join",
      /右表键不唯一/,
    );
    assert.match(err.message, /customerId=10（2 行）/);
  });

  test("声明 one-to-one：右表键重复同样报错", () => {
    assert.throws(() =>
      runJoin(orders, { op: "join", with: dupCustomers, as: "c", on: ["customerId"], kind: "inner", cardinality: "one-to-one" }, evalExpr, noBase),
    );
  });

  test("不声明或声明 one-to-many：重复键按多条匹配展开（老行为）", () => {
    const result = runJoin(orders, { op: "join", with: dupCustomers, as: "c", on: ["customerId"], kind: "inner" }, evalExpr, noBase);
    assert.equal(result.rows.length, 3, "customerId=10 的两条右行都匹配");
    const declared = runJoin(orders, { op: "join", with: dupCustomers, as: "c", on: ["customerId"], kind: "inner", cardinality: "one-to-many" }, evalExpr, noBase);
    assert.equal(declared.rows.length, 3);
  });

  test("声明 many-to-one：右表键确实唯一时正常关联", () => {
    const result = runJoin(orders, { op: "join", with: customers, as: "c", on: ["customerId"], kind: "left", cardinality: "many-to-one" }, evalExpr, noBase);
    deepEqual(result.rows, [...matchedRows, ...unmatchedLeftRows]);
  });
});

describe("join: 协议的 cardinality 声明进计划（决策 D176）", () => {
  test("load + compile 把 cardinality 带进计划", async () => {
    const { loadProtocol } = await import("../src/protocol/load.ts");
    const { compileProtocol } = await import("../src/protocol/compile.ts");
    const { sampleEnv } = await import("./protocol-fixtures.ts");
    const xml = `<protocol xmlns="urn:dsp:protocol:2" id="demo.join.card">
  <meta name="基数演示"/>
  <inputs/>
  <flow>
    <step id="a" tool="expr"><expr><![CDATA[ [ { k: "x", v: 1 } ] ]]></expr></step>
    <step id="b" tool="expr"><expr><![CDATA[ [ { k: "x", v: 2 } ] ]]></expr></step>
    <step id="c" tool="formula" from="a,b">
      <join left="a" right="b" on="k" type="left" cardinality="many-to-one"/>
    </step>
  </flow>
  <outputs><output name="items" from="c"/></outputs>
</protocol>`;
    const loaded = loadProtocol(xml);
    assert.deepEqual(loaded.errors, []);
    assert.ok(loaded.doc !== undefined);
    const joinOp = loaded.doc.flow[2];
    assert.ok(joinOp !== undefined && joinOp.kind === "step");
    const body = joinOp.body;
    assert.ok(body.kind === "formula");
    const op = body.ops[0];
    assert.ok(op !== undefined && op.op === "join");
    assert.equal(op.cardinality, "many-to-one");
    const compiled = await compileProtocol(loaded.doc, sampleEnv());
    const plan = compiled;
    const planJoin = Object.values(plan.stepIndex).find((s) => s.id === "c")?.body;
    assert.ok(planJoin !== undefined && planJoin.kind === "formula");
    const planOp = planJoin.ops.find((o) => o.op === "join");
    assert.ok(planOp !== undefined && planOp.op === "join");
    assert.equal(planOp.cardinality, "many-to-one");
  });
});

test("join: on 支持「左列=右列」关联不同名列（决策 D186）", () => {
  const left = tableFromRows([{ project_id: "p1", amount: 10 }, { project_id: "p2", amount: 20 }]);
  const right = tableFromRows([{ project_code: "p1", dept_name: "研发" }, { project_code: "p2", dept_name: "市场" }]);
  const result = runJoin(left, { op: "join", with: right, as: "apply", on: ["project_id=project_code"], kind: "left" }, evalExpr, noBase);
  deepEqual(result.columns.map((c) => c.name), ["project_id", "amount", "dept_name"]);
  deepEqual(result.rows, [
    { project_id: "p1", amount: 10, dept_name: "研发" },
    { project_id: "p2", amount: 20, dept_name: "市场" },
  ]);
});
