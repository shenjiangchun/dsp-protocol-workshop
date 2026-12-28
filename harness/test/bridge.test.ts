import assert from "node:assert/strict";
import { test } from "node:test";
import { DECLINED_REASON, createToolCallGuard, type ToolCallEvent } from "../src/gate/bridge.ts";
import type { ToolDescriptor } from "../src/gate/policy.ts";
import { ReviewController, hashOf, type ReviewDecision, type ReviewRecord, type ReviewDependencies } from "../src/gate/review.ts";

const search: ToolDescriptor = { name: "search_terms", effect: "read" };
const save: ToolDescriptor = { name: "save_draft", effect: "write" };
const activate: ToolDescriptor = { name: "activate_protocol", effect: "external" };

interface RigOptions {
  ask?: "once" | "full" | "deny";
  reviewer?: ReviewDependencies["reviewer"];
}

function rig(options: RigOptions = {}) {
  const asks: string[] = [];
  const stops: string[] = [];
  const persisted: ReviewRecord[] = [];
  const reviews = new ReviewController({
    sessionId: "s",
    ask: async (message) => {
      asks.push(message);
      return options.ask ?? "once";
    },
    reviewer: options.reviewer,
    persist: (record) => void persisted.push({ ...record }),
    stop: (detail) => void stops.push(detail),
  });
  const tools = new Map([["search_terms", search], ["save_draft", save], ["activate_protocol", activate]]);
  const active = new Set(["search_terms", "save_draft", "activate_protocol"]);
  const state = { valid: true, normalized: undefined as unknown, runId: "run-1", live: true, mode: "strict" as "strict" | "review" };
  const guard = createToolCallGuard({
    tool: (name) => tools.get(name),
    active: (name) => active.has(name),
    validate: () => (state.valid ? { ok: true, normalized: state.normalized } : { ok: false, reason: "缺少必填字段" }),
    reviews,
    runId: () => state.runId,
    isActive: () => state.live,
    readPermission: () => ({ mode: state.mode, revision: 1 }),
    evidence: async (input) => ({ fingerprint: hashOf(input.args), context: { tool: input.name, args: input.args } }),
  });
  const event = (toolName: string, input: unknown): ToolCallEvent => ({ toolName, toolCallId: `call-${toolName}`, input });
  return { guard, reviews, asks, stops, persisted, active, state, event };
}

test("不认识的工具、能力集之外的工具：直接拒绝，不进审阅", async () => {
  const r = rig();
  const unknown = await r.guard(r.event("run_shell", { cmd: "rm -rf /" }));
  assert.equal(unknown?.block, true);
  assert.match(unknown?.reason ?? "", /没有名为 run_shell 的工具/);

  r.active.delete("save_draft");
  const outside = await r.guard(r.event("save_draft", {}));
  assert.equal(outside?.block, true);
  assert.match(outside?.reason ?? "", /当前模式不允许/);
  assert.equal(r.reviews.list().length, 0);
  assert.equal(r.asks.length, 0);
});

test("参数重新校验：SDK 不再校验扩展改过的参数，这里必须再校验一次；规范化结果写回事件", async () => {
  const r = rig();
  r.state.valid = false;
  const invalid = await r.guard(r.event("save_draft", {}));
  assert.equal(invalid?.block, true);
  assert.match(invalid?.reason ?? "", /参数无效：缺少必填字段/);
  assert.equal(r.asks.length, 0, "参数无效时不进审阅");

  r.state.valid = true;
  r.state.normalized = { xml: "<protocol/>", tenant: "t1" };
  const event = r.event("save_draft", { xml: "<protocol/>" });
  assert.equal(await r.guard(event), undefined, "改状态的工具经人工确认后放行");
  assert.deepEqual(event.input, { xml: "<protocol/>", tenant: "t1" }, "审阅与执行用的是规范化之后的参数");
  assert.match(r.asks[0]!, /"tenant":"t1"/);
  assert.equal(r.reviews.list()[0]?.runId, "run-1", "审阅记录归属到当前的运行");
});

test("只读工具不需要确认；改状态的工具被拒绝时带回统一的理由，不带终止", async () => {
  const allowed = rig();
  assert.equal(await allowed.guard(allowed.event("search_terms", { q: "销售额" })), undefined);
  assert.equal(allowed.asks.length, 0);
  assert.equal(allowed.reviews.list().length, 0, "免审的调用不留审阅记录");

  const denied = rig({ ask: "deny" });
  const decision = await denied.guard(denied.event("save_draft", {}));
  assert.deepEqual(decision, { block: true, reason: DECLINED_REASON });
  assert.equal(denied.reviews.stopped, false, "人工拒绝只挡这一次操作，运行不停");
});

test("审阅模型拒绝：整个运行停下，拒绝里带上终止", async () => {
  const deny: ReviewDecision = { decision: "deny", risk: "high", reason: "越权访问其它租户的数据源" };
  const r = rig({ reviewer: async () => deny });
  r.state.mode = "review";
  r.reviews.admit({ source: "user", text: "激活协议" }, true);

  const decision = await r.guard(r.event("activate_protocol", { id: "p1" }));
  assert.deepEqual(decision, { block: true, terminate: true, reason: DECLINED_REASON });
  assert.deepEqual(r.stops, ["越权访问其它租户的数据源"]);

  // 停下之后，连只读工具也一律拒绝。
  r.state.mode = "strict";
  const after = await r.guard(r.event("search_terms", { q: "销售额" }));
  assert.equal(after?.block, true);
  assert.equal(after?.terminate, true);
});

test("运行已经失效：不放行，也不打扰人", async () => {
  const r = rig();
  r.state.live = false;
  const decision = await r.guard(r.event("save_draft", {}));
  assert.deepEqual(decision, { block: true, reason: DECLINED_REASON });
  assert.equal(r.asks.length, 0);
});
