import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows, type Table } from "../src/core/table.ts";
import type { PlanStep, ProductPlan, Scope } from "../src/protocol/plan.ts";
import { productValue, shapeOf, validateProducts } from "../src/tools/expr.ts";
import { exprTool } from "../src/tools/expr.ts";
import { assertLocated, expectDsp, fileRef, makeCall, makeStep, out } from "./tools-helpers.ts";

function exprStep(expr: (scope: Scope) => unknown, outs: ProductPlan[] = [], extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("expr", { kind: "expr", expr }, { outs, ...extra });
}

const run = (step: PlanStep) => exprTool.run(makeCall(step));

describe("expr：正常路径", () => {
  test("对象表达式的值整个成为主产物 out", async () => {
    const value = { bizDate: "2026-01-01", regions: [{ region: "east" }], nested: { ok: true } };
    const result = await run(exprStep(() => value, [out("out", "json")]));
    assert.deepEqual(result, { products: { out: value } });
  });

  test("没有声明 out 时产物叫 out，不校验类型", async () => {
    const result = await run(exprStep(() => 42));
    assert.deepEqual(result, { products: { out: 42 } });
  });

  test("只声明一个 out、值是按产物名的对象时，取出那个键", async () => {
    const inner = { a: 1 };
    const result = await run(exprStep(() => ({ out: inner }), [out("out", "json")]));
    assert.deepEqual(result.products, { out: inner });
  });

  test("只声明一个 out、值是带别的键的对象时，整个值就是该产物", async () => {
    // 键里碰巧有 out、但还多出别的键：不是按产物名的对象，整个值是产物。
    const value = { out: 1, other: 2 };
    const result = await run(exprStep(() => value, [out("out", "json")]));
    assert.deepEqual(result.products, { out: value });
    const empty = await run(exprStep(() => ({}), [out("out", "json")]));
    assert.deepEqual(empty.products, { out: {} });
  });

  test("表格：对象数组转成 Table 并推断列类型", async () => {
    const result = await run(exprStep(() => [{ a: 1, b: "x" }, { a: 2, b: "y" }], [out("rows", "table")]));
    assert.deepEqual(result.products.rows, {
      columns: [
        { name: "a", type: "number" },
        { name: "b", type: "string" },
      ],
      rows: [{ a: 1, b: "x" }, { a: 2, b: "y" }],
    });
  });

  test("表格：已是 Table 的值原样保留，列类型不变", async () => {
    const table: Table = tableFromRows([{ id: "1" }], [{ name: "id", type: "number" }]);
    const result = await run(exprStep(() => table, [out("out", "table")]));
    assert.equal(result.products.out, table);
    assert.deepEqual((result.products.out as Table).columns, [{ name: "id", type: "number" }]);
  });

  test("表格：空数组得到没有列的空表格", async () => {
    const result = await run(exprStep(() => [], [out("out", "table")]));
    assert.deepEqual(result.products.out, { columns: [], rows: [] });
  });

  test("文本、文件、json 各自按声明通过", async () => {
    const ref = fileRef();
    const text = await run(exprStep(() => "一段文字", [out("out", "text")]));
    const file = await run(exprStep(() => ref, [out("out", "file")]));
    assert.deepEqual(text.products, { out: "一段文字" });
    assert.deepEqual(file.products, { out: ref });
    for (const value of [null, 0, "s", [1], { a: 1 }, undefined]) {
      const json = await run(exprStep(() => value, [out("out", "json")]));
      assert.equal(json.products.out, value);
    }
  });

  test("声明了多个产物：按返回对象的键拆开", async () => {
    const result = await run(
      exprStep(() => ({ items: [{ id: 1 }], note: "好", doc: fileRef() }), [out("items", "table"), out("note", "text"), out("doc", "file")]),
    );
    assert.deepEqual(Object.keys(result.products), ["items", "note", "doc"]);
    assert.deepEqual((result.products.items as Table).rows, [{ id: 1 }]);
    assert.equal(result.products.note, "好");
  });

  test("表达式在 call.scope 上求值：入参与依赖都在里面", async () => {
    const seen: Scope[] = [];
    const step = exprStep((scope) => (seen.push(scope), scope.months), [out("out", "json")], { from: ["base"] });
    const call = makeCall(step, { inputs: { months: 12 }, bindings: { base: { ok: true } } });

    const result = await exprTool.run(call);

    assert.deepEqual(result.products, { out: 12 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0], call.scope);
  });
});

describe("expr：类型校验", () => {
  test("表格：元素不都是对象时报 TOOL，写明期望与实际", async () => {
    await expectDsp(() => run(exprStep(() => [1, 2], [out("out", "table")])), "TOOL", (e) =>
      assert.match(e.message, /产物 "out" 声明的类型是表格，实际是数组（2 项），数组的元素不都是对象/),
    );
    await expectDsp(() => run(exprStep(() => [{ a: 1 }, [1]], [out("out", "table")])), "TOOL", (e) =>
      assert.match(e.message, /数组的元素不都是对象/),
    );
  });

  test("表格：字符串与对象都不是表格", async () => {
    await expectDsp(() => run(exprStep(() => "rows", [out("out", "table")])), "TOOL", (e) => assert.match(e.message, /实际是字符串/));
    await expectDsp(() => run(exprStep(() => ({ a: 1 }), [out("out", "table")])), "TOOL", (e) =>
      assert.match(e.message, /实际是对象（键：a）/),
    );
  });

  test("文本：数字、对象、数组、空值都报 TOOL，写明期望与实际", async () => {
    const cases: Array<[unknown, string]> = [
      [42, "数字"],
      [{ a: 1 }, "对象（键：a）"],
      [[1], "数组（1 项）"],
      [null, "null"],
      [undefined, "undefined"],
    ];
    for (const [value, shape] of cases) {
      await expectDsp(() => run(exprStep(() => value, [out("out", "text")])), "TOOL", (e) =>
        assert.equal(e.message, `产物 "out" 声明的类型是文本，实际是${shape}`),
      );
    }
  });

  test("文件：缺 handle、name 或 media 时报 TOOL", async () => {
    for (const value of [{ handle: "h", name: "n" }, { handle: "h", media: "m" }, { name: "n", media: "m" }, "h", null]) {
      await expectDsp(() => run(exprStep(() => value, [out("out", "file")])), "TOOL", (e) => assert.match(e.message, /声明的类型是文件/));
    }
    await expectDsp(() => run(exprStep(() => ({ handle: "h", name: "n" }), [out("out", "file")])), "TOOL", (e) =>
      assert.match(e.message, /缺少 handle、name 或 media/),
    );
  });

  test("类型不符的错误带步骤位置与修复提示", async () => {
    const step = exprStep(() => 42, [out("out", "text")]);
    const error = await expectDsp(() => run(step), "TOOL", (e) => assert.match(e.hint ?? "", /必须是字符串/));
    assertLocated(error, step);
  });

  test("错误信息只描述形状，不回显产物的取值", async () => {
    const secret = "TOP-SECRET-VALUE-0001";
    await expectDsp(() => run(exprStep(() => ({ token: secret }), [out("out", "text")])), "TOOL", (e) => {
      assert.ok(!e.message.includes(secret), "不应回显取值");
      assert.match(e.message, /键：token/);
    });
    await expectDsp(() => run(exprStep(() => secret, [out("out", "table")])), "TOOL", (e) => assert.ok(!e.message.includes(secret)));
  });
});

describe("expr：多个产物", () => {
  const two = [out("a", "json"), out("b", "json")];

  test("返回值缺键时报 TOOL，指出缺的是哪个", async () => {
    const step = exprStep(() => ({ a: 1 }), two);
    const error = await expectDsp(() => run(step), "TOOL", (e) => {
      assert.match(e.message, /缺少 "b"/);
      assert.match(e.hint ?? "", /a、b/);
    });
    assertLocated(error, step);
  });

  test("返回值多出未声明的键时报 TOOL", async () => {
    await expectDsp(() => run(exprStep(() => ({ a: 1, b: 2, c: 3 }), two)), "TOOL", (e) => assert.match(e.message, /多出 "c"/));
  });

  test("缺键与多键同时出现时都列出", async () => {
    await expectDsp(() => run(exprStep(() => ({ a: 1, c: 3 }), two)), "TOOL", (e) =>
      assert.match(e.message, /缺少 "b"，多出 "c"/),
    );
  });

  test("返回值不是对象时报 TOOL", async () => {
    for (const value of [[1, 2], "text", null, 3]) {
      await expectDsp(() => run(exprStep(() => value, two)), "TOOL", (e) => assert.match(e.message, /返回值必须是带这些键的对象/));
    }
  });

  test("某个产物的类型不符时报 TOOL，指明是哪个产物", async () => {
    await expectDsp(() => run(exprStep(() => ({ a: 1, b: 2 }), [out("a", "json"), out("b", "text")])), "TOOL", (e) =>
      assert.equal(e.message, `产物 "b" 声明的类型是文本，实际是数字`),
    );
  });

  test("只声明一个 out、按产物名包裹时，里面的值也要过类型校验", async () => {
    await expectDsp(() => run(exprStep(() => ({ out: 42 }), [out("out", "text")])), "TOOL", (e) =>
      assert.equal(e.message, `产物 "out" 声明的类型是文本，实际是数字`),
    );
  });
});

describe("expr：错误与契约", () => {
  test("表达式抛错转成 TOOL，带位置与提示", async () => {
    const step = exprStep(() => {
      throw new Error("undefined is not a value");
    }, [out("out", "json")]);
    const error = await expectDsp(() => run(step), "TOOL", (e) => assert.match(e.message, /表达式求值失败：undefined is not a value/));
    assertLocated(error, step);
  });

  test("表达式抛出的 DspError 原样返回", async () => {
    const limit = new DspError({ code: "LIMIT", message: "表达式节点过多" });
    const error = await expectDsp(
      () =>
        run(
          exprStep(() => {
            throw limit;
          }),
        ),
      "LIMIT",
    );
    assert.equal(error, limit);
  });

  test("步骤正文不是 expr 时报 TOOL", async () => {
    const step = makeStep("expr", { kind: "formula", ops: [] });
    await expectDsp(() => run(step), "TOOL", (e) => {
      assert.match(e.message, /不是 expr，而是 formula/);
      assert.equal(e.stepId, "exprStep");
    });
  });

  test("产物校验函数与形状描述对外导出，供其他工具复用", () => {
    assert.equal(typeof validateProducts, "function");
    assert.equal(typeof productValue, "function");
    assert.equal(shapeOf({ a: 1 }), "对象（键：a）");
    assert.equal(shapeOf(new Date(0)), "日期（Date）");
    assert.equal(shapeOf({}), "对象（键：无）");
  });
});
