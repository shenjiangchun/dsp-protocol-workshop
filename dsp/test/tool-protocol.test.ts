import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { PlanStep, ProductPlan, Scope } from "../src/protocol/plan.ts";
import { protocolTool } from "../src/tools/protocol.ts";
import { assertLocated, expectDsp, makeCall, makeRuntime, makeStep, ordersTable } from "./tools-helpers.ts";

type Call = { id: string; version?: number; alias?: string };
/** 产物声明。source 指被调协议的输出名；计划类型里可能还没有这个字段，所以这里用交叉类型写上。 */
type Declared = ProductPlan & { source?: string };

function protocolStep(renderArgs: (scope: Scope) => unknown, call: Call = { id: "sales.summary", alias: "stable" }, outs: Declared[] = []): PlanStep {
  return makeStep("protocol", { kind: "protocol", call, renderArgs }, { outs });
}

const OUTPUT = { items: [{ region: "east", amount: 120 }], meta: { rows: 1 }, table: ordersTable };

describe("protocol：正常路径", () => {
  test("按作用域渲染参数，用 id 与 alias 调用 rt.callProtocol", async () => {
    const rt = makeRuntime({ protocolOutput: OUTPUT });
    const step = protocolStep((scope) => ({ months: Number(scope.months), region: scope.region }));
    const call = makeCall(step, { rt, inputs: { months: 12, region: "east" } });

    const result = await protocolTool.run(call);

    assert.equal(rt.protocolCalls.length, 1);
    assert.deepEqual(rt.protocolCalls[0], { id: "sales.summary", alias: "stable", args: { months: 12, region: "east" } });
    assert.deepEqual(result, { products: OUTPUT });
  });

  test("按 version 调用时把版本号原样传过去", async () => {
    const rt = makeRuntime({ protocolOutput: OUTPUT });
    const call = makeCall(protocolStep(() => ({}), { id: "sales.summary", version: 3 }), { rt });
    await protocolTool.run(call);
    assert.deepEqual(rt.protocolCalls[0], { id: "sales.summary", version: 3, args: {} });
  });

  test("没有声明 out 时，被调协议的输出全部照搬（表格产物原样传递）", async () => {
    const rt = makeRuntime({ protocolOutput: OUTPUT });
    const result = await protocolTool.run(makeCall(protocolStep(() => ({})), { rt }));
    assert.deepEqual(result.products, OUTPUT);
    assert.equal(result.products.table, ordersTable);
    assert.notEqual(result.products, OUTPUT);
  });

  test("按 out 声明挑选与改名：source 指对方的输出名，name 是本步骤里的名字", async () => {
    const rt = makeRuntime({ protocolOutput: OUTPUT });
    const step = protocolStep(() => ({}), undefined, [{ name: "rows", type: "table", source: "items" }, { name: "meta", type: "json" }]);
    const result = await protocolTool.run(makeCall(step, { rt }));
    assert.deepEqual(Object.keys(result.products), ["rows", "meta"]);
    assert.deepEqual(result.products.rows, OUTPUT.items);
    assert.deepEqual(result.products.meta, { rows: 1 });
  });

  test("没有 source 时按同名取", async () => {
    const rt = makeRuntime({ protocolOutput: OUTPUT });
    const result = await protocolTool.run(makeCall(protocolStep(() => ({}), undefined, [{ name: "meta", type: "json" }]), { rt }));
    assert.deepEqual(result.products, { meta: { rows: 1 } });
  });

  test("渲染出的参数不是对象时当作空对象", async () => {
    for (const value of ["months=12", null, 42, undefined, ["a"]]) {
      const rt = makeRuntime({ protocolOutput: OUTPUT });
      await protocolTool.run(makeCall(protocolStep(() => value), { rt }));
      assert.deepEqual(rt.protocolCalls[0]?.args, {}, `值 ${String(value)} 应当作空对象`);
    }
  });

  test("输出里键的值是 undefined 时也算存在", async () => {
    const rt = makeRuntime({ protocolOutput: { meta: { rows: 1 }, nothing: undefined } });
    const result = await protocolTool.run(makeCall(protocolStep(() => ({}), undefined, [{ name: "n", type: "json", source: "nothing" }]), { rt }));
    assert.deepEqual(Object.keys(result.products), ["n"]);
  });
});

describe("protocol：拒绝项与错误", () => {
  test("out 指定的输出在被调协议里不存在时报 NOT_FOUND", async () => {
    const step = protocolStep(() => ({}), undefined, [{ name: "rows", type: "json", source: "items" }]);
    const rt = makeRuntime({ protocolOutput: { meta: { rows: 1 } } });
    const error = await expectDsp(() => protocolTool.run(makeCall(step, { rt })), "NOT_FOUND", (e) => {
      assert.match(e.message, /没有名为 "items" 的输出/);
      assert.match(e.hint ?? "", /source/);
    });
    assertLocated(error, step);
  });

  test("callProtocol 抛出的 DspError 原样返回", async () => {
    const disabled = new DspError({ code: "CONFLICT", message: "依赖已禁用" });
    const call = makeCall(protocolStep(() => ({})), { rt: makeRuntime({ protocolError: disabled }) });
    const error = await expectDsp(() => protocolTool.run(call), "CONFLICT");
    assert.equal(error, disabled);
  });

  test("callProtocol 抛出的其他错误转成 TOOL，指明被调协议", async () => {
    const call = makeCall(protocolStep(() => ({})), { rt: makeRuntime({ protocolError: new Error("executor crashed") }) });
    await expectDsp(() => protocolTool.run(call), "TOOL", (e) => assert.match(e.message, /调用协议 sales.summary 失败：executor crashed/));
  });

  test("被调协议返回的不是对象时报 TOOL", async () => {
    const rt = makeRuntime();
    rt.callProtocol = async () => "not an object" as never;
    await expectDsp(() => protocolTool.run(makeCall(protocolStep(() => ({})), { rt })), "TOOL", (e) =>
      assert.match(e.message, /没有返回产物对象/),
    );
  });

  test("渲染参数时抛错转成 TOOL，带位置", async () => {
    const step = protocolStep(() => {
      throw new Error("bad arg");
    });
    const error = await expectDsp(() => protocolTool.run(makeCall(step)), "TOOL", (e) => assert.match(e.message, /调用参数渲染失败：bad arg/));
    assertLocated(error, step);
  });

  test("渲染参数抛出的 DspError 原样返回", async () => {
    const input = new DspError({ code: "INPUT", message: "入参不合法" });
    const call = makeCall(
      protocolStep(() => {
        throw input;
      }),
    );
    const error = await expectDsp(() => protocolTool.run(call), "INPUT");
    assert.equal(error, input);
  });

  test("步骤正文不是 protocol 时报 TOOL", async () => {
    const step = makeStep("protocol", { kind: "expr", expr: () => 1 });
    await expectDsp(() => protocolTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 protocol，而是 expr/);
      assert.equal(e.path, "flow/step[@id='protocolStep']");
    });
  });
});
