// 执行引擎的控制结构：choose、parallel、forEach、repeat；循环体内的步骤每轮重新执行，循环外产物是数组。
// 全部用假工具：按步骤名安排结果、时延与错误，不依赖真实的工具模块。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows } from "../src/core/table.ts";
import type { Table } from "../src/core/table.ts";
import type { Principal, StepMeta } from "../src/core/types.ts";
import type { ExecOptions, ExecResult, ExpressionRuntime, Tool, ToolCall, ToolLookup, ToolResult } from "../src/engine/index.ts";
import { execute } from "../src/engine/index.ts";
import { planSteps } from "../src/protocol/plan.ts";
import type {
  ChoosePlan,
  ForEachPlan,
  ParallelPlan,
  Plan,
  PlanNode,
  PlanStep,
  ProductPlan,
  ProtocolFacts,
  RepeatPlan,
  ResolvedPolicies,
} from "../src/protocol/plan.ts";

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
function makePlan(nodes: PlanNode[], policies: Partial<ResolvedPolicies> = {}): Plan {
  return {
    protocolId: "p",
    inputs: [],
    nodes,
    outputs: [],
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

const choose = (branches: Array<[string, PlanNode[]]>, otherwise?: PlanNode[]): ChoosePlan => ({
  kind: "choose",
  branches: branches.map(([test, body]) => ({ test: expression.compile(test), body })),
  ...(otherwise === undefined ? {} : { otherwise }),
  path: "flow/choose",
});

const parallel = (branches: PlanNode[][]): ParallelPlan => ({
  kind: "parallel",
  branches: branches.map((body, index) => ({ name: `branch${String(index + 1)}`, body })),
  path: "flow/parallel",
});

const forEach = (over: string, body: PlanNode[], extra: Partial<ForEachPlan> = {}): ForEachPlan => ({
  kind: "forEach",
  over: expression.compile(over),
  maxIterations: 100,
  concurrency: 1,
  body,
  path: "flow/forEach",
  ...extra,
});

const repeat = (until: string, body: PlanNode[], extra: Partial<RepeatPlan> = {}): RepeatPlan => ({
  kind: "repeat",
  until: expression.compile(until),
  maxIterations: 100,
  body,
  path: "flow/repeat",
  ...extra,
});

type Behavior = (call: ToolCall) => ToolResult | Promise<ToolResult>;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 返回固定产物。 */
const value =
  (out: unknown): Behavior =>
  () => ({ products: { out } });

/** 延迟 ms 后返回固定产物；track 用来统计同时在跑的步骤数。 */
function slow(ms: number, out: unknown, track: Tracker): Behavior {
  return async () => {
    track.enter();
    await sleep(ms);
    track.leave();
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

/** 取某个步骤收到的工具调用：stepsFor("x", 0) 是它第 index 次被调用（循环里会多次调用）。 */
function callFor(tools: FakeTools, stepId: string, index = 0): ToolCall {
  const call = tools.calls.filter((item) => item.stepId === stepId)[index];
  assert.ok(call !== undefined, `步骤 ${stepId} 应被调用至少 ${String(index + 1)} 次`);
  return call;
}

const owner: Principal = { kind: "owner", ownerId: "u1" };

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

const table = (rows: Record<string, unknown>[]): Table => tableFromRows(rows);
const TABLE: ProductPlan[] = [{ name: "out", type: "table" }];
/** 三行的表格，每次调用造一张新的。 */
const threeRows = (): Table => table([{ id: 10 }, { id: 20 }, { id: 30 }]);
const ran = (result: ExecResult): string[] => Object.keys(result.stepMeta);

// ───────────── choose ─────────────

describe("choose", () => {
  const script = { a: value("A"), b: value("B"), c: value("C") };
  const plan = choose(
    [
      ["inputs.goA", [step("a")]],
      ["inputs.goB", [step("b")]],
    ],
    [step("c")],
  );
  const run = (inputs: Record<string, unknown>): Promise<ExecResult> => execute(options(makePlan([plan]), fakeTools(script), { inputs }));

  test("按顺序取第一个 test 为真的分支，只执行那个分支", async () => {
    assert.deepEqual(ran(await run({ goA: false, goB: true })), ["b"]);
    // 第一个分支为真就不再看后面的分支，也不走 otherwise。
    assert.deepEqual(ran(await run({ goA: true, goB: true })), ["a"]);
  });

  test("都没有为真时走 otherwise；没有 otherwise 时什么都不执行", async () => {
    assert.deepEqual(ran(await run({ goA: false, goB: false })), ["c"]);
    const result = await execute(options(makePlan([choose([["false", [step("x")]]])]), fakeTools({ x: value(1) })));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(ran(result), []);
  });

  test("为真的判断：空值、false、零（含十进制零）、空串为假，其余为真", async () => {
    const cases: Array<[unknown, boolean]> = [
      [null, false],
      [undefined, false],
      [false, false],
      [0, false],
      ["", false],
      ["x", true],
      [1, true],
      [{}, true],
      [{ isZero: () => true }, false],
      [{ toNumber: () => 0 }, false],
      [{ isZero: () => false }, true],
    ];
    for (const [flag, expected] of cases) {
      const tools = fakeTools({ yes: value(1) });
      const result = await execute(options(makePlan([choose([["inputs.flag", [step("yes")]]])]), tools, { inputs: { flag } }));
      assert.equal(ran(result).includes("yes"), expected, `inputs.flag 为 ${JSON.stringify(flag) ?? String(flag)} 时应${expected ? "为真" : "为假"}`);
    }
  });

  test("test 在到达时求值，能读到前面步骤的产物", async () => {
    const tools = fakeTools({ flag: value(true), yes: value(1), no: value(2) });
    const result = await execute(options(makePlan([step("flag"), choose([["flag", [step("yes")]]], [step("no")])]), tools));
    assert.deepEqual(ran(result), ["flag", "yes"]);
  });

  test("互斥分支里的同名步骤：产物库里只有被执行到的那个", async () => {
    const plan = makePlan([
      choose(
        [
          ["inputs.left", [step("pick", [], { path: "flow/choose/when[1]/step[@id='pick']" })]],
          ["true", [step("pick", [], { path: "flow/choose/when[2]/step[@id='pick']" })]],
        ],
      ),
      step("use", ["pick"]),
    ]);
    const tools = fakeTools({
      pick: (call) => ({ products: { out: call.node.path.includes("when[2]") ? "right" : "left" } }),
      use: value(0),
    });
    const right = await execute(options(plan, tools, { inputs: { left: false } }));
    assert.equal(right.trace.status, "ok");
    assert.equal(callFor(tools, "use").bindings.pick, "right");
    assert.equal(tools.calls.filter((call) => call.stepId === "pick").length, 1);
  });
});

// ───────────── parallel ─────────────

describe("parallel", () => {
  test("分支并发执行，全部成功后继续；之后的步骤能读到各分支的产物", async () => {
    const track = tracker();
    const plan = makePlan([parallel([[step("left")], [step("right")]]), step("join", ["left", "right"])]);
    const tools = fakeTools({ left: slow(60, "L", track), right: slow(60, "R", track), join: value(0) });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.equal(track.max, 2, "两个分支同时在跑");
    assert.deepEqual(callFor(tools, "join").bindings, { left: "L", right: "R" });
  });

  test("并发上限对整次运行生效：各分支里的步骤共用名额", async () => {
    const track = tracker();
    const plan = makePlan([parallel([[step("a"), step("b")], [step("c"), step("d")]])], { maxConcurrency: 1 });
    const behavior = slow(10, 1, track);
    const result = await execute(options(plan, fakeTools({ a: behavior, b: behavior, c: behavior, d: behavior })));
    assert.equal(result.trace.status, "ok");
    // 分支的产物按分支顺序写回，运行信息里也是这个顺序。
    assert.deepEqual(ran(result), ["a", "b", "c", "d"]);
    assert.equal(track.max, 1);
  });
});

// ───────────── forEach ─────────────

describe("forEach", () => {
  test("对表格的每一行执行循环体：当前项是 item、序号是 i；循环外产物是数组", async () => {
    const plan = makePlan([step("src", [], { outs: TABLE }), forEach("src", [step("echo", ["src"])]), step("after", ["echo"])]);
    const tools = fakeTools({
      src: value(threeRows()),
      echo: (call) => ({ products: { out: { item: (call.scope.item as { id: number }).id, i: call.scope.i } } }),
      after: value(0),
    });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.echo, [
      { item: 10, i: 0 },
      { item: 20, i: 1 },
      { item: 30, i: 2 },
    ]);
    // 循环体里仍能读到外层的产物（表格在作用域里是行数组，在绑定里是 Table）；自己的产物不在自己的作用域里。
    const second = callFor(tools, "echo", 1);
    assert.deepEqual(second.scope.src, [{ id: 10 }, { id: 20 }, { id: 30 }]);
    assert.equal(second.scope.echo, undefined);
    assert.deepEqual((second.bindings.src as Table).rows, [{ id: 10 }, { id: 20 }, { id: 30 }]);
    // 循环里的步骤只有一条运行信息，是各轮的合计：尝试次数是各轮之和。
    assertMeta(result.stepMeta.echo, { status: "ok", rows: null, truncated: false, attempts: 3 });
    assert.equal(tools.calls.filter((call) => call.stepId === "echo").length, 3);
  });

  test("over 是列表时逐项执行", async () => {
    const plan = makePlan([forEach("inputs.names", [step("hello")]), step("after", ["hello"])]);
    const tools = fakeTools({ hello: (call) => ({ products: { out: `hi ${String(call.scope.item)}` } }), after: value(0) });
    const result = await execute(options(plan, tools, { inputs: { names: ["ann", "bob"] } }));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.hello, ["hi ann", "hi bob"]);
  });

  test("并发度取节点的 concurrency 与运行上限的较小者", async () => {
    const track = tracker();
    const run = async (concurrency: number, maxConcurrency: number): Promise<void> => {
      track.max = 0;
      const plan = makePlan([step("src", [], { outs: TABLE }), forEach("src", [step("work")], { concurrency })], { maxConcurrency });
      await execute(options(plan, fakeTools({ src: value(threeRows()), work: slow(25, 1, track) })));
    };
    await run(4, 2);
    assert.equal(track.max, 2, "运行上限是 2");
    await run(1, 8);
    assert.equal(track.max, 1, "节点声明是 1");
    await run(3, 8);
    assert.equal(track.max, 3, "两者都够时按节点的声明");
  });

  test("项数超过 maxIterations 报 LIMIT，循环体不执行", async () => {
    const plan = makePlan([step("src", [], { outs: TABLE }), forEach("src", [step("work")], { maxIterations: 2 })]);
    const tools = fakeTools({ src: value(threeRows()), work: value(0) });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "LIMIT");
    assert.equal(result.trace.error?.path, "flow/forEach");
    assert.match(result.trace.error?.message ?? "", /项数 3 超过最大次数 2/);
    assert.equal(result.stepMeta.work, undefined);
  });

  test("空循环：循环体不执行，循环外产物是空数组，依赖它的步骤照常进行", async () => {
    const plan = makePlan([forEach("inputs.names", [step("work")]), step("after", ["work"])]);
    const tools = fakeTools({ work: value(1), after: value(0) });
    const empty = await execute(options(plan, tools, { inputs: { names: [] } }));
    assert.equal(empty.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.work, []);
    assert.deepEqual(ran(empty), ["after"]);
    const missing = await execute(options(plan, fakeTools({ work: value(1), after: value(0) })));
    assert.deepEqual(ran(missing), ["after"]);
  });

  test("over 求值不是表格或列表时报 SEMANTIC", async () => {
    const plan = makePlan([forEach("inputs.count", [step("work")])]);
    const result = await execute(options(plan, fakeTools({ work: value(1) }), { inputs: { count: 5 } }));
    assert.equal(result.trace.error?.code, "SEMANTIC");
    assert.equal(result.trace.error?.path, "flow/forEach");
    assert.match(result.trace.error?.message ?? "", /over/);
  });

  test("被跳过的轮次在数组里对应 null", async () => {
    const plan = makePlan([step("src", [], { outs: TABLE }), forEach("src", [step("work", [], { onError: "skip" })]), step("after", ["work"])]);
    const tools = fakeTools({
      src: value(threeRows()),
      work: (call) => {
        if (call.scope.i === 1) throw new DspError({ code: "TOOL", message: "第 1 项失败" });
        return { products: { out: `item${String(call.scope.i)}` } };
      },
      after: value(0),
    });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.work, ["item0", null, "item2"]);
    assertMeta(result.stepMeta.work, { status: "skipped", rows: null, truncated: false, attempts: 3 });
  });

  test("嵌套循环：外层循环的产物是数组的数组", async () => {
    const twoRows = table([{ id: 1 }, { id: 2 }]);
    const plan = makePlan([step("src", [], { outs: TABLE }), forEach("src", [forEach("inputs.tags", [step("tag")])]), step("after", ["tag"])]);
    const tools = fakeTools({
      src: value(twoRows),
      tag: (call) => ({ products: { out: `${String(call.scope.i)}:${String(call.scope.item)}` } }),
      after: value(0),
    });
    const result = await execute(options(plan, tools, { inputs: { tags: ["x", "y"] } }));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.tag, [
      ["0:x", "1:y"],
      ["0:x", "1:y"],
    ]);
  });

  test("声明在循环之前的步骤可以依赖循环累积的产物", async () => {
    const plan = makePlan([step("early", ["batch"]), step("src", [], { outs: TABLE }), forEach("src", [step("batch")])]);
    const tools = fakeTools({ early: value(0), src: value(threeRows()), batch: (call) => ({ products: { out: call.scope.i } }) });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "early").bindings.batch, [0, 1, 2]);
    assert.deepEqual(tools.calls.map((call) => call.stepId), ["src", "batch", "batch", "batch", "early"]);
  });
});

// ───────────── repeat ─────────────

describe("repeat", () => {
  test("逐轮执行直到 until 为真：轮次 i 从 0 开始，循环外产物是数组，运行信息是各轮合计", async () => {
    const tools = fakeTools({
      tick: (call) => ({ products: { out: { i: call.scope.i as number, done: (call.scope.i as number) >= 2 } } }),
      after: value(0),
    });
    const result = await execute(options(makePlan([repeat("tick.done", [step("tick")]), step("after", ["tick"])]), tools));
    assert.equal(result.trace.status, "ok");
    assert.deepEqual(callFor(tools, "after").bindings.tick, [
      { i: 0, done: false },
      { i: 1, done: false },
      { i: 2, done: true },
    ]);
    assertMeta(result.stepMeta.tick, { status: "ok", rows: null, truncated: false, attempts: 3 });
    // 先执行一轮再判断 until：第一轮就为真时只执行一轮。
    const once = await execute(options(makePlan([repeat("tick.done", [step("tick")])]), fakeTools({ tick: () => ({ products: { out: { done: true } } }) })));
    assert.equal(once.stepMeta.tick?.attempts, 1);
  });

  test("轮数超过 maxIterations 仍不为真时报 LIMIT", async () => {
    const tools = fakeTools({ tick: () => ({ products: { out: { done: false } } }) });
    const result = await execute(options(makePlan([repeat("tick.done", [step("tick")], { maxIterations: 3 })]), tools));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "LIMIT");
    assert.equal(result.trace.error?.path, "flow/repeat");
    assert.match(result.trace.error?.message ?? "", /执行了 3 轮/);
    assert.equal(tools.calls.length, 3, "只执行 maxIterations 轮");
  });
});
