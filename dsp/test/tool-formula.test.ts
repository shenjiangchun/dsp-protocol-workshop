import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows, type Table } from "../src/core/table.ts";
import type { FormulaOpPlan, PlanStep } from "../src/protocol/plan.ts";
import { Decimal } from "../src/expr/decimal.ts";
import { formulaTool } from "../src/tools/formula.ts";
import { plain } from "./formula-fixtures.ts";
import { assertLocated, expectDsp, makeCall, makeRuntime, makeStep, ordersTable, targetsTable } from "./tools-helpers.ts";

function formulaStep(ops: FormulaOpPlan[], extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("formula", { kind: "formula", ops }, extra);
}

/** 带月份的销售额：east 有两个月，west 一个月。 */
const monthly: Table = tableFromRows([
  { region: "east", month: "m1", amount: 10 },
  { region: "east", month: "m2", amount: 20 },
  { region: "west", month: "m1", amount: 5 },
]);

/** 一列的取值（Decimal 已换成输出时的 JS 值）。 */
function column(table: unknown, name: string): unknown[] {
  return plain((table as Table).rows.map((row) => row[name]));
}
/** 全部行（Decimal 已换成输出时的 JS 值）。 */
function rows(table: unknown): Record<string, unknown>[] {
  return plain((table as Table).rows);
}

describe("formula：多算子串联", () => {
  test("filter → derive → sort → limit → select：上一个算子的输出是下一个的输入", async () => {
    const scopes: Array<Record<string, unknown>> = [];
    const step = formulaStep(
      [
        // 这个条件会记下求值时的作用域：min 来自入参，amount 来自当前行。
        {
          op: "filter",
          where: (scope) => {
            scopes.push(scope);
            return Number(scope.amount) > Number(scope.min);
          },
        },
        { op: "derive", name: "double", expr: (scope) => Number(scope.amount) * 2 },
        { op: "sort", by: [{ field: "double", desc: true }] },
        { op: "limit", count: 2 },
        { op: "select", cols: [{ name: "region" }, { name: "double", as: "twice" }] },
      ],
      { from: ["orders"] },
    );
    const call = makeCall(step, { bindings: { orders: ordersTable }, inputs: { min: 70 } });

    const result = await formulaTool.run(call);

    assert.deepEqual(plain(result.products.out), {
      columns: [
        { name: "region", type: "string" },
        { name: "twice", type: "number" },
      ],
      rows: [
        { region: "east", twice: 240 },
        { region: "east", twice: 160 },
      ],
    });
    assert.equal(result.truncated, undefined);
    const first = scopes[0];
    assert.ok(first !== undefined);
    assert.equal(first.min, 70);
    assert.equal(first.region, "east");
  });

  test("表达式的作用域是 call.scope 与当前行的合并，行字段覆盖外层同名项", async () => {
    const step = formulaStep([{ op: "derive", name: "copy", expr: (scope) => scope.amount }], { from: ["orders"] });
    const result = await formulaTool.run(makeCall(step, { bindings: { orders: ordersTable }, scope: { amount: "outer" } }));
    assert.deepEqual(column(result.products.out, "copy"), [120, 80, 60]);
  });

  test("当前表是 from 里第一个引用的表格，跳过不是表格的产物", async () => {
    const step = formulaStep([{ op: "select", cols: [{ name: "id" }] }], { from: ["meta", "orders"] });
    const call = makeCall(step, { refs: { meta: { note: "不是表格" }, orders: ordersTable } });
    const result = await formulaTool.run(call);
    assert.deepEqual(column(result.products.out, "id"), [1, 2, 3]);
  });

  test("resolve 取不到时按名字在 bindings 里找", async () => {
    const step = formulaStep([{ op: "select", cols: [{ name: "id" }] }], { from: ["orders"] });
    const call = makeCall(step, { bindings: { orders: ordersTable }, resolve: () => undefined });
    const result = await formulaTool.run(call);
    assert.deepEqual(column(result.products.out, "id"), [1, 2, 3]);
  });

  test("没有算子时原样返回输入表格", async () => {
    const step = formulaStep([], { from: ["orders"] });
    const call = makeCall(step, { bindings: { orders: ordersTable } });
    const result = await formulaTool.run(call);
    assert.equal(result.products.out, ordersTable);
  });

  test("不修改输入的表格", async () => {
    const before = JSON.stringify(ordersTable);
    const step = formulaStep(
      [
        { op: "derive", name: "x", expr: () => 1 },
        { op: "select", cols: [{ name: "region", as: "area" }] },
        { op: "sort", by: [{ field: "area", desc: true }] },
      ],
      { from: ["orders"] },
    );
    await formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } }));
    assert.equal(JSON.stringify(ordersTable), before);
  });

  test("产物名是 out，值是 Table", async () => {
    const step = formulaStep([{ op: "limit", count: 1, offset: 1 }], { from: ["orders"] });
    const result = await formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } }));
    assert.deepEqual(Object.keys(result.products), ["out"]);
    assert.deepEqual(plain(result.products.out), { columns: ordersTable.columns, rows: [{ id: 2, region: "east", amount: 80 }] });
  });
});

describe("formula：join 与 union", () => {
  test("join 用 resolve 取左右两表，右表可以是具名产物；右表同名列改名为 步骤名.列名", async () => {
    const asked: string[] = [];
    const items = tableFromRows([
      { region: "east", target: 200, amount: 999 },
      { region: "west", target: 50, amount: 888 },
    ]);
    const refs: Record<string, unknown> = { orders: ordersTable, "base.items": items };
    const step = formulaStep([{ op: "join", left: "orders", right: "base.items", on: ["region"], type: "left" }], { from: ["orders"] });
    const call = makeCall(step, {
      resolve: (ref) => {
        asked.push(ref);
        const value = refs[ref];
        return value === undefined ? undefined : { value, truncated: false };
      },
    });

    const result = await formulaTool.run(call);

    assert.deepEqual(asked, ["orders", "orders", "base.items"]);
    assert.deepEqual(rows(result.products.out), [
      { id: 1, region: "east", amount: 120, target: 200, "base.amount": 999 },
      { id: 2, region: "east", amount: 80, target: 200, "base.amount": 999 },
      { id: 3, region: "west", amount: 60, target: 50, "base.amount": 888 },
    ]);
  });

  test("join 的左表取 resolve(left)，不是前面算子算到一半的当前表", async () => {
    const step = formulaStep(
      [
        { op: "filter", where: (scope) => Number(scope.amount) > 100 },
        { op: "join", left: "orders", right: "targets", on: ["region"], type: "left" },
      ],
      { from: ["orders", "targets"] },
    );
    const call = makeCall(step, { bindings: { orders: ordersTable, targets: targetsTable } });
    const result = await formulaTool.run(call);
    // 过滤后只剩一行；关联结果有三行，说明左表是原始的 orders。
    assert.equal((result.products.out as Table).rows.length, 3);
  });

  test("join 的类型：inner 丢掉没有匹配的行，left 保留", async () => {
    const north = tableFromRows([{ id: 4, region: "north", amount: 1 }]);
    const all = tableFromRows([...ordersTable.rows, ...north.rows], ordersTable.columns);
    const callFor = (type: "inner" | "left") =>
      makeCall(formulaStep([{ op: "join", left: "all", right: "targets", on: ["region"], type }], { from: ["all", "targets"] }), {
        bindings: { all, targets: targetsTable },
      });
    assert.equal(((await formulaTool.run(callFor("inner"))).products.out as Table).rows.length, 3);
    assert.equal(((await formulaTool.run(callFor("left"))).products.out as Table).rows.length, 4);
  });

  test("join 的右表不是表格时报 TOOL", async () => {
    const step = formulaStep([{ op: "join", left: "orders", right: "meta", on: ["region"], type: "left" }], { from: ["orders", "meta"] });
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { refs: { meta: { note: "x" }, orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /关联的右表 "meta" 不是表格产物/),
    );
    assertLocated(error, step);
  });

  test("join 引用的产物不存在时报 TOOL", async () => {
    const step = formulaStep([{ op: "join", left: "orders", right: "missing", on: ["region"], type: "left" }], { from: ["orders"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /"missing" 不是表格产物/),
    );
  });

  test("join 的关联类型不受支持时报 TOOL", async () => {
    const step = formulaStep([{ op: "join", left: "orders", right: "targets", on: ["region"], type: "cross" as never }], { from: ["orders", "targets"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable, targets: targetsTable } })), "TOOL", (e) =>
      assert.match(e.message, /关联类型 "cross"/),
    );
  });

  test("union 把当前表与 with 里的各表纵向拼接，缺的列填 null", async () => {
    const extra = tableFromRows([{ id: 9, region: "north", amount: 1 }]);
    const narrow = tableFromRows([{ id: 10 }]);
    const step = formulaStep([{ op: "union", with: ["extra", "narrow"] }, { op: "sort", by: [{ field: "id", desc: false }] }], { from: ["orders"] });
    const call = makeCall(step, { refs: { extra, narrow }, bindings: { orders: ordersTable } });
    const result = await formulaTool.run(call);
    assert.deepEqual(rows(result.products.out).slice(3), [
      { id: 9, region: "north", amount: 1 },
      { id: 10, region: null, amount: null },
    ]);
  });
});

describe("formula：截断", () => {
  const join = { op: "join", left: "orders", right: "targets", on: ["region"], type: "left" } as const satisfies FormulaOpPlan;
  const bindings = { orders: ordersTable, targets: targetsTable };

  test("join 的右表被截断时报 TRUNCATED，指明上游与算子", async () => {
    const step = formulaStep([join], { from: ["orders", "targets"] });
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { bindings, truncated: ["targets"] })), "TRUNCATED", (e) => {
      assert.match(e.message, /上游步骤 targets 的结果被截断，不能参与 join/);
      assert.match(e.hint ?? "", /不能进入关联与聚合/);
      assert.deepEqual(e.detail, { op: "join", sources: ["targets"] });
    });
    assertLocated(error, step);
  });

  test("join 的左表被截断时报 TRUNCATED", async () => {
    const step = formulaStep([join], { from: ["orders", "targets"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings, truncated: ["orders"] })), "TRUNCATED", (e) =>
      assert.deepEqual(e.detail, { op: "join", sources: ["orders"] }),
    );
  });

  test("截断的当前表进入 aggregate 时报 TRUNCATED", async () => {
    const step = formulaStep([{ op: "aggregate", by: ["region"], columns: [{ func: "sum", field: "amount", as: "total" }] }], { from: ["orders"] });
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { bindings, truncated: ["orders"] })), "TRUNCATED", (e) => {
      assert.match(e.message, /不能参与 aggregate/);
      assert.deepEqual(e.detail, { op: "aggregate", sources: ["orders"] });
    });
    assertLocated(error, step);
  });

  test("截断的当前表进入 pivot 时报 TRUNCATED", async () => {
    const step = formulaStep([{ op: "pivot", rows: ["region"], columns: "month", value: "amount", agg: "sum" }], { from: ["monthly"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { monthly }, truncated: ["monthly"] })), "TRUNCATED", (e) =>
      assert.deepEqual(e.detail, { op: "pivot", sources: ["monthly"] }),
    );
  });

  test("截断的表进入 select、filter、derive、limit、sort 时不报错，结果保留截断标记", async () => {
    const allowed: FormulaOpPlan[] = [
      { op: "select", cols: [{ name: "id" }] },
      { op: "filter", where: (scope) => Number(scope.id) > 0 },
      { op: "derive", name: "x", expr: () => 1 },
      { op: "limit", count: 1 },
      { op: "sort", by: [{ field: "id", desc: true }] },
      { op: "derive", name: "rn", func: "rowNumber", orderBy: [{ field: "id", desc: false }] },
    ];
    for (const op of allowed) {
      const result = await formulaTool.run(makeCall(formulaStep([op], { from: ["orders"] }), { bindings, truncated: ["orders"] }));
      assert.equal(result.truncated, true, `${op.op} 应允许并保留截断标记`);
    }
    const chained = await formulaTool.run(makeCall(formulaStep(allowed.slice(0, 2), { from: ["orders"] }), { bindings, truncated: ["orders"] }));
    assert.equal(chained.truncated, true);
  });

  test("没被截断时结果不带截断标记", async () => {
    const step = formulaStep([{ op: "select", cols: [{ name: "id" }] }, { op: "sort", by: [{ field: "id", desc: false }] }], { from: ["orders"] });
    const result = await formulaTool.run(makeCall(step, { bindings }));
    assert.equal(result.truncated, undefined);
  });

  test("union 里有被截断的表时允许执行，结果带截断标记", async () => {
    const extra = tableFromRows([{ id: 9 }]);
    const step = formulaStep([{ op: "union", with: ["extra"] }], { from: ["orders"] });
    const call = makeCall(step, { refs: { extra }, bindings, truncated: ["extra"] });
    const result = await formulaTool.run(call);
    assert.equal((result.products.out as Table).rows.length, 4);
    assert.equal(result.truncated, true);
  });

  test("union 拼进来的截断数据在后面的 aggregate 处被拦下", async () => {
    const extra = tableFromRows([{ id: 9 }]);
    const step = formulaStep([{ op: "union", with: ["extra"] }, { op: "aggregate", by: [], columns: [{ func: "count", as: "n" }] }], { from: ["orders"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { refs: { extra }, bindings, truncated: ["extra"] })), "TRUNCATED", (e) =>
      assert.deepEqual(e.detail, { op: "aggregate", sources: ["extra"] }),
    );
  });

  test("截断标记以运行时的 isTruncated 为准也生效", async () => {
    const step = formulaStep([{ op: "aggregate", by: [], columns: [{ func: "count", as: "n" }] }], { from: ["orders"] });
    const call = makeCall(step, { bindings, rt: makeRuntime({ truncated: ["orders"] }) });
    await expectDsp(() => formulaTool.run(call), "TRUNCATED");
  });
});

describe("formula：窗口函数与聚合", () => {
  const run = (ops: FormulaOpPlan[], table: Table = ordersTable) => formulaTool.run(makeCall(formulaStep(ops, { from: ["t"] }), { bindings: { t: table } }));

  test("rowNumber 按 partitionBy 分区、按 orderBy 升序编号", async () => {
    const result = await run([{ op: "derive", name: "rn", func: "rowNumber", partitionBy: ["region"], orderBy: [{ field: "amount", desc: false }] }]);
    assert.deepEqual(column(result.products.out, "rn"), [2, 1, 1]);
  });

  test("lag 取按 orderBy 升序的前一行；lead 取后一行", async () => {
    const lag = await run([{ op: "derive", name: "prev", func: "lag", expr: (scope) => scope.amount, orderBy: [{ field: "id", desc: false }] }]);
    const lead = await run([{ op: "derive", name: "next", func: "lead", expr: (scope) => scope.amount, offset: 1, orderBy: [{ field: "id", desc: false }] }]);
    assert.deepEqual(column(lag.products.out, "prev"), [null, 120, 80]);
    assert.deepEqual(column(lead.products.out, "next"), [80, 60, null]);
  });

  test("lag 在降序下的“前一行”是升序的后一行：降序时与 lead 对调", async () => {
    const result = await run([{ op: "derive", name: "prev", func: "lag", expr: (scope) => scope.amount, orderBy: [{ field: "id", desc: true }] }]);
    assert.deepEqual(column(result.products.out, "prev"), [80, 60, null]);
  });

  test("rank 与 denseRank 按降序取名次：最大值名次为 1，并列同名次", async () => {
    const tied = tableFromRows([{ region: "a", amount: 120 }, { region: "a", amount: 80 }, { region: "a", amount: 120 }, { region: "a", amount: 60 }]);
    const rank = await run([{ op: "derive", name: "r", func: "rank", orderBy: [{ field: "amount", desc: true }] }], tied);
    const dense = await run([{ op: "derive", name: "r", func: "denseRank", orderBy: [{ field: "amount", desc: true }] }], tied);
    assert.deepEqual(column(rank.products.out, "r"), [1, 3, 1, 4]);
    assert.deepEqual(column(dense.products.out, "r"), [1, 2, 1, 3]);
  });

  test("没写方向的 rank 仍按降序：最大值名次为 1", async () => {
    const tied = tableFromRows([{ region: "a", amount: 120 }, { region: "a", amount: 80 }, { region: "a", amount: 120 }, { region: "a", amount: 60 }]);
    const rank = await run([{ op: "derive", name: "r", func: "rank", orderBy: [{ field: "amount", desc: false }] }], tied);
    assert.deepEqual(column(rank.products.out, "r"), [1, 3, 1, 4]);
  });

  test("显式 asc 的 rank 与 denseRank：最小值名次为 1", async () => {
    const tied = tableFromRows([{ region: "a", amount: 120 }, { region: "a", amount: 80 }, { region: "a", amount: 120 }, { region: "a", amount: 60 }]);
    const asc = { field: "amount", desc: false, direction: "asc" } as const;
    const rank = await run([{ op: "derive", name: "r", func: "rank", orderBy: [asc] }], tied);
    const dense = await run([{ op: "derive", name: "r", func: "denseRank", orderBy: [asc] }], tied);
    assert.deepEqual(column(rank.products.out, "r"), [3, 2, 3, 1]);
    assert.deepEqual(column(dense.products.out, "r"), [3, 2, 3, 1]);
  });

  test("rowNumber 降序编号：按 orderBy 的方向排后再编号", async () => {
    const result = await run([{ op: "derive", name: "rn", func: "rowNumber", orderBy: [{ field: "amount", desc: true }] }], monthly);
    assert.deepEqual(column(result.products.out, "rn"), [2, 1, 3]);
  });

  test("窗口函数给多个排序键时报 TOOL", async () => {
    await expectDsp(
      () => run([{ op: "derive", name: "r", func: "rowNumber", orderBy: [{ field: "region", desc: false }, { field: "amount", desc: true }] }]),
      "TOOL",
      (e) => assert.match(e.message, /2 个排序键/),
    );
    await expectDsp(
      () =>
        run([
          {
            op: "aggregate",
            by: ["region"],
            columns: [{ func: "last", field: "amount", as: "last", orderBy: [{ field: "month", desc: false }, { field: "id", desc: false }] }],
          },
        ]),
      "TOOL",
    );
  });

  test("聚合的 first/last 按 orderBy 取值", async () => {
    const columns = (func: string) => [{ func, field: "amount", as: "picked", orderBy: [{ field: "month", desc: false }] }];
    const last = await run([{ op: "aggregate", by: ["region"], columns: columns("last") }], monthly);
    const first = await run([{ op: "aggregate", by: ["region"], columns: columns("first") }], monthly);
    assert.deepEqual(rows(last.products.out), [
      { region: "east", picked: 20 },
      { region: "west", picked: 5 },
    ]);
    assert.deepEqual(rows(first.products.out), [
      { region: "east", picked: 10 },
      { region: "west", picked: 5 },
    ]);
  });

  test("聚合函数不受支持时报 TOOL", async () => {
    await expectDsp(() => run([{ op: "aggregate", by: ["region"], columns: [{ func: "median", field: "amount", as: "m" }] }]), "TOOL", (e) =>
      assert.match(e.message, /聚合函数 "median" 不受支持/),
    );
  });

  test("pivot 按列取值透视", async () => {
    const result = await run([{ op: "pivot", rows: ["region"], columns: "month", value: "amount", agg: "sum" }], monthly);
    assert.deepEqual(rows(result.products.out), [
      { region: "east", m1: 10, m2: 20 },
      { region: "west", m1: 5, m2: null },
    ]);
  });

  test("pivot 没给聚合方式时按 sum；给了不受支持的报 TOOL", async () => {
    const byDefault = await run([{ op: "pivot", rows: ["region"], columns: "month", value: "amount", agg: undefined as never }], monthly);
    assert.equal((byDefault.products.out as Table).rows.length, 2);
    await expectDsp(() => run([{ op: "pivot", rows: ["region"], columns: "month", value: "amount", agg: "median" }], monthly), "TOOL", (e) =>
      assert.match(e.message, /聚合方式 "median"/),
    );
  });

  test("share：本行的值在分区和里的占比；分区和为 0 或全是空值得 null", async () => {
    const table = tableFromRows([
      { region: "a", amount: 25 },
      { region: "a", amount: 75 },
      { region: "b", amount: 5 },
      { region: "c", amount: null },
      { region: "d", amount: 0 },
    ]);
    const result = await run([{ op: "derive", name: "share", func: "share", expr: (scope) => scope.amount, partitionBy: ["region"] }], table);
    assert.deepEqual(column(result.products.out, "share"), [0.25, 0.75, 1, null, null]);
  });

  test("runningSum：分区内按 orderBy 的累计和，空值行沿用到此为止的累计和", async () => {
    const table = tableFromRows([
      { region: "a", day: 1, amount: 10 },
      { region: "a", day: 2, amount: null },
      { region: "a", day: 3, amount: 5 },
      { region: "b", day: 1, amount: 1 },
    ]);
    const result = await run(
      [{ op: "derive", name: "total", func: "runningSum", expr: (scope) => scope.amount, partitionBy: ["region"], orderBy: [{ field: "day", desc: false }] }],
      table,
    );
    assert.deepEqual(column(result.products.out, "total"), [10, 10, 15, 1]);
  });

  test("share、runningSum 没给 expr 时报 TOOL；runningSum 必须给排序键", async () => {
    await expectDsp(() => run([{ op: "derive", name: "s", func: "share" }]), "TOOL", (e) => assert.match(e.message, /窗口函数 share 必须提供 expr/));
    await expectDsp(() => run([{ op: "derive", name: "s", func: "runningSum", expr: (scope) => scope.amount }]), "TOOL", (e) =>
      assert.match(e.message, /窗口函数 runningSum 必须提供 orderBy/),
    );
  });

  test("窗口函数没给排序键：rank 由 formula 模块报“必须提供 orderBy”，rowNumber 不需要排序键", async () => {
    await expectDsp(() => run([{ op: "derive", name: "r", func: "rank" }]), "TOOL", (e) =>
      assert.match(e.message, /窗口函数 rank 必须提供 orderBy/),
    );
    const numbered = await run([{ op: "derive", name: "n", func: "rowNumber" }]);
    assert.deepEqual(column(numbered.products.out, "n"), [1, 2, 3]);
  });

  test("不认识的窗口函数名报 TOOL", async () => {
    await expectDsp(() => run([{ op: "derive", name: "s", func: "ntile" }]), "TOOL", (e) => assert.match(e.message, /不支持的窗口函数 "ntile"/));
  });

  test("派生列既没有表达式也没有 func 时报 TOOL", async () => {
    await expectDsp(() => run([{ op: "derive", name: "x" }]), "TOOL", (e) => assert.match(e.message, /"x" 的表达式 不是已编译的表达式/));
  });
});

describe("formula：输入与错误", () => {
  test("from 里没有表格且第一个算子不是 unnest 时报 TOOL", async () => {
    const step = formulaStep([{ op: "select", cols: [{ name: "id" }] }], { from: ["tickets"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { refs: { tickets: { data: [] } } })), "TOOL", (e) =>
      assert.match(e.message, /没有输入表格/),
    );
  });

});

describe("formula：展开与行列互转", () => {
  test("unnest 不给 field：把 from 里的 JSON 数组展开成行，对象自己成为一行", async () => {
    const step = formulaStep([{ op: "unnest" }], { from: ["tickets"] });
    const result = await formulaTool.run(makeCall(step, { refs: { tickets: [{ id: 1, title: "a" }, { id: 2, title: "b" }] } }));
    assert.deepEqual(plain(result.products.out), {
      columns: [
        { name: "id", type: "number" },
        { name: "title", type: "string" },
      ],
      rows: [
        { id: 1, title: "a" },
        { id: 2, title: "b" },
      ],
    });
    assert.equal(result.truncated, undefined);
  });

  test("unnest 不给 field：标量包成 value 列，空值跳过，数值是 Decimal", async () => {
    const step = formulaStep([{ op: "unnest" }], { from: ["tags"] });
    const result = await formulaTool.run(makeCall(step, { refs: { tags: ["x", 2, null, true] } }));
    const out = result.products.out as Table;
    assert.deepEqual(plain(out.rows), [{ value: "x" }, { value: 2 }, { value: true }]);
    assert.equal(out.columns[0]?.type, "unknown");
    assert.ok((out.rows[1]?.value as unknown) instanceof Decimal);
  });

  test("unnest 不给 field：from 里是单个对象或表格数组时也能展开", async () => {
    const one = await formulaTool.run(makeCall(formulaStep([{ op: "unnest" }], { from: ["page"] }), { refs: { page: { hasMore: false } } }));
    assert.deepEqual(plain(one.products.out), { columns: [{ name: "hasMore", type: "boolean" }], rows: [{ hasMore: false }] });
    const parts = await formulaTool.run(
      makeCall(formulaStep([{ op: "unnest" }], { from: ["pages"] }), { refs: { pages: [ordersTable, null, tableFromRows([{ id: 9, region: "n", amount: 1 }])] } }),
    );
    assert.deepEqual(rows(parts.products.out).map((row) => row.id), [1, 2, 3, 9]);
  });

  test("unnest 给 field：该字段里的数组逐元素成行，元素是对象就是这一行", async () => {
    const orders = tableFromRows([
      { id: 1, items: [{ sku: "a", qty: 2 }, { sku: "b", qty: 1 }] },
      { id: 2, items: [] },
      { id: 3, items: null },
    ]);
    const result = await formulaTool.run(makeCall(formulaStep([{ op: "unnest", field: "items" }], { from: ["orders"] }), { bindings: { orders } }));
    assert.deepEqual(plain(result.products.out), {
      columns: [
        { name: "sku", type: "string" },
        { name: "qty", type: "number" },
      ],
      rows: [
        { sku: "a", qty: 2 },
        { sku: "b", qty: 1 },
      ],
    });
  });

  test("unnest 给 field：元素是标量时并回父行，列名是字段的最后一段", async () => {
    const orders = tableFromRows([
      { id: 1, tags: ["a", "b"] },
      { id: 2, tags: [] },
    ]);
    const result = await formulaTool.run(makeCall(formulaStep([{ op: "unnest", field: "tags" }], { from: ["orders"] }), { bindings: { orders } }));
    assert.deepEqual(plain(result.products.out), {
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

  test("unnest 的字段不是数组时报 TOOL，信息带算子名", async () => {
    await expectDsp(() => formulaTool.run(makeCall(formulaStep([{ op: "unnest", field: "region" }], { from: ["orders"] }), { bindings: { orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /表运算失败：\[unnest\] 列 "region" 的取值不是数组/),
    );
  });

  test("unnest 给 field 但当前产物不是表格时报 TOOL", async () => {
    const step = formulaStep([{ op: "unnest", field: "data" }], { from: ["page"] });
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { refs: { page: { data: [] } } })), "TOOL", (e) =>
      assert.match(e.message, /field "data" 要作用在表格上/),
    );
    assertLocated(error, step);
  });

  test("unpivot：被列出的每一列变成一行，其余列原样保留", async () => {
    const step = formulaStep([{ op: "unpivot", columns: ["amount"], name: "k", value: "v" }], { from: ["orders"] });
    const result = await formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } }));
    assert.deepEqual(plain(result.products.out), {
      columns: [
        { name: "id", type: "number" },
        { name: "region", type: "string" },
        { name: "k", type: "string" },
        { name: "v", type: "number" },
      ],
      rows: [
        { id: 1, region: "east", k: "amount", v: 120 },
        { id: 2, region: "east", k: "amount", v: 80 },
        { id: 3, region: "west", k: "amount", v: 60 },
      ],
    });
  });

  test("截断的表进入 unnest、unpivot 时报 TRUNCATED", async () => {
    await expectDsp(
      () => formulaTool.run(makeCall(formulaStep([{ op: "unnest", field: "tags" }], { from: ["orders"] }), { bindings: { orders: ordersTable }, truncated: ["orders"] })),
      "TRUNCATED",
      (e) => assert.match(e.message, /不能参与 unnest/),
    );
    await expectDsp(
      () => formulaTool.run(makeCall(formulaStep([{ op: "unpivot", columns: ["amount"], name: "k", value: "v" }], { from: ["orders"] }), { bindings: { orders: ordersTable }, truncated: ["orders"] })),
      "TRUNCATED",
      (e) => assert.match(e.message, /不能参与 unpivot/),
    );
  });
});

describe("formula：输入与错误", () => {
  test("算子引用不存在的列：FormulaError 转成 TOOL，信息带算子名，位置是本步骤", async () => {
    const step = formulaStep([{ op: "select", cols: [{ name: "nope" }] }], { from: ["orders"] });
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "TOOL", (e) => {
      assert.match(e.message, /表运算失败：\[select\] 列 "nope" 不存在/);
    });
    assertLocated(error, step);
  });

  test("表达式抛出的 DspError 原样返回", async () => {
    const limit = new DspError({ code: "LIMIT", message: "表达式节点过多" });
    const step = formulaStep(
      [
        {
          op: "filter",
          where: () => {
            throw limit;
          },
        },
      ],
      { from: ["orders"] },
    );
    const error = await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "LIMIT");
    assert.equal(error, limit);
  });

  test("表达式抛出的其他错误转成 TOOL，指明哪个算子", async () => {
    const step = formulaStep(
      [
        {
          op: "derive",
          name: "x",
          expr: () => {
            throw new Error("boom");
          },
        },
      ],
      { from: ["orders"] },
    );
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /算子 derive 执行失败：boom/),
    );
  });

  test("filter 的条件不是已编译的函数时报 TOOL", async () => {
    const step = formulaStep([{ op: "filter", where: "amount > 1" as never }], { from: ["orders"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /filter 的条件 不是已编译的表达式/),
    );
  });

  test("未知算子报 TOOL", async () => {
    const step = formulaStep([{ op: "explode" } as unknown as FormulaOpPlan], { from: ["orders"] });
    await expectDsp(() => formulaTool.run(makeCall(step, { bindings: { orders: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /未知的 formula 算子 "explode"/),
    );
  });

  test("步骤正文不是 formula 时报 TOOL", async () => {
    const step = makeStep("formula", { kind: "sql", renderSql: () => "SELECT 1", dialect: "mysql", datasource: "dw", maxRows: 1, onTruncate: "error", tables: [], columns: {} });
    await expectDsp(() => formulaTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 formula，而是 sql/);
      assert.equal(e.stepId, "formulaStep");
    });
  });
});
