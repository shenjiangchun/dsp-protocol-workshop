// 执行引擎的上限：步骤超时与整次运行的总超时、重试、失败策略、内存核算、调用次数与节点数、buildLimits。
// 全部用假工具：按步骤名安排结果、时延与错误，不依赖真实的工具模块。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { tableFromRows } from "../src/core/table.ts";
import type { Table } from "../src/core/table.ts";
import { DEFAULT_LIMITS } from "../src/core/types.ts";
import type { Limits, Principal, StepMeta } from "../src/core/types.ts";
import type { ExecOptions, ExecResult, ExpressionRuntime, RunEvent, Tool, ToolCall, ToolLookup, ToolResult } from "../src/engine/index.ts";
import { FEWER_STEPS_HINT, PUSH_DOWN_HINT, buildLimits, execute } from "../src/engine/index.ts";
import { planSteps } from "../src/protocol/plan.ts";
import type { ForEachPlan, Plan, PlanNode, PlanStep, ProductPlan, ProtocolFacts, ResolvedPolicies } from "../src/protocol/plan.ts";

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
function makePlan(nodes: PlanNode[], policies: Partial<ResolvedPolicies> = {}): Plan {
  const defaults: ResolvedPolicies = {
    timeoutMs: 60_000, maxRows: 10_000, maxDbCalls: 8, maxHttpCalls: 16, maxNodes: 40, maxConcurrency: 8,
    masking: "inherit", onSemanticChange: "flag", tz: "Asia/Shanghai",
  };
  return {
    protocolId: "p", inputs: [], nodes, outputs: [], expose: [], tests: [],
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

/** 返回固定产物；truncated 为真时带上截断标记。 */
const value = (out: unknown, truncated = false): Behavior => () => ({ products: { out }, ...(truncated ? { truncated: true } : {}) });

/** 延迟 ms 后返回固定产物。 */
function slow(ms: number, out: unknown = "ok"): Behavior {
  return async () => {
    await sleep(ms);
    return { products: { out } };
  };
}

/** 抛出给定错误。 */
const failing = (error: unknown): Behavior => () => {
  throw error;
};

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

/** 断言这些事件按给出的先后出现，中间夹着别的事件不管。 */
function assertOrder(events: readonly RunEvent[], ...marks: string[]): void {
  const seen = timeline(events);
  let cursor = -1;
  for (const mark of marks) {
    const at = seen.indexOf(mark, cursor + 1);
    assert.ok(at > cursor, `事件 ${mark} 应排在 ${seen[cursor] ?? "开头"} 之后；实际顺序：${seen.join(" → ")}`);
    cursor = at;
  }
}

const TABLE: ProductPlan[] = [{ name: "out", type: "table" }];
/** n 行、只有 id 一列的表格，每次调用造一张新的。 */
const rows = (n: number): Table => tableFromRows(Array.from({ length: n }, (_, index) => ({ id: index })));

/** 跑一个计划，platform 是平台策略。 */
function run(nodes: PlanNode[], script: Record<string, Behavior>, platform: Partial<Limits> = {}, policies: Partial<ResolvedPolicies> = {}): Promise<ExecResult> {
  return execute(options(makePlan(nodes, policies), fakeTools(script), { platformLimits: platform }));
}

const boom = (): DspError => new DspError({ code: "TOOL", message: "数据源不可用", hint: "确认数据源在线" });

// ───────────── 超时 ─────────────

describe("超时", () => {
  test("步骤超时：工具不理会信号也按时抛 TIMEOUT，带步骤、路径与提示", async () => {
    const started = Date.now();
    const result = await execute(options(makePlan([step("slow", [], { timeoutMs: 30 })]), fakeTools({ slow: slow(300) })));
    assert.ok(Date.now() - started < 250, "运行在步骤超时后就结束，不等工具");
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "TIMEOUT");
    assert.equal(result.trace.error?.stepId, "slow");
    assert.equal(result.trace.error?.path, "flow/step[@id='slow']");
    assert.ok((result.trace.error?.hint ?? "") !== "", "超时错误带修复提示");
    assertMeta(result.stepMeta.slow, { status: "failed", rows: null, truncated: false, attempts: 1 });
  });

  test("步骤超时：工具通过 rt.signal 收到中止", async () => {
    let aborted = 0;
    const waiting: Behavior = (call) =>
      new Promise((_resolve, reject) => {
        call.rt.signal.addEventListener("abort", () => {
          aborted++;
          reject(new Error("aborted by signal"));
        });
      });
    const result = await execute(options(makePlan([step("wait", [], { timeoutMs: 30 })]), fakeTools({ wait: waiting })));
    assert.equal(aborted, 1);
    assert.equal(result.trace.error?.code, "TIMEOUT", "工具因中止抛出的普通错误按超时处理");
  });

  test("没声明 timeoutMs 时用运行上限；声明了就用声明的", async () => {
    const tools = (): FakeTools => fakeTools({ slow: slow(300) });
    const byLimit = await execute(options(makePlan([step("slow")], { timeoutMs: 30 }), tools()));
    assert.equal(byLimit.trace.error?.code, "TIMEOUT");
    assert.match(byLimit.trace.error?.message ?? "", /30 毫秒/);
    const byStep = await execute(options(makePlan([step("slow", [], { timeoutMs: 20 })], { timeoutMs: 5_000 }), tools()));
    assert.match(byStep.trace.error?.message ?? "", /20 毫秒/);
  });

  test("整次运行的总超时：状态为 cancelled、带 TIMEOUT，不再启动新步骤", async () => {
    // 40 毫秒一步、三步串行共 120 毫秒；总时限 100 毫秒，在第三步执行途中到点。
    const plan = makePlan([step("a"), step("b", ["a"]), step("c", ["b"])], { timeoutMs: 100 });
    const log = collector();
    const result = await execute(options(plan, fakeTools({ a: slow(40), b: slow(40), c: slow(40) }), { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "cancelled");
    assert.equal(result.trace.error?.code, "TIMEOUT");
    assert.match(result.trace.error?.message ?? "", /整次运行超过时限 100 毫秒/);
    assert.deepEqual(ran(result).slice(0, 2), ["a", "b"]);
    assert.notEqual(result.stepMeta.c?.status, "ok", "到点之后没有步骤再跑完");
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(timeline(log.events).slice(-1), ["run.end"]);
  });
});

// ───────────── 重试 ─────────────

describe("重试", () => {
  test("超时且 retryOn 含 timeout：前两次失败第三次成功，尝试 3 次", async () => {
    let attempts = 0;
    const plan = makePlan([step("flaky", [], { timeoutMs: 20, retry: 2, retryOn: ["timeout"] })]);
    const tools = fakeTools({
      flaky: async () => {
        attempts++;
        if (attempts < 3) await sleep(150);
        return { products: { out: "recovered" } };
      },
    });
    const log = collector();
    const result = await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "ok");
    assertMeta(result.stepMeta.flaky, { status: "ok", rows: null, truncated: false, attempts: 3 });
    // 每次尝试都发 step.start（带尝试次序），失败的尝试发 step.error，最后只有一个 step.end。
    assert.deepEqual(timeline(log.events), [
      "run.start", "flaky.start", "flaky.error", "flaky.start", "flaky.error", "flaky.start", "flaky.end", "run.end",
    ]);
    assert.deepEqual(
      ofType(log.events, "step.start").map((event) => event.attempt),
      [1, 2, 3],
    );
  });

  test("重试类别：工具在 detail.retryable 里声明的类别与 retryOn 有交集才重试", async () => {
    const error = new DspError({ code: "TOOL", message: "上游返回 503", detail: { retryable: ["5xx", "unavailable"] } });
    const attempt = async (retryOn: string[]): Promise<{ status: string; calls: number }> => {
      let calls = 0;
      const plan = makePlan([step("remote", [], { retry: 2, retryOn })]);
      const tools = fakeTools({
        remote: () => {
          calls++;
          if (calls === 1) throw error;
          return { products: { out: "ok" } };
        },
      });
      return { status: (await execute(options(plan, tools))).trace.status, calls };
    };
    assert.deepEqual(await attempt(["unavailable", "timeout"]), { status: "ok", calls: 2 });
    assert.deepEqual(await attempt(["timeout"]), { status: "error", calls: 1 });
  });

  test("默认不重试；次数用完则整次失败", async () => {
    let attempts = 0;
    const always: Behavior = () => {
      attempts++;
      throw new DspError({ code: "TIMEOUT", message: "timed out" });
    };
    assert.equal((await execute(options(makePlan([step("a")]), fakeTools({ a: always })))).stepMeta.a?.attempts, 1);
    attempts = 0;
    const plan = makePlan([step("b", [], { retry: 2, retryOn: ["timeout"] })]);
    const result = await execute(options(plan, fakeTools({ b: always })));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "TIMEOUT");
    assert.equal(result.stepMeta.b?.attempts, 3);
    assert.equal(attempts, 3);
  });
});

// ───────────── 失败策略 ─────────────

describe("失败策略", () => {
  test("abort：整次运行失败，依赖它的步骤不再执行", async () => {
    const plan = makePlan([step("a"), step("b", ["a"])]);
    const log = collector();
    const result = await execute(options(plan, fakeTools({ a: failing(boom()), b: value(1) }), { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "error");
    assert.deepEqual(result.trace.error, { code: "TOOL", message: "数据源不可用", hint: "确认数据源在线", stepId: "a", path: "flow/step[@id='a']" });
    assert.equal(result.stepMeta.b, undefined);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(timeline(log.events), ["run.start", "a.start", "a.error", "a.end", "run.end"]);
  });

  test("skip：产物置为 null，运行信息记为 skipped，事件照发，继续执行", async () => {
    const plan = makePlan([step("a", [], { onError: "skip" }), step("b", ["a"]), step("c")]);
    const tools = fakeTools({ a: failing(boom()), b: value(0), c: value(2) });
    const log = collector();
    const result = await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "ok");
    assert.equal(result.trace.error, undefined);
    assertMeta(result.stepMeta.a, { status: "skipped", rows: null, truncated: false, attempts: 1 });
    assert.deepEqual(callFor(tools, "b").bindings, { a: null });
    assert.equal(callFor(tools, "b").scope.a, null);
    assert.equal(result.stepMeta.c?.status, "ok");
    assertOrder(log.events, "a.start", "a.error", "a.end", "b.start", "b.end", "run.end");
    assert.equal(ofType(log.events, "step.end").find((event) => event.stepId === "a")?.meta.status, "skipped");
  });

  test("fallback：执行备用步骤，产物记在原步骤名下", async () => {
    const plan = makePlan([step("primary", [], { onError: "fallback", fallback: "backup" }), step("backup"), step("after", ["primary"])]);
    const tools = fakeTools({ primary: failing(boom()), backup: value("from-backup"), after: value(0) });
    const log = collector();
    const result = await execute(options(plan, tools, { onEvent: log.onEvent }));
    assert.equal(result.trace.status, "ok");
    assert.equal(result.stepMeta.primary?.status, "failed");
    assertMeta(result.stepMeta.backup, { status: "ok", rows: null, truncated: false, attempts: 1 });
    assert.equal(callFor(tools, "after").bindings.primary, "from-backup");
    assertOrder(log.events, "primary.start", "primary.error", "primary.end", "backup.start", "backup.end", "after.start", "run.end");
  });

  test("备用步骤仍失败则整次失败：它自己的重试照常生效，失败策略不再生效", async () => {
    const plan = makePlan([
      step("primary", [], { onError: "fallback", fallback: "backup" }),
      step("backup", [], { onError: "skip", retry: 2, retryOn: ["timeout"] }),
    ]);
    let tries = 0;
    const tools = fakeTools({
      primary: failing(boom()),
      backup: () => {
        tries++;
        throw new DspError({ code: "TIMEOUT", message: "备用也超时" });
      },
    });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "TIMEOUT");
    assert.equal(result.trace.error?.stepId, "backup");
    assert.equal(tries, 3);
  });

  test("原步骤成功时备用步骤不执行；备用步骤的产物不一致或不存在都报 SEMANTIC", async () => {
    const fine = await execute(options(makePlan([step("primary", [], { onError: "fallback", fallback: "backup" }), step("backup")]), fakeTools({ primary: value("ok"), backup: value("unused") })));
    assert.deepEqual(ran(fine), ["primary"]);
    const mismatch = makePlan([
      step("primary", [], { onError: "fallback", fallback: "backup" }),
      step("backup", [], { outs: [{ name: "other", type: "json" }] }),
    ]);
    const bad = await execute(options(mismatch, fakeTools({ primary: failing(boom()), backup: value(1) })));
    assert.equal(bad.trace.status, "error");
    assert.equal(bad.trace.error?.code, "SEMANTIC");
    assert.equal(bad.trace.error?.stepId, "primary");
    assert.match(bad.trace.error?.message ?? "", /不一致/);
    const ghost = await execute(options(makePlan([step("primary", [], { onError: "fallback", fallback: "ghost" })]), fakeTools({ primary: failing(boom()) })));
    assert.equal(ghost.trace.error?.code, "SEMANTIC");
    assert.match(ghost.trace.error?.message ?? "", /不存在/);
  });
});

// ───────────── 内存核算 ─────────────

describe("内存核算", () => {
  test("行数：单步超限与累计超限都报 LIMIT，附下推建议", async () => {
    const single = await run([step("big", [], { outs: TABLE })], { big: value(rows(6)) }, { maxRowsInMemory: 5 });
    assert.equal(single.trace.status, "error");
    assert.equal(single.trace.error?.code, "LIMIT");
    assert.equal(single.trace.error?.stepId, "big");
    assert.equal(single.trace.error?.hint, PUSH_DOWN_HINT);
    assert.match(single.trace.error?.message ?? "", /行数/);
    const summed = await run([step("x", [], { outs: TABLE }), step("y", [], { outs: TABLE })], { x: value(rows(3)), y: value(rows(3)) }, { maxRowsInMemory: 5 });
    assert.equal(summed.trace.error?.stepId, "y", "累计超限记在触发的那一步上");
    assert.equal(summed.stepMeta.x?.status, "ok");
  });

  test("截断的表不计入行数", async () => {
    const result = await run([step("t", [], { outs: TABLE })], { t: value(rows(6), true) }, { maxRowsInMemory: 5 });
    assert.equal(result.trace.status, "ok");
    assert.equal(result.stepMeta.t?.truncated, true);
  });

  test("单元格数：行数 × 列数", async () => {
    const wide = tableFromRows([{ a: 1, b: 2, c: 3 }, { a: 4, b: 5, c: 6 }]);
    const result = await run([step("wide", [], { outs: TABLE })], { wide: value(wide) }, { maxCells: 5 });
    assert.equal(result.trace.error?.code, "LIMIT");
    assert.equal(result.trace.error?.hint, PUSH_DOWN_HINT);
    assert.match(result.trace.error?.message ?? "", /单元格/);
  });

  test("字节数：字符串按 UTF-16 长度乘 2，数值 8，布尔 4，其余 16", async () => {
    const text = tableFromRows(Array.from({ length: 3 }, () => ({ a: "abcd" })));
    const bytes = await run([step("text", [], { outs: TABLE })], { text: value(text) }, { maxBytes: 20 });
    assert.match(bytes.trace.error?.message ?? "", /字节/);
    // { s: "ab", n: 1, b: true, o: null } 是 4 + 8 + 4 + 16 = 32 字节。
    const mixed = tableFromRows([{ s: "ab", n: 1, b: true, o: null }]);
    const script = { m: value(mixed) };
    assert.equal((await run([step("m", [], { outs: TABLE })], script, { maxBytes: 32 })).trace.status, "ok");
    assert.equal((await run([step("m", [], { outs: TABLE })], script, { maxBytes: 31 })).trace.status, "error");
  });

  test("同一个表格对象只记一次", async () => {
    const shared = rows(4);
    const result = await run([step("x", [], { outs: TABLE }), step("y", [], { outs: TABLE })], { x: value(shared), y: value(shared) }, { maxRowsInMemory: 5 });
    assert.equal(result.trace.status, "ok", "同一个表格对象是两个步骤的产物时，内存里只有一份");
  });

  test("工具抛的 LIMIT 原样抛出：不重试，也不走失败策略", async () => {
    let attempts = 0;
    const plan = makePlan([step("big", [], { retry: 3, retryOn: ["timeout", "5xx"], onError: "skip", fallback: "backup" }), step("backup")]);
    const tools = fakeTools({
      big: () => {
        attempts++;
        throw new DspError({ code: "LIMIT", message: "响应体超过 maxBytes", hint: "少取一点" });
      },
      backup: value(1),
    });
    const result = await execute(options(plan, tools));
    assert.equal(result.trace.status, "error");
    assert.deepEqual(result.trace.error, { code: "LIMIT", message: "响应体超过 maxBytes", hint: "少取一点", stepId: "big", path: "flow/step[@id='big']" });
    assert.equal(attempts, 1);
    assert.equal(result.stepMeta.backup, undefined);
    assertMeta(result.stepMeta.big, { status: "failed", rows: null, truncated: false, attempts: 1 });
  });
});

// ───────────── 调用次数与节点数 ─────────────

describe("调用次数与节点数", () => {
  test("数据源与出站调用：超过上限的那一次被拒绝，报 LIMIT 并建议减少步骤数", async () => {
    const calls = (db: number, http: number): Behavior => (call) => {
      for (let i = 0; i < db; i++) call.rt.countDbCall();
      for (let i = 0; i < http; i++) call.rt.countHttpCall();
      return { products: { out: db + http } };
    };
    const plan = makePlan([step("a"), step("b")], { maxDbCalls: 4, maxHttpCalls: 3 });
    const result = await execute(options(plan, fakeTools({ a: calls(2, 2), b: calls(2, 2) })));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "LIMIT");
    assert.equal(result.trace.error?.stepId, "b");
    assert.match(result.trace.error?.message ?? "", /出站调用次数/);
    assert.equal(result.trace.error?.hint, FEWER_STEPS_HINT);
    assert.equal(result.trace.dbCalls, 4);
    assert.equal(result.trace.httpCalls, 3, "被拒绝的那一次不计数");
  });

  test("步骤数超过 maxNodes 报 LIMIT，循环展开后的次数也算；没有循环时同样按步骤数计", async () => {
    const loop: ForEachPlan = {
      kind: "forEach", over: expression.compile("inputs.items"), maxIterations: 100, concurrency: 1,
      body: [step("one"), step("two")], path: "flow/forEach",
    };
    const tools = fakeTools({ one: value(1), two: value(2) });
    const result = await execute(options(makePlan([loop], { maxNodes: 4 }), tools, { inputs: { items: ["a", "b", "c"] } }));
    assert.equal(result.trace.status, "error");
    assert.equal(result.trace.error?.code, "LIMIT");
    assert.equal(result.trace.error?.stepId, "one", "第 5 个步骤被拒绝");
    assert.equal(result.trace.error?.hint, FEWER_STEPS_HINT);
    assert.match(result.trace.error?.message ?? "", /循环展开/);
    assert.equal(tools.calls.length, 4, "只执行了上限允许的 4 次");
    // 串行的两个步骤、上限 1：第二个被拒绝，它一次都没尝试过。
    const plain = await execute(options(makePlan([step("a"), step("b", ["a"])], { maxNodes: 1 }), fakeTools({ a: value(1), b: value(2) })));
    assert.equal(plain.trace.error?.stepId, "b");
    assert.equal(plain.stepMeta.a?.status, "ok");
    assertMeta(plain.stepMeta.b, { status: "failed", rows: null, truncated: false, attempts: 0 });
  });
});

// ───────────── buildLimits ─────────────

describe("buildLimits", () => {
  test("协议声明与平台策略、默认值逐项取更严者", () => {
    const plan = makePlan([], { timeoutMs: 5_000, maxRows: 500, maxDbCalls: 3, maxConcurrency: 2, maxNodes: 30 });
    assert.deepEqual(buildLimits(plan), { ...DEFAULT_LIMITS, timeoutMs: 5_000, maxRowsPerSource: 500, maxDbCalls: 3, maxConcurrency: 2, maxNodes: 30 });
    const platform = { timeoutMs: 1_000, maxNodes: 20, maxDbCalls: 9, maxRowsInMemory: 1_000 };
    const expected = { ...DEFAULT_LIMITS, timeoutMs: 1_000, maxRowsPerSource: 500, maxDbCalls: 3, maxConcurrency: 2, maxNodes: 20, maxRowsInMemory: 1_000 };
    assert.deepEqual(buildLimits(plan, platform), expected);
    assert.deepEqual(buildLimits(makePlan([])), { ...DEFAULT_LIMITS });
    assert.ok(Object.isFrozen(buildLimits(plan)));
  });

  test("协议声明比平台或默认值宽松时，以更严的为准", () => {
    const loose = makePlan([], { maxNodes: 10_000, maxConcurrency: 100, maxDbCalls: 999 });
    assert.equal(buildLimits(loose).maxNodes, DEFAULT_LIMITS.maxNodes);
    assert.equal(buildLimits(loose).maxConcurrency, DEFAULT_LIMITS.maxConcurrency);
    assert.equal(buildLimits(loose).maxDbCalls, DEFAULT_LIMITS.maxDbCalls);
  });

  test("计划的 maxRows 按单源行数处理；内存类的上限只来自平台与默认值", () => {
    const plan = makePlan([], { maxRows: 200 });
    assert.equal(buildLimits(plan).maxRowsPerSource, 200);
    assert.equal(buildLimits(plan, { maxRowsPerSource: 100 }).maxRowsPerSource, 100);
    assert.equal(buildLimits(plan, { maxRowsPerSource: 5_000 }).maxRowsPerSource, 200);
    const limits = buildLimits(plan, { maxBytes: 1_024 });
    assert.equal(limits.maxBytes, 1_024);
    assert.equal(limits.maxRowsInMemory, DEFAULT_LIMITS.maxRowsInMemory);
    assert.equal(limits.maxCells, DEFAULT_LIMITS.maxCells);
  });
});
