import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { llmTool } from "../src/tools/llm.ts";
import {
  FakeLlmPort,
  assertLocated,
  callerPrincipal,
  errorText,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  timeoutError,
} from "./tools-helpers.ts";

type LlmBody = Extract<BodyPlan, { kind: "llm" }>;

function llmStep(body: Partial<LlmBody> = {}, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("llm", { kind: "llm", renderPrompt: (scope) => `近 ${String(scope.months)} 个月的异常点`, ...body }, extra);
}

function setup(options: Parameters<typeof makeRuntime>[0] = {}) {
  const llm = new FakeLlmPort();
  const rt = makeRuntime({ ...options, ports: { llm, ...options.ports } });
  return { llm, rt };
}

describe("llm：能力未启用", () => {
  test("没有大模型端口时报 TOOL：大模型能力未启用", async () => {
    const { llm, rt } = setup({ ports: { llm: null } });
    const step = llmStep();
    const error = await expectDsp(() => llmTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.equal(e.message, "大模型能力未启用"));
    assert.equal(llm.calls.length, 0);
    assertLocated(error, step);
  });

  test("端口不可用（isAvailable 为假）时报同样的错，不调用 complete", async () => {
    const { llm, rt } = setup();
    llm.available = false;
    await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "TOOL", (e) => assert.equal(e.message, "大模型能力未启用"));
    assert.equal(llm.calls.length, 0);
  });
});

describe("llm：正常路径", () => {
  test("把渲染好的提示词交给大模型，带上 model、maxTokens 与上下文，产物 out 是文本", async () => {
    const { llm, rt } = setup();
    const step = llmStep({ model: "sonnet", maxTokens: 600 });
    const call = makeCall(step, { rt, inputs: { months: 24 } });

    const result = await llmTool.run(call);

    assert.deepEqual(result, { products: { out: "解读文字" } });
    assert.deepEqual(llm.calls, [{ prompt: "近 24 个月的异常点", model: "sonnet", maxTokens: 600, context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal } }]);
  });

  test("没有给 model 与 maxTokens 时，请求里不带这两个字段", async () => {
    const { llm, rt } = setup();
    await llmTool.run(makeCall(llmStep(), { rt }));
    const request = llm.calls[0];
    assert.ok(request !== undefined);
    assert.equal(Object.hasOwn(request, "model"), false);
    assert.equal(Object.hasOwn(request, "maxTokens"), false);
  });

  test("提示词不是字符串时转成字符串", async () => {
    const { llm, rt } = setup();
    await llmTool.run(makeCall(llmStep({ renderPrompt: () => 42 }), { rt }));
    assert.equal(llm.calls[0]?.prompt, "42");
  });

  test("只声明了一个 out 时，产物用它的名字", async () => {
    const { llm, rt } = setup();
    const result = await llmTool.run(makeCall(llmStep({}, { outs: [out("insight", "text")] }), { rt }));
    assert.deepEqual(result.products, { insight: "解读文字" });
  });

  test("声明了多个 out 时产物仍叫 out", async () => {
    const { llm, rt } = setup();
    const result = await llmTool.run(makeCall(llmStep({}, { outs: [out("a", "text"), out("b", "text")] }), { rt }));
    assert.deepEqual(Object.keys(result.products), ["out"]);
  });
});

describe("llm：错误与契约", () => {
  test("大模型超时转成 TIMEOUT，可重试类别是 timeout", async () => {
    const { llm, rt } = setup();
    llm.failure = timeoutError();
    const step = llmStep({}, { timeoutMs: 20_000 });
    const error = await expectDsp(() => llmTool.run(makeCall(step, { rt })), "TIMEOUT", (e) => {
      assert.deepEqual(e.detail, { retryable: ["timeout"] });
      assert.match(e.message, /上限 20000 毫秒/);
    });
    assertLocated(error, step);
  });

  test("大模型抛出的其他错误转成 TOOL，不带出原始信息（里面可能回显提示词与数据行）", async () => {
    const { llm, rt } = setup();
    llm.failure = new Error("400 - prompt rejected: <data>机密行内容</data>");
    const step = llmStep();
    const error = await expectDsp(() => llmTool.run(makeCall(step, { rt })), "TOOL", (e) => {
      assert.equal(e.message, "大模型调用失败：对方返回错误");
      assert.equal(e.cause, undefined);
      assert.match(e.hint ?? "", /模型别名/);
    });
    assert.ok(!errorText(error).includes("机密行内容"), "不应带出模型服务的原始报错");
    assertLocated(error, step);
  });

  test("端口抛出的 DspError 原样返回", async () => {
    const { llm, rt } = setup();
    const rate = new DspError({ code: "RATE", message: "今日调用次数已达上限" });
    llm.failure = rate;
    const error = await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "RATE");
    assert.equal(error, rate);
  });

  test("端口返回的不是文本时报 TOOL", async () => {
    const { llm, rt } = setup();
    llm.result = { text: 42, tokensIn: 1, tokensOut: 1 } as never;
    await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "TOOL", (e) => assert.match(e.message, /没有返回文本/));
    llm.result = undefined as never;
    await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "TOOL", (e) => assert.match(e.message, /没有返回文本/));
  });

  test("提示词渲染抛错转成 TOOL，带位置", async () => {
    const step = llmStep({
      renderPrompt: () => {
        throw new Error("unknown helper");
      },
    });
    const { llm, rt } = setup();
    const error = await expectDsp(() => llmTool.run(makeCall(step, { rt })), "TOOL", (e) => assert.match(e.message, /提示词渲染失败：unknown helper/));
    assert.equal(llm.calls.length, 0);
    assertLocated(error, step);
  });

  test("渲染抛出的 DspError 原样返回", async () => {
    const limit = new DspError({ code: "LIMIT", message: "模板输出过长" });
    const step = llmStep({
      renderPrompt: () => {
        throw limit;
      },
    });
    const error = await expectDsp(() => llmTool.run(makeCall(step)), "LIMIT");
    assert.equal(error, limit);
  });

  test("步骤正文不是 llm 时报 TOOL", async () => {
    const step = makeStep("llm", { kind: "http", render: () => ({}), effect: "read" });
    await expectDsp(() => llmTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 llm，而是 http/);
      assert.equal(e.path, "flow/step[@id='llmStep']");
    });
  });
});

describe("llm：每日配额（决策 D33）", () => {
  test("llmCallsPerDay 用完：LIMIT，不再调用 complete", async () => {
    const { llm, rt } = setup({ protocolId: "quota.calls", policies: { llmCallsPerDay: 1 } });
    await llmTool.run(makeCall(llmStep(), { rt }));
    assert.equal(llm.calls.length, 1);
    const error = await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "LIMIT", (e) => assert.match(e.message, /调用次数已用完.*1 次/));
    assert.equal(llm.calls.length, 1, "配额用完后不再调用大模型");
    assert.match(error.hint ?? "", /llmCallsPerDay/);
  });

  test("llmTokensPerDay 用完：LIMIT（按累计 token）", async () => {
    const { llm, rt } = setup({ protocolId: "quota.tokens", policies: { llmTokensPerDay: 10 } });
    llm.result = { text: "解读文字", tokensIn: 12, tokensOut: 10 };
    await llmTool.run(makeCall(llmStep(), { rt }));
    llm.result = { text: "解读文字", tokensIn: 1, tokensOut: 1 };
    const error = await expectDsp(() => llmTool.run(makeCall(llmStep(), { rt })), "LIMIT", (e) => assert.match(e.message, /token 已用完.*10/));
    assert.equal(llm.calls.length, 1);
    assert.match(error.hint ?? "", /llmTokensPerDay/);
  });

  test("没配限额：不拦截，也不记账", async () => {
    const { llm, rt } = setup({ protocolId: "quota.none" });
    await llmTool.run(makeCall(llmStep(), { rt }));
    await llmTool.run(makeCall(llmStep(), { rt }));
    assert.equal(llm.calls.length, 2);
  });
});
