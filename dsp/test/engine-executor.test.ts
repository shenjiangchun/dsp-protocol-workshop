// 执行引擎：调度（并发、依赖、启动顺序）、表达式作用域、绑定与 resolve、输出解析。
// 全部用假工具：按步骤名安排结果、时延与错误，不依赖真实的工具模块。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows } from "../src/core/table.ts";
import type { Table } from "../src/core/table.ts";
import type { Principal, StepMeta } from "../src/core/types.ts";
import type { ExecOptions, ExpressionRuntime, RunEvent, Tool, ToolCall, ToolLookup, ToolResult } from "../src/engine/index.ts";
import { execute } from "../src/engine/index.ts";
import { planSteps } from "../src/protocol/plan.ts";
import type { OutputPlan, Plan, PlanNode, PlanStep, ProtocolFacts, ResolvedPolicies } from "../src/protocol/plan.ts";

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
  risk: "low",
  usesScript: false,
  usesSecretCred: false,
  usesCallerCred: false,
  usesLlm: false,
  hasWrite: false,
  anonymous: false,
  dependsOnCaller: false,
  nondeterministic: false,
  mcpEligible: true,
  mcpIneligibleReasons: [],
  activation: "self",
  activationReasons: [],
  warnings: [],
};

/** 造一个计划：默认策略可用 policies 覆盖，stepIndex 由 nodes 推出。 */
function makePlan(nodes: PlanNode[], policies: Partial<ResolvedPolicies> = {}, outputs: OutputPlan[] = []): Plan {
  return {
    protocolId: "p",
    inputs: [],
    nodes,
    outputs,
    expose: [],
    tests: [],
    policies: {
      timeoutMs: 60_000,
      maxRows: 10_000,
      maxDbCalls: 8,
      maxHttpCalls: 16,
      maxNodes: 40,
      maxConcurrency: 8,
      masking: "inherit",
      onSemanticChange: "flag",
      tz: "Asia/Shanghai",
      ...policies,
    },
    facts: FACTS,
    stepIndex: Object.fromEntries(planSteps(nodes).map((item) => [item.id, item])),
  };
}

/** 造一个步骤：工具是 fake，默认声明一个 JSON 产物 out。 */
function step(id: string, from: string[] = [], extra: Partial<PlanStep> = {}): PlanStep {
  return {
    kind: "step",
    id,
    tool: "fake",
    from,
    path: `flow/step[@id='${id}']`,
    retry: 0,
    retryOn: [],
    onError: "abort",
    ins: [],
    outs: [{ name: "out", type: "json" }],
    body: { kind: "expr", expr: () => null },
    ...extra,
  };
}

type Behavior = (call: ToolCall) => ToolResult | Promise<ToolResult>;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 返回固定产物；truncated 为真时带上截断标记。 */
const value =
  (out: unknown, truncated = false): Behavior =>
  () =>
    ({ products: { out }, ...(truncated ? { truncated: true } : {}) });

/** 延迟 ms 后返回固定产物；track 用来统计同时在跑的步骤数。 */
function slow(ms: number, out: unknown = "ok", track?: Tracker): Behavior {
  return async () => {
    track?.enter();
    await sleep(ms);
    track?.leave();
    return { products: { out } };
  };
}

/** 抛出给定错误。 */
const failing =
  (error: unknown): Behavior =>
  () => {
    throw error;
  };

interface Tracker {
  max: number;
  enter(): void;
  leave(): void;
}

/** 统计同时在跑的步骤数的峰值。 */
function tracker(): Tracker {
  let current = 0;
  const track: Tracker = {
    max: 0,
    enter() {
      current++;
      track.max = Math.max(track.max, current);
    },
    leave() {
      current--;
    },
  };
  return track;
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
const caller: Principal = {
  kind: "caller",
  caller: { id: "u9", roles: ["analyst"], isAdmin: false, credentials: { cookie: "SECRET-COOKIE-VALUE" } },
};

function options(plan: Plan, tools: ToolLookup, extra: Partial<ExecOptions> = {}): ExecOptions {
  return { plan, tools, expression, ports: {}, inputs: {}, principal: owner, trigger: "api", runId: "run-1", ...extra };
}

/** 断言一条运行信息。耗时是真实计时，只断言它不小于 minElapsed；其余字段严格相等。 */
function assertMeta(meta: StepMeta | undefined, expected: Omit<StepMeta, "elapsedMs">, minElapsed = 0): void {
  assert.ok(meta !== undefined, "应有运行信息");
  const { elapsedMs, ...rest } = meta;
  assert.deepEqual(rest, expected);
  assert.ok(elapsedMs >= minElapsed, `耗时 ${String(elapsedMs)} 应不小于 ${String(minElapsed)}`);
}

// ───────────── 事件夹具 ─────────────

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

/**
 * 断言这些事件按给出的先后出现，中间夹着别的事件不管。
 * 引擎只保证相对顺序：没有依赖关系的步骤什么时候落定，不由调度决定。
 */
function assertOrder(events: readonly RunEvent[], ...marks: string[]): void {
  const seen = timeline(events);
  let cursor = -1;
  for (const mark of marks) {
    const at = seen.indexOf(mark, cursor + 1);
    assert.ok(at > cursor, `事件 ${mark} 应排在 ${seen[cursor] ?? "开头"} 之后；实际顺序：${seen.join(" → ")}`);
    cursor = at;
  }
}

const table = (rows: Record<string, unknown>[]): Table => tableFromRows(rows);

// ───────────── 调度 ─────────────

describe("调度", () => {
  test("互不依赖的步骤同时启动", async () => {
    const track = tracker();
    const log = collector();
    const plan = makePlan([step("a"), step("b"), step("c")]);
    const tools = fakeTools({ a: slow(60, 1, track), b: slow(60, 2, track), c: slow(60, 3, track) });
    const result = await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "ok");
    // 三个 step.start 都在任何 step.end 之前，同一时刻有三个步骤在跑。
    assert.deepEqual(timeline(log.events).slice(0, 4), ["run.start", "a.start", "b.start", "c.start"]);
    assert.equal(track.max, 3);
    assertMeta(result.stepMeta.c, { status: "ok", rows: null, truncated: false, attempts: 1 }, 40);
  });

  test("并发度不超过上限", async () => {
    const track = tracker();
    const plan = makePlan([step("a"), step("b"), step("c"), step("d")], { maxConcurrency: 2 });
    const behavior = slow(30, "ok", track);
    const result = await execute(options(plan, fakeTools({ a: behavior, b: behavior, c: behavior, d: behavior })));
    assert.equal(result.trace.status, "ok");
    assert.equal(track.max, 2);
    assert.equal(Object.keys(result.stepMeta).length, 4);
  });

  test("依赖的后启动：等上游出结果才开始，不等没有依赖关系的步骤", async () => {
    const plan = makePlan([step("a"), step("b"), step("c", ["a"])]);
    const tools = fakeTools({ a: slow(20, "a-value"), b: slow(300, "b-value"), c: value("c-value") });
    const log = collector();
    const result = await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "ok");
    const marks = timeline(log.events);
    assertOrder(log.events, "a.start", "a.end", "c.start", "c.end");
    assert.ok(marks.indexOf("c.start") < marks.indexOf("b.end"), `c 应在 b 结束前启动；实际顺序：${marks.join(" → ")}`);
    assert.equal(callFor(tools, "c").bindings.a, "a-value");
  });

  test("就绪的步骤按声明顺序启动", async () => {
    const plan = makePlan([step("first"), step("second"), step("third")], { maxConcurrency: 1 });
    const behavior = slow(15);
    const log = collector();
    const tools = fakeTools({ first: behavior, second: behavior, third: behavior });
    await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.deepEqual(
      ofType(log.events, "step.start").map((event) => event.stepId),
      ["first", "second", "third"],
    );
    // 并发上限是 1：前一个结束之后才启动下一个。
    assert.deepEqual(timeline(log.events), ["run.start", "first.start", "first.end", "second.start", "second.end", "third.start", "third.end", "run.end"]);
  });

  test("依赖声明在后面的步骤，等它出结果后再启动", async () => {
    const plan = makePlan([step("early", ["later"]), step("later")]);
    const tools = fakeTools({ later: value(1), early: value(2) });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(tools.calls.map((call) => call.stepId), ["later", "early"]);
    assert.equal(callFor(tools, "early").bindings.later, 1);
  });

  test("依赖在这条执行路径上没有结果的步骤报 SEMANTIC", async () => {
    const plan = makePlan([step("orphan", ["inputs.nope", "ghost"])]);
    const result = await execute(options(plan, fakeTools({ orphan: value(0) })));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "SEMANTIC");
    assert.equal(result.trace.error?.stepId, "orphan");
    assert.equal(result.trace.error?.path, "flow/step[@id='orphan']");
    assert.match(result.trace.error?.message ?? "", /"ghost"/);
    assert.doesNotMatch(result.trace.error?.message ?? "", /inputs\.nope/, "入参引用不算缺失");
  });
});

// ───────────── 作用域、绑定与 resolve ─────────────

describe("作用域、绑定与 resolve", () => {
  test("表达式作用域里有 inputs、依赖的产物（表格是行数组）、ins 的名字和 ctx", async () => {
    const orders = table([{ id: 1 }, { id: 2 }]);
    const plan = makePlan([
      step("orders", [], { outs: [{ name: "out", type: "table" }] }),
      step("total", ["orders", "inputs.months"], { ins: [{ name: "limit", from: "inputs.limit" }] }),
    ]);
    const tools = fakeTools({ orders: value(orders), total: value(0) });
    const fixed = new Date("2026-12-26T01:02:03.000Z");
    await execute(options(plan, tools, { inputs: { months: 6, limit: 100 }, principal: caller, requestId: "req-7", now: () => fixed }));
    const scope = callFor(tools, "total").scope;
    assert.deepEqual(scope.orders, [{ id: 1 }, { id: 2 }]);
    assert.deepEqual(scope.inputs, { months: 6, limit: 100 });
    assert.equal(scope.limit, 100);
    assert.equal(scope.total, undefined, "步骤自己的产物不在自己的作用域里");
    const ctx = scope.ctx as Record<string, unknown>;
    assert.equal(ctx.runId, "run-1");
    assert.equal(ctx.requestId, "req-7");
    assert.equal(ctx.tz, "Asia/Shanghai");
    assert.equal(ctx.now, "2026-12-26T01:02:03.000Z");
    // caller 只有 id、角色与是否管理员，没有凭据。
    assert.deepEqual(ctx.caller, { id: "u9", roles: ["analyst"], isAdmin: false });
    const meta = ctx.meta as (ref: string) => StepMeta | undefined;
    assert.equal(meta("orders")?.status, "ok");
    assert.equal(meta("orders")?.rows, 2);
    assert.equal(meta("orders.out")?.rows, 2);
    assert.equal(meta("missing"), undefined);
  });

  test("定时触发的主体在 ctx.caller 里是 null", async () => {
    const tools = fakeTools({ only: value(0) });
    await execute(options(makePlan([step("only")]), tools, { trigger: "schedule" }));
    assert.equal((callFor(tools, "only").scope.ctx as Record<string, unknown>).caller, null);
  });

  test("绑定按引用名的最后一段：base.items 绑定为 items，inputs.roster 绑定为 roster，ins 按 name", async () => {
    const items = table([{ a: 1 }]);
    const roster = table([{ b: 2 }]);
    const plan = makePlan([
      step("base", [], { outs: [{ name: "items", type: "table" }] }),
      step("use", ["base.items", "inputs.roster"], { ins: [{ name: "right", from: "base.items" }] }),
    ]);
    const tools = fakeTools({ base: () => ({ products: { items } }), use: value(0) });
    await execute(options(plan, tools, { inputs: { roster } }));
    const call = callFor(tools, "use");
    assert.deepEqual(Object.keys(call.bindings), ["items", "roster", "right"]);
    // 表格产物在绑定与 inputs 里是 Table 对象。
    assert.equal(call.bindings.items, items);
    assert.equal(call.bindings.roster, roster);
    assert.equal(call.bindings.right, items);
    assert.equal(call.inputs.roster, roster);
    assert.deepEqual(call.scope.base, [{ a: 1 }]);
  });

  test("resolve 按引用名取具名产物与截断标记，取不到返回 undefined", async () => {
    const items = table([{ a: 1 }]);
    const plan = makePlan([
      step("base", [], { outs: [{ name: "items", type: "table" }, { name: "count", type: "json" }] }),
      step("use", ["base.count"]),
    ]);
    const tools = fakeTools({ base: () => ({ products: { items, count: 7 }, truncated: true }), use: value(0) });
    const result = await execute(options(plan, tools, { inputs: { months: 6 } }));
    const call = callFor(tools, "use");
    assert.deepEqual(call.resolve("base.items"), { value: items, truncated: true });
    assert.deepEqual(call.resolve("base.count"), { value: 7, truncated: false });
    assert.deepEqual(call.resolve("inputs.months"), { value: 6, truncated: false });
    assert.equal(call.resolve("inputs.nope"), undefined);
    assert.equal(call.resolve("never.ran"), undefined);
    assert.equal(call.rt.isTruncated("base.items"), true);
    assert.equal(call.rt.isTruncated("base.count"), false);
    // 作用域里的根是“产物名 → 值”的对象（多个产物），表格产物给行数组。
    assert.deepEqual(call.scope.base, { items: [{ a: 1 }], count: 7 });
    assert.equal(result.stepMeta.base?.truncated, true);
    assert.equal(result.stepMeta.base?.rows, 1);
  });

  test("只有一个产物的步骤在作用域里是值本身；没声明 outs 时产物名固定为 out", async () => {
    const plan = makePlan([step("plain"), step("next", ["plain.out"]), step("bare", ["plain"])]);
    const tools = fakeTools({ plain: value("plain-value"), next: value(0), bare: value(0) });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.equal(callFor(tools, "next").bindings.out, "plain-value");
    assert.equal(callFor(tools, "next").scope.plain, "plain-value");
    assert.equal(callFor(tools, "bare").bindings.plain, "plain-value");
    assert.equal(callFor(tools, "bare").scope.plain, "plain-value");
  });

  test("Runtime.expr 按源码缓存；工具发出的事件按顺序送到回调；日志不进轨迹", async () => {
    const compiled: string[] = [];
    const counting: ExpressionRuntime = {
      compile: (source) => {
        compiled.push(source);
        return expression.compile(source);
      },
    };
    const log = collector();
    const tools = fakeTools({
      a: (call) => {
        assert.deepEqual([call.rt.expr("inputs.x")(call.scope), call.rt.expr("inputs.x")(call.scope)], [1, 1]);
        call.rt.emit({ type: "step.error", stepId: "a", tool: "fake", error: { code: "TOOL", message: "工具自己报的" }, at: 0 });
        call.rt.log("warn", "LOG-MARKER-9c1", { ms: 1200 });
        return { products: { out: 1 } };
      },
      b: (call) => ({ products: { out: call.rt.expr("inputs.x")(call.scope) } }),
    });
    const base = options(makePlan([step("a"), step("b", ["a"])]), tools);
    const result = await execute({ ...base, expression: counting, inputs: { x: 1 }, onEvent: log.onEvent });
    assert.deepEqual(compiled, ["inputs.x"], "同一段源码只编译一次");
    assert.deepEqual(timeline(log.events), ["run.start", "a.start", "a.error", "a.end", "b.start", "b.end", "run.end"]);
    assert.equal(result.stepMeta.a?.status, "ok", "工具自己发的事件不改变运行信息");
    assert.ok(!(JSON.stringify(result.trace) ?? "").includes("LOG-MARKER-9c1"), "日志不进轨迹");
  });

  test("未登记的工具报 TOOL，带步骤、路径与提示", async () => {
    const plan = makePlan([step("odd", [], { tool: "nope" })]);
    const result = await execute(options(plan, fakeTools({})));
    assert.equal(result.trace.status, "error");
    assert.deepEqual(result.trace.error, {
      code: "TOOL",
      message: '工具 "nope" 未登记',
      hint: "把 tool 写成已登记的工具名",
      stepId: "odd",
      path: "flow/step[@id='odd']",
    });
    assertMeta(result.stepMeta.odd, { status: "failed", rows: null, truncated: false, attempts: 1 });
  });

  test("工具抛的普通错误算 TOOL，带步骤与路径", async () => {
    const plan = makePlan([step("bad")]);
    const result = await execute(options(plan, fakeTools({ bad: failing(new Error("boom")) })));
    assert.equal(result.trace.error?.code, "TOOL");
    assert.equal(result.trace.error?.stepId, "bad");
    assert.equal(result.trace.error?.path, "flow/step[@id='bad']");
    assert.match(result.trace.error?.message ?? "", /boom/);
  });
});

// ───────────── 输出 ─────────────

describe("输出", () => {
  test("只含 plan.outputs 声明的输出，按 from 解析，类型与媒体类型取声明", async () => {
    const rows = table([{ a: 1 }]);
    const plan = makePlan(
      [
        step("rows", [], { outs: [{ name: "out", type: "table" }] }),
        step("note", [], { outs: [{ name: "message", type: "text", media: "text/plain" }] }),
        step("hidden"),
      ],
      {},
      [
        { name: "items", from: "rows", as: "inline" },
        { name: "text", from: "note.message", as: "content" },
      ],
    );
    const tools = fakeTools({ rows: value(rows), note: () => ({ products: { message: "hi" } }), hidden: value("x") });
    const result = await execute(options(plan, tools));
    assert.deepEqual(Object.keys(result.outputs), ["items", "text"]);
    assert.deepEqual(result.outputs.items, { name: "items", type: "table", value: rows });
    assert.deepEqual(result.outputs.text, { name: "text", type: "text", media: "text/plain", value: "hi" });
  });

  test("产物没有声明类型时按值的形状推断", async () => {
    const rows = table([{ a: 1 }]);
    const names = ["rows", "text", "file", "json"];
    const plan = makePlan(names.map((id) => step(id, [], { outs: [] })), {}, names.map((id) => ({ name: id, from: id, as: "inline" })));
    const tools = fakeTools({
      rows: value(rows),
      text: value("hi"),
      file: value({ handle: "h", name: "n", media: "m", size: 1 }),
      json: value({ k: [1] }),
    });
    const result = await execute(options(plan, tools));
    assert.deepEqual(
      Object.values(result.outputs).map((product) => product.type),
      ["table", "text", "file", "json"],
    );
  });

  test("运行失败或被取消时没有输出", async () => {
    const plan = makePlan([step("a")], {}, [{ name: "x", from: "a", as: "inline" }]);
    const failed = await execute(options(plan, fakeTools({ a: failing(new DspError({ code: "TOOL", message: "坏了" })) })));
    assert.deepEqual(failed.outputs, {});
    const controller = new AbortController();
    controller.abort();
    const cancelled = await execute(options(plan, fakeTools({ a: value(1) }), { signal: controller.signal }));
    assert.deepEqual(cancelled.outputs, {});
    assert.equal(cancelled.trace.status, "cancelled");
  });

  test("输出引用的产物不存在时报 NOT_FOUND", async () => {
    const plan = makePlan([step("a")], {}, [{ name: "x", from: "ghost", as: "inline" }]);
    const result = await execute(options(plan, fakeTools({ a: value(1) })));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "NOT_FOUND");
    assert.equal(result.trace.error?.path, "outputs/output[@name='x']");
    assert.match(result.trace.error?.message ?? "", /ghost/);
  });
});
