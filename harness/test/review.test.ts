import assert from "node:assert/strict";
import { test } from "node:test";
import { needsApproval, type ToolDescriptor, type ToolPermissionState } from "../src/gate/policy.ts";
import { MAX_INVALIDATION_RETRIES, ReviewController, canonicalJson, hashOf, type AuthorizeInput, type ReviewDecision, type ReviewDependencies, type ReviewRecord } from "../src/gate/review.ts";

const search: ToolDescriptor = { name: "search_terms", effect: "read" };
const dryRun: ToolDescriptor = {
  name: "dry_run_sql",
  effect: "read",
  readonlyWhen: (args) => !/^\s*(create|alter|drop|insert|update|delete|truncate|grant)\b/i.test(String((args as { sql?: string })?.sql ?? "")),
};
const save: ToolDescriptor = { name: "save_draft", effect: "write" };
const activate: ToolDescriptor = { name: "activate_protocol", effect: "external" };

const allow: ReviewDecision = { decision: "allow", risk: "low", reason: "与用户请求一致" };

function rig(overrides: Partial<ReviewDependencies> = {}) {
  let clock = 1_000;
  let active = true;
  const persisted: ReviewRecord[] = [];
  const stops: string[] = [];
  const asks: Array<{ message: string; signal: AbortSignal }> = [];
  const { ask, ...rest } = overrides;
  const reviews = new ReviewController({
    sessionId: "s",
    // 无论测试怎么回答，每一次人工确认都记下来。
    ask: async (message, signal) => {
      asks.push({ message, signal });
      return ask ? ask(message, signal) : "once";
    },
    persist: (record) => void persisted.push({ ...record }),
    stop: (detail) => void stops.push(detail),
    now: () => (clock += 1),
    ...rest,
  });
  const permission: ToolPermissionState = { mode: "strict", revision: 1 };
  const call = (name: string, tool: ToolDescriptor | undefined, args: unknown, extra: Partial<AuthorizeInput> = {}): AuthorizeInput => ({
    name,
    tool,
    args,
    toolCallId: `call-${name}`,
    runId: "run-1",
    read: () => ({ ...permission }),
    active: () => active,
    evidence: async (input) => ({ fingerprint: hashOf({ name: input.name, args: input.args }), context: { tool: input.name, args: input.args, tenant: "t1" } }),
    ...extra,
  });
  return { reviews, permission, persisted, stops, asks, call, setActive: (value: boolean) => void (active = value) };
}

test("策略：只读免审；只读工具遇到有副作用的参数要审；改状态与对外操作一律要审；不认识的工具要审", () => {
  const strict: ToolPermissionState = { mode: "strict", revision: 1 };
  assert.equal(needsApproval(strict, search, { q: "销售额" }), false);
  assert.equal(needsApproval(strict, dryRun, { sql: "select 1" }), false);
  assert.equal(needsApproval(strict, dryRun, { sql: "drop table orders" }), true);
  assert.equal(needsApproval(strict, save, {}), true);
  assert.equal(needsApproval(strict, activate, {}), true);
  assert.equal(needsApproval(strict, undefined, {}), true, "不认识的工具");
  assert.equal(needsApproval({ mode: "full", revision: 1 }, activate, {}), false);
});

test("指纹只认内容，不认书写顺序；undefined 的字段不参与", () => {
  assert.equal(canonicalJson({ b: [2, { d: 4, c: 3 }], a: 1 }), '{"a":1,"b":[2,{"c":3,"d":4}]}');
  assert.equal(hashOf({ a: 1, b: [2, { d: 4, c: 3 }] }), hashOf({ b: [2, { c: 3, d: 4 }], a: 1 }));
  assert.equal(hashOf({ a: 1, b: undefined }), hashOf({ a: 1 }));
  assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
});

test("strict：改状态的操作要人工确认；先落审计再放行", async () => {
  const r = rig();
  assert.equal(await r.reviews.authorize(r.call("save_draft", save, { xml: "<protocol/>" })), true);
  assert.equal(r.asks.length, 1);
  assert.match(r.asks[0]!.message, /"tool":"save_draft"/, "人工看到的是完整的操作");
  const [record] = r.reviews.list();
  assert.equal(record?.status, "executing");
  assert.equal(record?.decidedBy, "human");
  assert.deepEqual(r.persisted.map((item) => item.status), ["needs_user", "approved", "executing"], "放行之前审计已经写下");
  assert.ok(r.persisted.every((item) => item.fingerprint.length === 64));

  r.reviews.finish("call-save_draft", false);
  assert.equal(r.reviews.list()[0]?.status, "completed");
});

test("full：不审，也不留审阅记录", async () => {
  const r = rig();
  r.permission.mode = "full";
  assert.equal(await r.reviews.authorize(r.call("activate_protocol", activate, {})), true);
  assert.equal(r.asks.length, 0);
  assert.equal(r.persisted.length, 0);
});

test("人工拒绝：不放行，记录为取消，运行不停", async () => {
  const r = rig({ ask: async () => "deny" });
  assert.equal(await r.reviews.authorize(r.call("save_draft", save, {})), false);
  assert.equal(r.reviews.list()[0]?.status, "cancelled");
  assert.equal(r.reviews.stopped, false);
  assert.deepEqual(r.stops, []);
});

test("人工回答“以后都允许”：放行并通知宿主放宽权限", async () => {
  const granted: number[] = [];
  const r = rig({ ask: async () => "full" });
  const allowed = await r.reviews.authorize(r.call("save_draft", save, {}, { grantFull: () => void granted.push(1) }));
  assert.equal(allowed, true);
  assert.deepEqual(granted, [1]);
});

test("review：有用户授权时先交给审阅模型；模型放行就不打扰人", async () => {
  const reviewed: string[] = [];
  const r = rig({
    reviewer: async ({ context }) => {
      reviewed.push(context);
      return allow;
    },
  });
  r.permission.mode = "review";
  r.reviews.admit({ source: "user", text: "把草稿保存一下" }, true);

  assert.equal(await r.reviews.authorize(r.call("save_draft", save, { xml: "<protocol/>" })), true);
  assert.equal(r.asks.length, 0);
  assert.match(reviewed[0]!, /"source":"user"/, "审阅模型看得到这一轮的授权");
  assert.match(reviewed[0]!, /"tool":"save_draft"/, "也看得到操作本身");
  assert.equal(r.reviews.list()[0]?.decidedBy, "model");
  assert.deepEqual(r.persisted.map((item) => item.status), ["reviewing", "approved", "executing"]);
});

test("模型拒绝：停掉运行，之后的调用一律拒绝；新一轮的用户授权才解除", async () => {
  const r = rig({ reviewer: async () => ({ decision: "deny", risk: "high", reason: "操作会删除生产表的数据" }) });
  r.permission.mode = "review";
  r.reviews.admit({ source: "user", text: "随便看看" }, true);

  assert.equal(await r.reviews.authorize(r.call("activate_protocol", activate, { id: "p1" })), false);
  assert.deepEqual(r.stops, ["操作会删除生产表的数据"]);
  assert.equal(r.reviews.stopped, true);
  assert.equal(r.reviews.list()[0]?.status, "denied");
  assert.equal(await r.reviews.authorize(r.call("save_draft", save, {})), false, "停下的运行里不再放行任何调用");
  assert.equal(r.persisted.some((item) => item.toolName === "save_draft"), false);

  r.reviews.admit({ source: "user", text: "重来" }, true);
  assert.equal(r.reviews.stopped, false);
});

test("审阅模型超时或出错：操作没有执行，转人工", async () => {
  const slow: ReviewDependencies["reviewer"] = ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  const broken: ReviewDependencies["reviewer"] = async () => {
    throw new Error("review provider down");
  };
  for (const [title, reviewer] of [["超时", slow], ["出错", broken]] as const) {
    let sawAbort = false;
    const r = rig({
      reviewer: async (input) => {
        input.signal.addEventListener("abort", () => void (sawAbort = true), { once: true });
        return reviewer(input);
      },
      timeoutMs: 20,
    });
    r.permission.mode = "review";
    r.reviews.admit({ source: "user", text: "保存" }, true);
    assert.equal(await r.reviews.authorize(r.call("save_draft", save, {})), true, title);
    assert.equal(r.asks.length, 1, title);
    assert.match(r.asks[0]!.message, /自动审阅失败或超时/, title);
    assert.equal(r.reviews.list()[0]?.decidedBy, "human", title);
    assert.deepEqual(r.persisted.map((item) => item.status), ["reviewing", "failed", "needs_user", "approved", "executing"], title);
    if (title === "超时") assert.equal(sawAbort, true, "超时会中止审阅模型");
  }
});

test("这一轮没有用户的直接授权、授权太长、或没有配置审阅模型：不交给审阅模型，直接转人工", async () => {
  let reviewed = 0;
  const counter: ReviewDependencies["reviewer"] = async () => {
    reviewed += 1;
    return allow;
  };
  const cases = [
    { source: "system" as const, text: "定时巡检", expected: "没有直接的、宿主确认的用户授权" },
    { source: "user" as const, text: "x".repeat(25_000), expected: "超出了审阅预算" },
  ];
  for (const { source, text, expected } of cases) {
    const r = rig({ reviewer: counter });
    r.permission.mode = "review";
    r.reviews.admit({ source, text }, true);
    assert.equal(await r.reviews.authorize(r.call("save_draft", save, {})), true, expected);
    assert.equal(r.asks.length, 1, expected);
    assert.equal(reviewed, 0, expected);
    assert.match(r.reviews.list()[0]?.reason ?? "", new RegExp(expected));
  }

  const bare = rig();
  bare.permission.mode = "review";
  bare.reviews.admit({ source: "user", text: "保存" }, true);
  assert.equal(await bare.reviews.authorize(bare.call("save_draft", save, {})), true);
  assert.match(bare.reviews.list()[0]?.reason ?? "", /没有配置审阅模型/);
});

test("审计写不下来：拒绝。审阅模型说可以也不行", async () => {
  const atStart = rig({ persist: () => { throw new Error("disk full"); } });
  atStart.permission.mode = "review";
  atStart.reviews.admit({ source: "user", text: "保存" }, true);
  assert.equal(await atStart.reviews.authorize(atStart.call("save_draft", save, {})), false);

  // 恰好在“批准”这一笔写不下来：最要紧的一笔。
  const atApproval = rig({ persist: (record) => { if (record.status === "approved") throw new Error("disk full"); } });
  assert.equal(await atApproval.reviews.authorize(atApproval.call("save_draft", save, {})), false);
  assert.equal(atApproval.reviews.list()[0]?.status, "failed");
});

test("同一次运行里的同一次调用只审一次；重放直接拒绝", async () => {
  const r = rig();
  const input = r.call("save_draft", save, {});
  assert.equal(await r.reviews.authorize(input), true);
  assert.equal(await r.reviews.authorize(input), false);
  assert.equal(r.asks.length, 1);
});

test("确认途中权限变了：这次审阅作废重来；变个不停就最多重审三次", async () => {
  let changes = 1;
  const changing = rig({
    ask: async () => {
      if (changes > 0) {
        changes -= 1;
        changing.permission.revision += 1;
      }
      return "once";
    },
  });
  assert.equal(await changing.reviews.authorize(changing.call("save_draft", save, {})), true);
  assert.equal(changing.asks.length, 2);
  assert.deepEqual(changing.reviews.list().map((item) => item.status), ["invalidated", "executing"]);

  const relentless = rig({
    ask: async () => {
      relentless.permission.revision += 1;
      return "once";
    },
  });
  assert.equal(await relentless.reviews.authorize(relentless.call("save_draft", save, {})), false);
  assert.equal(relentless.asks.length, MAX_INVALIDATION_RETRIES);
  assert.equal(relentless.persisted.some((item) => item.status === "approved"), false, "变了三次之后不再放行");
});

test("审阅期间操作本身变了：审阅作废，按新的参数重审", async () => {
  const args = { xml: "<protocol version='1'/>" };
  let mutate = true;
  const r = rig({
    reviewer: async () => {
      if (mutate) {
        mutate = false;
        args.xml = "<protocol version='2'/>";
      }
      return allow;
    },
  });
  r.permission.mode = "review";
  r.reviews.admit({ source: "user", text: "保存" }, true);
  assert.equal(await r.reviews.authorize(r.call("save_draft", save, args)), true);
  assert.deepEqual(r.reviews.list().map((item) => item.status), ["invalidated", "executing"]);
});

test("运行已经失效：不审也不放行；确认途中失效：记录为取消", async () => {
  const r = rig({
    ask: async () => {
      r.setActive(false);
      return "once";
    },
  });
  assert.equal(await r.reviews.authorize(r.call("save_draft", save, {})), false);
  assert.equal(r.reviews.list()[0]?.status, "cancelled");
  assert.equal(await r.reviews.authorize(r.call("activate_protocol", activate, {})), false);
  assert.equal(r.reviews.list().length, 1, "运行失效之后不再留下新的审阅");
});

test("取消：没结束的确认被中止并记为取消，执行中的记为中断", async () => {
  let answer: ((value: "once") => void) | undefined;
  const signals: AbortSignal[] = [];
  const r = rig({
    ask: (_message, signal) => {
      signals.push(signal);
      return new Promise((resolve) => void (answer = resolve));
    },
  });
  const pending = r.reviews.authorize(r.call("save_draft", save, {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signals.length, 1);
  // 取消总是伴随运行失效：运行还活着的时候只作废审阅（invalidate），不叫取消。
  r.setActive(false);
  r.reviews.cancel();
  assert.equal(signals[0]?.aborted, true, "进行中的确认被中止");
  answer?.("once");
  assert.equal(await pending, false);
  assert.equal(r.reviews.list()[0]?.status, "cancelled");

  const running = rig();
  assert.equal(await running.reviews.authorize(running.call("save_draft", save, {})), true);
  running.reviews.cancel();
  assert.equal(running.reviews.list()[0]?.status, "interrupted");
});
