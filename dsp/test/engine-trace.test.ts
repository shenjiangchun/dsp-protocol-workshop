// 执行引擎的轨迹与事件：供调试界面与调用监控使用的事件、运行信息与样本、轨迹字段、取消、子协议调用。
// 全部用假工具：按步骤名安排结果、时延与错误，不依赖真实的工具模块。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows } from "../src/core/table.ts";
import type { Table } from "../src/core/table.ts";
import type { Principal, StepMeta } from "../src/core/types.ts";
import type { ExecOptions, ExecResult, ExpressionRuntime, RunEvent, Tool, ToolCall, ToolLookup, ToolResult } from "../src/engine/index.ts";
import { execute } from "../src/engine/index.ts";
import { ExprError } from "../src/expr/errors.ts";
import { planSteps } from "../src/protocol/plan.ts";
import type { ChoosePlan, OutputPlan, Plan, PlanNode, PlanStep, ProductPlan, ProtocolFacts, ResolvedPolicies } from "../src/protocol/plan.ts";

// ───────────── 替身与夹具 ─────────────

/** 最小表达式替身：字面量（true、false、null、数字、双引号串）与 JSON 路径（a.b.c）。 */
const expression: ExpressionRuntime = {
  compile:
    (source) =>
    (scope) => {
      const text = source.trim();
      if (text === "true") return true;
      if (text === "false") return false;
      if (text === "null") return null;
      if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
      if (/^"[^"]*"$/.test(text)) return text.slice(1, -1);
      return text.split(".").reduce<unknown>((value, key) => {
        return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
      }, scope);
    },
};

const FACTS: ProtocolFacts = {
  risk: "low", usesScript: false, usesSecretCred: false, usesCallerCred: false, usesLlm: false, hasWrite: false, anonymous: false,
  dependsOnCaller: false, nondeterministic: false, mcpEligible: true, mcpIneligibleReasons: [], activation: "self", activationReasons: [], warnings: [],
};

/** 造一个计划：默认策略可用 policies 覆盖，stepIndex 由 nodes 推出。 */
function makePlan(nodes: PlanNode[], policies: Partial<ResolvedPolicies> = {}, outputs: OutputPlan[] = []): Plan {
  const defaults: ResolvedPolicies = {
    timeoutMs: 60_000, maxRows: 10_000, maxDbCalls: 8, maxHttpCalls: 16, maxNodes: 40, maxConcurrency: 8,
    masking: "inherit", onSemanticChange: "flag", tz: "Asia/Shanghai",
  };
  return {
    protocolId: "p", inputs: [], nodes, outputs, expose: [], tests: [],
    policies: { ...defaults, ...policies },
    facts: FACTS,
    stepIndex: Object.fromEntries(planSteps(nodes).map((item) => [item.id, item])),
  };
}

/** 造一个步骤：工具是 fake，默认声明一个 JSON 产物 out。 */
function step(id: string, from: string[] = [], extra: Partial<PlanStep> = {}): PlanStep {
  const base: PlanStep = {
    kind: "step", id, tool: "fake", from, path: `flow/step[@id='${id}']`, retry: 0, retryOn: [], onError: "abort", ins: [],
    outs: [{ name: "out", type: "json" }], body: { kind: "expr", expr: () => null },
  };
  return { ...base, ...extra };
}

type Behavior = (call: ToolCall) => ToolResult | Promise<ToolResult>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 返回固定产物。 */
const value = (out: unknown): Behavior => () => ({ products: { out } });

/** 延迟 ms 后返回固定产物。 */
function slow(ms: number, out: unknown): Behavior {
  return async () => {
    await sleep(ms);
    return { products: { out } };
  };
}

/** 抛出给定错误。 */
const failing = (error: unknown): Behavior => () => {
  throw error;
};

/** 一直等到 rt.signal 被中止；started、aborted 计数。 */
function waiting(counts: { started: number; aborted: number }): Behavior {
  return (call) =>
    new Promise((_resolve, reject) => {
      counts.started++;
      call.rt.signal.addEventListener("abort", () => void (counts.aborted++, reject(new Error("aborted by signal"))));
    });
}

interface FakeTools extends ToolLookup {
  /** 工具收到的每一次调用，按调用顺序。 */
  readonly calls: ToolCall[];
}

/** 按步骤名安排行为的假工具。 */
function fakeTools(script: Record<string, Behavior>): FakeTools {
  const calls: ToolCall[] = [];
  const tool: Tool = {
    name: "fake",
    run: async (call) => {
      calls.push(call);
      const behavior = script[call.stepId];
      if (behavior === undefined) throw new Error(`测试没有给步骤 ${call.stepId} 安排行为`);
      return behavior(call);
    },
  };
  return { calls, get: (name) => (name === "fake" ? tool : undefined) };
}

/** 取某个步骤收到的那一次工具调用（步骤只执行一次时用它，不依赖调用顺序）。 */
function callFor(tools: FakeTools, stepId: string): ToolCall {
  const call = tools.calls.find((item) => item.stepId === stepId);
  assert.ok(call !== undefined, `步骤 ${stepId} 应被调用`);
  return call;
}

const owner: Principal = { kind: "owner", ownerId: "u1" };
const SECRETS = ["SECRET-COOKIE-VALUE", "SECRET-TOKEN-123"];
/** 调用者，带着两个凭据。轨迹、事件、结果里都不该出现它们。 */
const caller: Principal = {
  kind: "caller",
  caller: { id: "u9", roles: ["analyst", "viewer"], isAdmin: true, credentials: { cookie: SECRETS[0] ?? "", token: SECRETS[1] ?? "" } },
};

function options(plan: Plan, tools: ToolLookup, extra: Partial<ExecOptions> = {}): ExecOptions {
  return { plan, tools, expression, ports: {}, inputs: {}, principal: owner, trigger: "api", runId: "run-1", ...extra };
}

const ran = (result: ExecResult): string[] => Object.keys(result.stepMeta);

/** 断言一条运行信息。耗时是真实计时，只断言它不小于 minElapsed；其余字段严格相等。 */
function assertMeta(meta: StepMeta | undefined, expected: Omit<StepMeta, "elapsedMs">, minElapsed = 0): void {
  assert.ok(meta !== undefined, "应有运行信息");
  const { elapsedMs, ...rest } = meta;
  assert.deepEqual(rest, expected);
  assert.ok(elapsedMs >= minElapsed, `耗时 ${String(elapsedMs)} 应不小于 ${String(minElapsed)}`);
}

function collector(): { events: RunEvent[]; onEvent: (event: RunEvent) => void } {
  const events: RunEvent[] = [];
  return { events, onEvent: (event) => void events.push(event) };
}

type EventOf<T extends RunEvent["type"]> = Extract<RunEvent, { type: T }>;

function ofType<T extends RunEvent["type"]>(events: readonly RunEvent[], type: T): Array<EventOf<T>> {
  return events.filter((event): event is EventOf<T> => event.type === type);
}

/** 事件序列的简写：run.start、a.start、a.end。 */
function timeline(events: readonly RunEvent[]): string[] {
  return events.map((event) => ("stepId" in event ? `${event.stepId}.${event.type.slice(5)}` : event.type));
}

const TABLE: ProductPlan[] = [{ name: "out", type: "table" }];
const table = (rows: Record<string, unknown>[]): Table => tableFromRows(rows);
/** 断言一段可序列化的内容里没有任何凭据的值。 */
function assertNoSecrets(content: unknown, label: string): void {
  const text = JSON.stringify(content) ?? "";
  for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label}里不应出现凭据的值`);
}

// ───────────── 事件 ─────────────

describe("事件", () => {
  test("每种事件都带齐字段，按发生顺序回调", async () => {
    const fixed = new Date("2026-12-26T01:02:03.000Z");
    const at = fixed.getTime();
    const plan = makePlan([step("a"), step("b", ["a"])]);
    const log = collector();
    const tools = fakeTools({ a: value(1), b: value(2) });
    const result = await execute(options(plan, tools, { onEvent: log.onEvent, now: () => fixed, trigger: "mcp" }));
    assert.deepEqual(log.events.slice(0, 5), [
      { type: "run.start", runId: "run-1", protocolId: "p", trigger: "mcp", at },
      { type: "step.start", stepId: "a", tool: "fake", attempt: 1, at },
      { type: "step.end", stepId: "a", tool: "fake", meta: result.stepMeta.a, at },
      { type: "step.start", stepId: "b", tool: "fake", attempt: 1, at },
      { type: "step.end", stepId: "b", tool: "fake", meta: result.stepMeta.b, at },
    ]);
    assert.deepEqual({ ...ofType(log.events, "run.end")[0], elapsedMs: 0 }, { type: "run.end", runId: "run-1", status: "ok", elapsedMs: 0, at });
    assert.equal(log.events.length, 6);
  });

  test("失败时：step.error 在 step.end 之前，run.end 带状态与错误", async () => {
    const log = collector();
    const tools = fakeTools({ bad: failing(new DspError({ code: "TOOL", message: "坏了", hint: "修一下" })) });
    const result = await execute(options(makePlan([step("bad")]), tools, { onEvent: log.onEvent }));
    assert.deepEqual(timeline(log.events), ["run.start", "bad.start", "bad.error", "bad.end", "run.end"]);
    const { at, ...errorEvent } = { at: 0, ...ofType(log.events, "step.error")[0] };
    assert.deepEqual(errorEvent, {
      type: "step.error",
      stepId: "bad",
      tool: "fake",
      error: { code: "TOOL", message: "坏了", hint: "修一下", path: "flow/step[@id='bad']" },
    });
    const end = ofType(log.events, "run.end")[0];
    assert.equal(end?.status, "error");
    assert.deepEqual(end?.error, { code: "TOOL", message: "坏了", hint: "修一下", stepId: "bad", path: "flow/step[@id='bad']" });
    assert.equal(result.trace.status, "error");
  });

  test("事件回调抛错不影响运行；不传回调也照常运行", async () => {
    const events: RunEvent[] = [];
    const noisy = await execute(
      options(makePlan([step("a")]), fakeTools({ a: value(1) }), {
        onEvent: (event) => {
          events.push(event);
          throw new Error("界面挂了");
        },
      }),
    );
    assert.equal(noisy.trace.status, "ok");
    // 回调每次都抛错，但四个事件都照常送到，运行也照常结束。
    assert.deepEqual(
      events.map((event) => event.type),
      ["run.start", "step.start", "step.end", "run.end"],
    );
    const quiet = await execute(options(makePlan([step("a")]), fakeTools({ a: value(1) })));
    assert.deepEqual(ran(quiet), ["a"]);
  });
});

// ───────────── 运行信息与样本 ─────────────

describe("运行信息与样本", () => {
  test("表格产物记行数，其他产物为 null；耗时与尝试次数照记", async () => {
    const plan = makePlan([step("rows", [], { outs: TABLE }), step("text")]);
    const tools = fakeTools({ rows: slow(30, table([{ a: 1 }, { a: 2 }, { a: 3 }])), text: slow(30, "hello") });
    const result = await execute(options(plan, tools));
    assertMeta(result.stepMeta.rows, { status: "ok", rows: 3, truncated: false, attempts: 1 }, 20);
    assertMeta(result.stepMeta.text, { status: "ok", rows: null, truncated: false, attempts: 1 }, 20);
    // 轨迹里的运行信息与 stepMeta 是同一份。
    assert.deepEqual(result.trace.steps, result.stepMeta);
  });

  test("调试模式下 step.end 带样本（最多 100 行）且轨迹保留样本；不调试没有", async () => {
    const big = tableFromRows(Array.from({ length: 150 }, (_, index) => ({ id: index })));
    const plan = makePlan([step("big", [], { outs: TABLE })]);
    const debug = collector();
    const tools = fakeTools({ big: value(big) });
    const result = await execute(options(plan, tools, { debug: true, onEvent: debug.onEvent }));
    const sample = ofType(debug.events, "step.end")[0]?.sample;
    assert.equal(sample?.length, 100);
    assert.deepEqual(sample?.[0], { id: 0 });
    assert.deepEqual(result.trace.samples, { big: sample });
    const plain = collector();
    const plainResult = await execute(options(plan, tools, { onEvent: plain.onEvent }));
    assert.equal(ofType(plain.events, "step.end")[0]?.sample, undefined);
    assert.equal("samples" in plainResult.trace, false);
  });
});

// ───────────── 轨迹 ─────────────

describe("轨迹", () => {
  test("字段完整：运行号、服务标识、触发方式、主体标识、状态、起止时间、耗时、每个步骤的运行信息、调用次数", async () => {
    const t0 = Date.parse("2026-12-26T01:02:03.000Z");
    const times = [new Date(t0), new Date(t0 + 7)];
    let tick = 0;
    const plan = makePlan([step("a")]);
    const tools = fakeTools({
      a: (call) => {
        call.rt.countDbCall();
        call.rt.countDbCall();
        call.rt.countHttpCall();
        return { products: { out: 1 } };
      },
    });
    const result = await execute(options(plan, tools, { principal: caller, trigger: "mcp", now: () => times[Math.min(tick++, 1)] ?? new Date(t0) }));
    const trace = result.trace;
    assert.deepEqual(Object.keys(trace).sort(), ["dbCalls", "elapsedMs", "endedAt", "httpCalls", "principal", "protocolId", "runId", "startedAt", "status", "steps", "trigger"]);
    assert.equal(trace.runId, "run-1");
    assert.equal(trace.protocolId, "p");
    assert.equal(trace.trigger, "mcp");
    assert.deepEqual(trace.principal, { kind: "caller", id: "u9", roles: ["analyst", "viewer"], isAdmin: true });
    assert.equal(trace.status, "ok");
    assert.equal(trace.startedAt, "2026-12-26T01:02:03.000Z");
    assert.equal(trace.endedAt, "2026-12-26T01:02:03.007Z");
    assert.equal(typeof trace.elapsedMs, "number");
    assert.deepEqual(trace.steps, result.stepMeta);
    assert.equal(trace.dbCalls, 2);
    assert.equal(trace.httpCalls, 1);
  });

  test("轨迹、事件、结果里都没有凭据", async () => {
    const log = collector();
    const tools = fakeTools({ a: (call) => ({ products: { out: { who: call.rt.principal } } }) });
    const result = await execute(options(makePlan([step("a")], {}, [{ name: "who", from: "a", as: "inline" }]), tools, { principal: caller, onEvent: log.onEvent }));
    assertNoSecrets(result.trace, "轨迹");
    assertNoSecrets(log.events, "事件");
    assertNoSecrets(result.stepMeta, "运行信息");
    // 工具拿到的主体里有凭据（出站时要用）；轨迹只留调用者标识。
    const who = callFor(tools, "a").rt.principal;
    assert.ok(who.kind === "caller");
    assert.deepEqual(who.caller.credentials, { cookie: "SECRET-COOKIE-VALUE", token: "SECRET-TOKEN-123" });
    assert.deepEqual(result.trace.principal, { kind: "caller", id: "u9", roles: ["analyst", "viewer"], isAdmin: true });
  });

  test("轨迹不记录产物的原始行；调试模式的样本除外", async () => {
    const marker = "ROW-VALUE-7f3a";
    const plan = makePlan([step("rows", [], { outs: TABLE })]);
    const tools = fakeTools({ rows: value(table([{ note: marker }])) });
    const plain = await execute(options(plan, tools));
    assert.ok(!(JSON.stringify(plain.trace) ?? "").includes(marker));
    const debug = await execute(options(plan, tools, { debug: true }));
    assert.ok((JSON.stringify(debug.trace) ?? "").includes(marker));
  });

  test("失败的轨迹：error 带错误码、说明、提示、步骤、路径；没有 error 字段时表示成功", async () => {
    const tools = fakeTools({ bad: failing(new DspError({ code: "FORBIDDEN", message: "无权读取", hint: "申请权限" })) });
    const result = await execute(options(makePlan([step("bad")]), tools));
    assert.equal(result.trace.status, "error");
    assert.deepEqual(result.trace.error, { code: "FORBIDDEN", message: "无权读取", hint: "申请权限", stepId: "bad", path: "flow/step[@id='bad']" });
    const ok = await execute(options(makePlan([step("fine")]), fakeTools({ fine: value(1) })));
    assert.equal("error" in ok.trace, false);
  });

  test("定时触发的主体标识是负责人 id", async () => {
    const result = await execute(options(makePlan([step("a")]), fakeTools({ a: value(1) }), { trigger: "schedule" }));
    assert.equal(result.trace.trigger, "schedule");
    assert.deepEqual(result.trace.principal, { kind: "owner", id: "u1" });
  });

  test("控制结构里的表达式出错：保留表达式自己的错误码与提示，位置是控制结构", async () => {
    const broken: ChoosePlan = {
      kind: "choose",
      branches: [{ test: () => { throw new ExprError("EXPR", "未登记的函数 foo", { hint: "换成已登记的函数" }); }, body: [] }],
      path: "flow/choose",
    };
    const result = await execute(options(makePlan([broken]), fakeTools({})));
    assert.equal(result.trace.status, "error");
    assert.deepEqual(result.trace.error, { code: "EXPR", message: "未登记的函数 foo", hint: "换成已登记的函数", path: "flow/choose" });
  });
});

// ───────────── 取消 ─────────────

describe("取消", () => {
  test("取消信号到达：在跑的步骤收到中止，不再启动新步骤，状态为 cancelled，事件以 run.end 收尾", async () => {
    const controller = new AbortController();
    const counts = { started: 0, aborted: 0 };
    const plan = makePlan([step("a", [], { timeoutMs: 5_000 }), step("b", ["a"], { timeoutMs: 5_000 }), step("c", ["b"], { timeoutMs: 5_000 })]);
    const tools = fakeTools({ a: waiting(counts), b: waiting(counts), c: waiting(counts) });
    const log = collector();
    const timer = setTimeout(() => controller.abort(), 30);
    const startedAt = Date.now();
    const result = await execute(options(plan, tools, { signal: controller.signal, onEvent: log.onEvent }));
    clearTimeout(timer);
    assert.ok(Date.now() - startedAt < 2_000, "运行在一个步骤超时之内停止，不等 5 秒的步骤时限");
    assert.equal(counts.started, 1);
    assert.equal(counts.aborted, 1);
    assert.equal(result.trace.status, "cancelled");
    assert.equal(result.trace.error, undefined);
    assert.deepEqual(ran(result), ["a"], "后面的步骤不再启动");
    assert.equal(result.stepMeta.a?.status, "failed");
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(timeline(log.events), ["run.start", "a.start", "a.end", "run.end"]);
    assert.equal(ofType(log.events, "run.end")[0]?.status, "cancelled");
  });

  test("事先已中止的信号：只有 run.start 与 run.end，不调用任何工具", async () => {
    const controller = new AbortController();
    controller.abort();
    const log = collector();
    const tools = fakeTools({ a: value(1) });
    const result = await execute(options(makePlan([step("a")]), tools, { signal: controller.signal, onEvent: log.onEvent }));
    assert.deepEqual(timeline(log.events), ["run.start", "run.end"]);
    assert.equal(result.trace.status, "cancelled");
    assert.deepEqual(ran(result), []);
    assert.deepEqual(tools.calls, []);
  });

  test("被取消的步骤不算自己的失败：不发 step.error，也不走失败策略", async () => {
    const controller = new AbortController();
    const counts = { started: 0, aborted: 0 };
    const log = collector();
    const tools = fakeTools({ wait: waiting(counts) });
    const timer = setTimeout(() => controller.abort(), 20);
    const result = await execute(options(makePlan([step("wait", [], { onError: "skip", timeoutMs: 5_000 })]), tools, { signal: controller.signal, onEvent: log.onEvent }));
    clearTimeout(timer);
    assert.equal(result.trace.status, "cancelled", "取消就是取消，不会因为失败策略是 skip 而变成 ok");
    assert.equal(result.stepMeta.wait?.status, "failed");
    assert.equal(ofType(log.events, "step.error").length, 0);
  });
});

// ───────────── 子协议调用 ─────────────

describe("子协议调用", () => {
  const child = makePlan([step("inner")], {}, [{ name: "double", from: "inner", as: "inline" }]);
  const callChild: Behavior = async (call) => ({ products: { out: await call.rt.callProtocol({ id: "child", version: 2, args: { n: 10 } }) } });

  test("用同一个执行器递归执行：主体沿用、触发方式不变、深度加一，返回它的输出值", async () => {
    const seen: unknown[] = [];
    const tools = fakeTools({
      call: callChild,
      inner: (call) => {
        seen.push({ inputs: call.inputs, principal: call.rt.principal, trigger: call.rt.trigger, runId: call.rt.runId, requestId: call.rt.requestId });
        return { products: { out: (call.inputs.n as number) * 2 } };
      },
    });
    const lookups: unknown[] = [];
    const lookup: ExecOptions["lookupProtocol"] = (ref) => {
      lookups.push(ref);
      return ref.id === "child" ? child : undefined;
    };
    const plan = makePlan([step("call")]);
    const result = await execute(options(plan, tools, { principal: caller, requestId: "req-1", lookupProtocol: lookup }));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(lookups, [{ id: "child", version: 2, alias: undefined }]);
    assert.deepEqual(seen, [{ inputs: { n: 10 }, principal: caller, trigger: "api", runId: "run-1/1", requestId: "req-1" }]);
    assert.equal(callFor(tools, "call").node, plan.nodes[0]);
  });

  test("子协议失败时本步骤失败：错误码、说明、提示沿用，位置是本步骤，细节里带子运行", async () => {
    let caught: unknown;
    const tools = fakeTools({
      call: async (call) => {
        try {
          await call.rt.callProtocol({ id: "child", args: {} });
        } catch (error) {
          caught = error;
        }
        return { products: { out: null } };
      },
      inner: failing(new DspError({ code: "FORBIDDEN", message: "无权读取", hint: "申请权限" })),
    });
    const result = await execute(options(makePlan([step("call")]), tools, { lookupProtocol: () => child }));
    assert.equal(result.trace.status, "ok", "工具自己接住了错误，运行照常");
    assert.ok(caught instanceof DspError);
    assert.equal(caught.code, "FORBIDDEN");
    assert.equal(caught.message, "无权读取");
    assert.equal(caught.hint, "申请权限");
    assert.equal(caught.stepId, "call");
    assert.equal(caught.path, "flow/step[@id='call']");
    assert.deepEqual(caught.detail, { protocolId: "p", runId: "run-1/1", stepId: "inner" });
  });

  test("没有 lookupProtocol 时报 TOOL：子协议调用未启用", async () => {
    const result = await execute(options(makePlan([step("call")]), fakeTools({ call: callChild })));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "TOOL");
    assert.equal(result.trace.error?.stepId, "call");
    assert.match(result.trace.error?.message ?? "", /子协议调用未启用/);
  });

  test("找不到被调协议时报 NOT_FOUND", async () => {
    const result = await execute(options(makePlan([step("call")]), fakeTools({ call: callChild }), { lookupProtocol: () => undefined }));
    assert.equal(result.trace.error?.code, "NOT_FOUND");
    assert.equal(result.trace.error?.stepId, "call");
    assert.match(result.trace.error?.hint ?? "", /alias="stable"/);
    assert.match(result.trace.error?.hint ?? "", /version="1"/);
    // 写错的 alias（把 alias 当成本地名字）：提示点明不是已登记别名
    const wrongAlias: Behavior = async (call) => ({ products: { out: await call.rt.callProtocol({ id: "sales.customer.roster", alias: "rosterCall", args: {} }) } });
    const aliased = await execute(options(makePlan([step("call")]), fakeTools({ call: wrongAlias }), { lookupProtocol: () => undefined }));
    assert.match(aliased.trace.error?.message ?? "", /被调协议 "sales.customer.roster" 没有可用的版本/);
    assert.match(aliased.trace.error?.hint ?? "", /alias="rosterCall" 不是已登记别名/);
  });

  test("子协议运行结束时回调 onProtocolRun：成败都调、带运行号与深度；回调出错不影响运行；调试模式不回调", async () => {
    const seen: Array<{ protocolId: string; runId: string; parentRunId: string; depth: number; status: string }> = [];
    const onProtocolRun: ExecOptions["onProtocolRun"] = (info) => {
      seen.push({ protocolId: info.plan.protocolId, runId: info.runId, parentRunId: info.parentRunId, depth: info.depth, status: info.result.trace.status });
      throw new Error("回调出错");
    };
    const passing = fakeTools({ call: callChild, inner: (call) => ({ products: { out: call.inputs.n } }) });
    const okRun = await execute(options(makePlan([step("call")]), passing, { lookupProtocol: () => child, onProtocolRun }));
    assert.equal(okRun.trace.status, "ok", "回调抛错不能拖垮运行");
    assert.deepEqual(seen, [{ protocolId: "p", runId: "run-1/1", parentRunId: "run-1", depth: 1, status: "ok" }]);

    seen.length = 0;
    const failingTools = fakeTools({ call: callChild, inner: failing(new DspError({ code: "FORBIDDEN", message: "无权读取" })) });
    const failed = await execute(options(makePlan([step("call")]), failingTools, { lookupProtocol: () => child, onProtocolRun }));
    assert.equal(failed.trace.status, "error");
    assert.deepEqual(seen.map((item) => [item.runId, item.depth, item.status]), [["run-1/1", 1, "error"]]);

    seen.length = 0;
    await execute(options(makePlan([step("call")]), passing, { lookupProtocol: () => child, onProtocolRun, debug: true }));
    assert.deepEqual(seen, [], "调试运行不记调用，也就不回调");
  });

  test("深度：根运行为 0，最多再调三层；第四层报 SEMANTIC 并逐层传回", async () => {
    // 每一层的计划只有一步：调用下一层。c 是最后一层，不再往下调。
    const plans = new Map<string, Plan>();
    const lookups: string[] = [];
    const lookup = (ref: { id: string }): Plan | undefined => {
      lookups.push(ref.id);
      return plans.get(ref.id);
    };
    const callNext: Behavior = async (call) => {
      const body = call.node.body;
      return { products: { out: await call.rt.callProtocol({ ...(body.kind === "protocol" ? body.call : { id: "x" }), args: {} }) } };
    };
    for (const [id, next] of [["root", "a"], ["a", "b"], ["b", "c"]] as const) {
      plans.set(id, makePlan([step("call", [], { body: { kind: "protocol", call: { id: next }, renderArgs: () => ({}) } })]));
    }
    plans.set("c", makePlan([step("call", [], { body: { kind: "protocol", call: { id: "d" }, renderArgs: () => ({}) } })]));
    const rootPlan = (): Plan => {
      const plan = plans.get("root");
      assert.ok(plan !== undefined);
      return plan;
    };
    const tools = fakeTools({ call: callNext });
    const tooDeep = await execute(options(rootPlan(), tools, { lookupProtocol: lookup }));
    assert.equal(tooDeep.trace.status, "error");
    assert.equal(tooDeep.trace.error?.code, "SEMANTIC");
    assert.equal(tooDeep.trace.error?.stepId, "call");
    assert.match(tooDeep.trace.error?.message ?? "", /深度/);
    assert.deepEqual(lookups, ["a", "b", "c"], "第四层在查计划之前就被拦下");

    // 把最后一层换成不再往下调的普通步骤：三层调用链正好允许。
    lookups.length = 0;
    plans.set("c", makePlan([step("call")]));
    const justRight = await execute(options(rootPlan(), fakeTools({ call: (call) => (call.node.body.kind === "protocol" ? callNext(call) : { products: { out: "leaf" } }) }), { lookupProtocol: lookup }));
    assert.equal(justRight.trace.status, "ok");
    assert.deepEqual(lookups, ["a", "b", "c"]);
    assert.equal(justRight.trace.principal.kind, "owner");

    // 被调用时的深度也可以由调用方直接给出。
    const declared = await execute(options(makePlan([step("call")]), fakeTools({ call: callChild }), { depth: 3, lookupProtocol: () => child }));
    assert.equal(declared.trace.error?.code, "SEMANTIC");
  });
});
