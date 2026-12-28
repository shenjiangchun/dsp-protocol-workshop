import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { exprTool } from "../src/tools/expr.ts";
import { scriptTool } from "../src/tools/script.ts";
import {
  FakeSandboxPort,
  assertLocated,
  callerPrincipal,
  expectDsp,
  fileRef,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  ordersTable,
  timeoutError,
} from "./tools-helpers.ts";

type ScriptBody = Extract<BodyPlan, { kind: "script" }>;

const CODE = "export default async function ({ items }) { return { out: items }; }";

function scriptStep(body: Partial<ScriptBody> = {}, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("script", { kind: "script", lang: "javascript", code: CODE, capabilities: ["compute"], libs: [], ...body }, extra);
}

function setup(options: Parameters<typeof makeRuntime>[0] = {}) {
  const sandbox = new FakeSandboxPort();
  const rt = makeRuntime({ ...options, ports: { sandbox, ...options.ports } });
  return { sandbox, rt };
}

describe("script：能力未启用", () => {
  const NOT_ENABLED = "脚本能力未启用：沙箱隔离验证通过前不能运行";

  test("没有沙箱端口时报 TOOL", async () => {
    const { sandbox, rt } = setup({ ports: { sandbox: null } });
    const step = scriptStep();
    const error = await expectDsp(() => scriptTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.equal(e.message, NOT_ENABLED));
    assert.equal(sandbox.calls.length, 0);
    assertLocated(error, step);
  });

  test("沙箱没有通过隔离验证（isAvailable 为假）时报同样的错", async () => {
    const { sandbox, rt } = setup();
    sandbox.available = false;
    await expectDsp(() => scriptTool.run(makeCall(scriptStep(), { rt })), "TOOL", (e) => assert.equal(e.message, NOT_ENABLED));
    assert.equal(sandbox.calls.length, 0);
  });

  test("语言不是 javascript 时报 TOOL，说明第一版只支持 javascript", async () => {
    const { sandbox, rt } = setup();
    await expectDsp(() => scriptTool.run(makeCall(scriptStep({ lang: "python" }), { rt })), "TOOL", (e) => {
      assert.match(e.message, /脚本能力未启用/);
      assert.match(e.message, /不支持 python/);
    });
    assert.equal(sandbox.calls.length, 0);
  });
});

describe("script：正常路径", () => {
  test("可用时把代码交给沙箱：入参是 bindings 与 inputs 的合并（表格给行数组），带上超时、内存、能力与上下文", async () => {
    const { sandbox, rt } = setup();
    sandbox.result = { out: "done" };
    const step = scriptStep({ memoryMb: 128 }, { from: ["orders"], timeoutMs: 5000, outs: [out("out", "json")] });
    const call = makeCall(step, { rt, bindings: { orders: ordersTable }, inputs: { months: 12 } });

    const result = await scriptTool.run(call);

    assert.deepEqual(result, { products: { out: "done" } });
    assert.deepEqual(sandbox.calls, [
      {
        lang: "javascript",
        code: CODE,
        args: { orders: ordersTable.rows, months: 12 },
        timeoutMs: 5000,
        memoryMb: 128,
        capabilities: ["compute"],
        context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal },
      },
    ]);
  });

  test("入参与绑定同名时，入参覆盖绑定；步骤没声明超时用运行的上限", async () => {
    const { sandbox, rt } = setup({ limits: { timeoutMs: 2500 } });
    await scriptTool.run(makeCall(scriptStep({}, { from: ["orders"] }), { rt, bindings: { orders: ordersTable }, inputs: { orders: "input wins" } }));
    assert.equal(sandbox.calls[0]?.args.orders, "input wins");
    assert.equal(sandbox.calls[0]?.timeoutMs, 2500);
  });

  test("没有声明 memoryMb、capabilities 时相应字段是 undefined", async () => {
    const { sandbox, rt } = setup();
    await scriptTool.run(makeCall(scriptStep({ memoryMb: undefined, capabilities: [] }), { rt }));
    const sent = sandbox.calls[0];
    assert.ok(sent !== undefined);
    assert.equal(sent.memoryMb, undefined);
    assert.deepEqual(sent.capabilities, []);
  });

  test("返回值按 out 声明成为产物：json、table、text、file", async () => {
    const { sandbox, rt } = setup();
    const ref = fileRef();
    sandbox.result = { rows: [{ a: 1 }], note: "好", doc: ref };
    const outs = [out("rows", "table"), out("note", "text"), out("doc", "file")];
    const result = await scriptTool.run(makeCall(scriptStep({}, { outs }), { rt }));
    assert.deepEqual(Object.keys(result.products), ["rows", "note", "doc"]);
    assert.deepEqual(result.products.rows, { columns: [{ name: "a", type: "number" }], rows: [{ a: 1 }] });
    assert.equal(result.products.note, "好");
    assert.equal(result.products.doc, ref);
  });

  test("只声明一个 out、返回值不是按产物名的对象时，整个值就是该产物", async () => {
    const { sandbox, rt } = setup();
    sandbox.result = "plain text";
    const result = await scriptTool.run(makeCall(scriptStep({}, { outs: [out("out", "text")] }), { rt }));
    assert.deepEqual(result.products, { out: "plain text" });
  });

  test("返回值是按产物名的对象时取出那个键", async () => {
    const { sandbox, rt } = setup();
    sandbox.result = { out: { value: 1 } };
    const result = await scriptTool.run(makeCall(scriptStep({}, { outs: [out("out", "json")] }), { rt }));
    assert.deepEqual(result.products, { out: { value: 1 } });
  });

  test("没有声明 out 时整个返回值是主产物 out（协议规定 script 至少声明一个 out，这里只是兜底）", async () => {
    const { sandbox, rt } = setup();
    sandbox.result = { out: { value: 1 } };
    const result = await scriptTool.run(makeCall(scriptStep(), { rt }));
    assert.deepEqual(result.products, { out: { out: { value: 1 } } });
  });
});

describe("script：按 expr 工具的规则校验返回值", () => {
  test("类型不符报 TOOL，写明期望与实际", async () => {
    const { sandbox, rt } = setup();
    sandbox.result = { out: 42 };
    const step = scriptStep({}, { outs: [out("out", "text")] });
    const error = await expectDsp(() => scriptTool.run(makeCall(step, { rt })), "TOOL", (e) =>
      assert.equal(e.message, `产物 "out" 声明的类型是文本，实际是数字`),
    );
    assertLocated(error, step);
  });

  test("声明了多个产物：缺键、多键、返回值不是对象都报 TOOL", async () => {
    const { sandbox, rt } = setup();
    const step = scriptStep({}, { outs: [out("a", "json"), out("b", "json")] });
    sandbox.result = { a: 1 };
    await expectDsp(() => scriptTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.match(e.message, /缺少 "b"/));
    sandbox.result = { a: 1, b: 2, c: 3 };
    await expectDsp(() => scriptTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.match(e.message, /多出 "c"/));
    sandbox.result = [1, 2];
    await expectDsp(() => scriptTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.match(e.message, /返回值必须是带这些键的对象/));
  });

  test("与 expr 工具用的是同一套规则：同样的声明与返回值，报错一字不差", async () => {
    const outs = [out("a", "json"), out("b", "text")];
    const value = { a: 1, b: 2 };
    const exprError = await expectDsp(() => exprTool.run(makeCall(makeStep("expr", { kind: "expr", expr: () => value }, { outs }))), "TOOL");
    const { sandbox, rt } = setup();
    sandbox.result = value;
    const scriptError = await expectDsp(() => scriptTool.run(makeCall(scriptStep({}, { outs }), { rt })), "TOOL");
    assert.equal(scriptError.message, exprError.message);
    assert.equal(scriptError.hint, exprError.hint);
  });
});

describe("script：截断", () => {
  test("上游被截断的表进入脚本时报 TRUNCATED，不运行脚本", async () => {
    const { sandbox, rt } = setup({ truncated: ["orders"] });
    const step = scriptStep({}, { from: ["orders"] });
    const error = await expectDsp(() => scriptTool.run(makeCall(step, { rt, bindings: { orders: ordersTable } })), "TRUNCATED", (e) => {
      assert.match(e.message, /上游步骤 orders 的结果被截断，不能进入脚本/);
      assert.deepEqual(e.detail, { sources: ["orders"] });
    });
    assert.equal(sandbox.calls.length, 0);
    assertLocated(error, step);
  });

  test("resolve 给出的截断标记同样生效", async () => {
    const { sandbox, rt } = setup();
    const call = makeCall(scriptStep({}, { from: ["orders"] }), { rt, bindings: { orders: ordersTable }, truncated: ["orders"] });
    await expectDsp(() => scriptTool.run(call), "TRUNCATED");
    assert.equal(sandbox.calls.length, 0);
  });

  test("没被截断时照常运行", async () => {
    const { sandbox, rt } = setup();
    await scriptTool.run(makeCall(scriptStep({}, { from: ["orders"] }), { rt, bindings: { orders: ordersTable } }));
    assert.equal(sandbox.calls.length, 1);
  });
});

describe("script：错误与契约", () => {
  test("沙箱超时转成 TIMEOUT，可重试类别是 timeout", async () => {
    const { sandbox, rt } = setup();
    sandbox.failure = timeoutError();
    await expectDsp(() => scriptTool.run(makeCall(scriptStep({}, { timeoutMs: 900 }), { rt })), "TIMEOUT", (e) => {
      assert.deepEqual(e.detail, { retryable: ["timeout"] });
      assert.match(e.message, /上限 900 毫秒/);
    });
  });

  test("沙箱抛出的其他错误转成 TOOL，带上原因", async () => {
    const { sandbox, rt } = setup();
    sandbox.failure = new Error("ReferenceError: require is not defined");
    await expectDsp(() => scriptTool.run(makeCall(scriptStep(), { rt })), "TOOL", (e) => {
      assert.match(e.message, /脚本执行失败：ReferenceError/);
      assert.match(e.hint ?? "", /out 声明/);
    });
  });

  test("沙箱抛出的 DspError 原样返回", async () => {
    const { sandbox, rt } = setup();
    const limit = new DspError({ code: "LIMIT", message: "脚本内存超限" });
    sandbox.failure = limit;
    const error = await expectDsp(() => scriptTool.run(makeCall(scriptStep(), { rt })), "LIMIT");
    assert.equal(error, limit);
  });

  test("步骤正文不是 script 时报 TOOL", async () => {
    const step = makeStep("script", { kind: "llm", renderPrompt: () => "hi" });
    await expectDsp(() => scriptTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 script，而是 llm/);
      assert.equal(e.path, "flow/step[@id='scriptStep']");
    });
  });
});
