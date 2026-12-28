import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { isDecimal } from "../src/expr/decimal.ts";
import { FormulaError } from "../src/formula/errors.ts";
import * as formula from "../src/formula/index.ts";
import type { FormulaOp } from "../src/formula/types.ts";
import { formulaOps, runFormula } from "../src/formula/types.ts";
import { column, deepEqual, departments, evalExpr, expectFormulaError, noBase, peopleTable, snapshot } from "./formula-fixtures.ts";

describe("runFormula", () => {
  test("多算子串联：derive → filter → join → aggregate → sort → limit", () => {
    const ops: FormulaOp[] = [
      { op: "derive", name: "raised", value: "salary + 1000" },
      { op: "filter", where: "raised > 8000" },
      { op: "join", with: departments, as: "d", on: ["dept"], kind: "left" },
      { op: "aggregate", groupBy: ["dept"], columns: [{ func: "sum", field: "raised", as: "total" }, { func: "count", as: "n" }] },
      { op: "sort", by: [{ field: "total", desc: true }] },
      { op: "limit", count: 1 },
    ];
    const result = runFormula(peopleTable, ops, evalExpr, noBase);
    deepEqual(result, {
      columns: [
        { name: "dept", type: "string" },
        { name: "total", type: "number" },
        { name: "n", type: "number" },
      ],
      rows: [{ dept: "研发", total: 23000, n: 2 }],
    });
  });

  test("多算子串联：pivot → sort → select → limit", () => {
    const sales = tableFromRows([
      { region: "东", quarter: "Q1", amount: 10 },
      { region: "东", quarter: "Q2", amount: 20 },
      { region: "西", quarter: "Q1", amount: 5 },
      { region: "西", quarter: "Q1", amount: 7 },
    ]);
    const ops: FormulaOp[] = [
      { op: "pivot", rows: ["region"], columns: "quarter", value: "amount" },
      { op: "sort", by: [{ field: "region" }] },
      { op: "select", columns: [{ name: "region" }, { name: "Q1", as: "一季度" }] },
      { op: "limit", count: 1, offset: 1 },
    ];
    deepEqual(runFormula(sales, ops, evalExpr, noBase), {
      columns: [
        { name: "region", type: "string" },
        { name: "一季度", type: "number" },
      ],
      rows: [{ region: "西", 一季度: 12 }],
    });
  });

  test("select → union：两次查询的结果拼在一起", () => {
    const ops: FormulaOp[] = [
      { op: "select", columns: [{ name: "id" }, { name: "name" }] },
      { op: "limit", count: 1 },
      { op: "union", with: [tableFromRows([{ id: 99, name: "新来" }])] },
      { op: "sort", by: [{ field: "id" }] },
    ];
    deepEqual(runFormula(peopleTable, ops, evalExpr, noBase).rows, [
      { id: 1, name: "张三" },
      { id: 99, name: "新来" },
    ]);
  });

  test("空表格可以走完全部算子", () => {
    const empty = tableFromRows([], peopleTable.columns);
    const ops: FormulaOp[] = [
      { op: "derive", name: "raised", value: "salary + 1000" },
      { op: "filter", where: "raised > 0" },
      { op: "derive", name: "prev", func: "lag", expr: "salary", orderBy: "id" },
      { op: "join", with: departments, as: "d", on: ["dept"], kind: "left" },
      { op: "sort", by: [{ field: "id" }] },
      { op: "limit", count: 10 },
    ];
    const result = runFormula(empty, ops, evalExpr, noBase);
    deepEqual(result.rows, []);
    deepEqual(
      result.columns.map((item) => item.name),
      ["id", "name", "dept", "salary", "raised", "prev", "code", "budget"],
    );
  });

  test("空表格做 outer 关联时保留右表的全部行", () => {
    const empty = tableFromRows([], peopleTable.columns);
    const result = runFormula(empty, [{ op: "join", with: departments, as: "d", on: ["dept"], kind: "outer" }], evalExpr, noBase);
    deepEqual(result.rows, [
      { id: null, name: null, dept: null, salary: null, code: "RD", budget: 50000 },
      { id: null, name: null, dept: null, salary: null, code: "MKT", budget: 30000 },
    ]);
  });

  test("空表格聚合且无分组时得到一行计数为 0 的结果", () => {
    const result = runFormula(
      tableFromRows([], peopleTable.columns),
      [{ op: "filter", where: "id > 0" }, { op: "aggregate", groupBy: [], columns: [{ func: "count", as: "n" }, { func: "sum", field: "salary", as: "s" }] }],
      evalExpr,
      noBase,
    );
    deepEqual(result.rows, [{ n: 0, s: null }]);
  });

  test("没有算子时返回输入的规范副本：内容相同，数值是 Decimal，但不是输入本身", () => {
    const result = runFormula(peopleTable, [], evalExpr, noBase);
    deepEqual(result, peopleTable);
    assert.notEqual(result, peopleTable);
    assert.ok(isDecimal(result.rows[0]?.id));
  });

  test("作用域是 base 与行字段的合并：行字段覆盖 base，base 不被修改", () => {
    const base = { dept: "X", rate: 2 };
    const ops: FormulaOp[] = [
      { op: "derive", name: "d", value: "dept" },
      { op: "derive", name: "r", value: "rate" },
      { op: "filter", where: "r === 2" },
    ];
    const result = runFormula(peopleTable, ops, evalExpr, base);
    deepEqual(column(result, "d"), ["研发", "研发", "市场", "市场", "人事"]);
    deepEqual(column(result, "r"), [2, 2, 2, 2, 2]);
    deepEqual(base, { dept: "X", rate: 2 });
  });

  test("上一个算子的输出作为下一个的输入：后面的算子按前面的结果校验列名", () => {
    const ops: FormulaOp[] = [
      { op: "select", columns: [{ name: "id", as: "编号" }] },
      { op: "sort", by: [{ field: "id" }] },
    ];
    expectFormulaError(() => runFormula(peopleTable, ops, evalExpr, noBase), "sort", /列 "id" 不存在，可用列："编号"/);
  });

  test("中途出错时错误带有该算子的 op，且输入未被修改", () => {
    const before = snapshot(peopleTable);
    const ops: FormulaOp[] = [
      { op: "derive", name: "x", value: "id + 1" },
      { op: "select", columns: [{ name: "nope" }] },
      { op: "limit", count: 1 },
    ];
    expectFormulaError(() => runFormula(peopleTable, ops, evalExpr, noBase), "select", /列 "nope" 不存在/);
    assert.equal(snapshot(peopleTable), before);
  });

  test("未知算子抛 FormulaError，op 为该算子名", () => {
    const bad = [{ op: "explode" }] as unknown as FormulaOp[];
    const error = expectFormulaError(() => runFormula(peopleTable, bad, evalExpr, noBase), "explode", /未知算子 "explode"/);
    assert.match(error.message, /select、filter、derive、join、aggregate、sort、pivot、unpivot、limit、union、unnest/);
  });

  test("ops 不是数组时抛 FormulaError", () => {
    expectFormulaError(() => runFormula(peopleTable, null as unknown as FormulaOp[], evalExpr, noBase), "runFormula", /ops 必须是算子规格数组/);
  });

  test("规格不是对象或缺少 op 时抛 FormulaError", () => {
    expectFormulaError(() => runFormula(peopleTable, [null as unknown as FormulaOp], evalExpr, noBase), "runFormula", /必须是带 op 字段的对象/);
    expectFormulaError(() => runFormula(peopleTable, [{ columns: [] } as unknown as FormulaOp], evalExpr, noBase), "runFormula", /必须是带 op 字段的对象/);
  });
});

describe("formulaOps 注册表", () => {
  test("包含全部算子", () => {
    deepEqual(Object.keys(formulaOps).sort(), ["aggregate", "derive", "filter", "join", "limit", "pivot", "select", "sort", "union", "unnest", "unpivot"]);
  });

  test("可以直接调用单个算子", () => {
    const result: Table = formulaOps.limit(peopleTable, { op: "limit", count: 2 }, evalExpr, noBase);
    deepEqual(column(result, "id"), [1, 2]);
  });
});

describe("统一出口 index.ts", () => {
  test("导出统一入口、注册表与错误类型", () => {
    assert.equal(formula.runFormula, runFormula);
    assert.equal(formula.formulaOps, formulaOps);
    assert.equal(formula.FormulaError, FormulaError);
  });

  test("导出全部算子函数", () => {
    for (const name of ["runSelect", "runFilter", "runDerive", "runJoin", "runAggregate", "runSort", "runPivot", "runLimit", "runUnion", "runUnnest", "runUnpivot"]) {
      assert.equal(typeof Reflect.get(formula, name), "function", `应导出 ${name}`);
    }
  });

  test("算子函数与注册表中的是同一批实现", () => {
    assert.equal(formula.runSelect, formulaOps.select);
    assert.equal(formula.runJoin, formulaOps.join);
    assert.equal(formula.runPivot, formulaOps.pivot);
  });
});

describe("FormulaError", () => {
  test("是 Error 的子类，带 op 字段，name 为 FormulaError", () => {
    const error = new FormulaError("select", '列 "x" 不存在');
    assert.ok(error instanceof Error);
    assert.ok(error instanceof FormulaError);
    assert.equal(error.name, "FormulaError");
    assert.equal(error.op, "select");
    assert.equal(error.message, '[select] 列 "x" 不存在');
    assert.equal(String(error), 'FormulaError: [select] 列 "x" 不存在');
    assert.equal(error.stack?.includes("FormulaError"), true);
  });

  test("支持 cause", () => {
    const cause = new Error("根因");
    const error = new FormulaError("join", "关联失败", { cause });
    assert.equal(error.cause, cause);
  });

  test("可以用 op 区分不同算子的错误", () => {
    const opOf = (fn: () => unknown): string | undefined => {
      try {
        fn();
        return undefined;
      } catch (error) {
        return error instanceof FormulaError ? error.op : `非 FormulaError：${String(error)}`;
      }
    };
    assert.equal(opOf(() => runFormula(peopleTable, [{ op: "select", columns: [{ name: "a" }] }], evalExpr, noBase)), "select");
    assert.equal(opOf(() => runFormula(peopleTable, [{ op: "sort", by: [{ field: "a" }] }], evalExpr, noBase)), "sort");
    assert.equal(opOf(() => runFormula(peopleTable, [{ op: "pivot", rows: ["a"], columns: "b", value: "c" }], evalExpr, noBase)), "pivot");
  });
});
