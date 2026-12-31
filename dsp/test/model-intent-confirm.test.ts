// 意图确认（决策 D187）：未明确要求生成数据服务时先确认，确认后再生成；不占澄清轮次。
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { CompleteRequest, MessagesClient } from "../src/platform/model-gateway/client.ts";
import type { Draft } from "../src/adapters/console/types.ts";
import { createModelAgent } from "../src/adapters/console/agent/model/agent.ts";
import { parseDraft } from "../src/adapters/console/draft-parse.ts";
import { QUERY_REGION_SUMMARY } from "../src/adapters/console/agent/model/examples.ts";
import { confirmDecisionOf, confirmGate, hasConfirmQuestion, looksLikeInfoQuestion, normalizeConfirmQuestions } from "../src/adapters/console/agent/model/intent.ts";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ClarifyQuestion } from "../src/adapters/console/types.ts";

const UNIQUE_XML = QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.intent"');

const FIXED_NOW = (): Date => new Date("2026-12-26T08:00:00Z");

function fakeClient(script: readonly string[]): MessagesClient & { requests: CompleteRequest[] } {
  const requests: CompleteRequest[] = [];
  let index = 0;
  return {
    requests,
    async complete(req) {
      requests.push(req);
      const text = script[Math.min(index, script.length - 1)] ?? "";
      index += 1;
      return { text, stopReason: "end_turn", tokensIn: 120, tokensOut: 240, elapsedMs: 4 };
    },
  };
}

const reply = (prose: string, xml?: string, meta?: unknown): string =>
  [prose, ...(xml === undefined ? [] : ["```xml", xml.trim(), "```"]), ...(meta === undefined ? [] : ["```json", JSON.stringify(meta), "```"])].join("\n\n");

const CONFIRM_META = {
  done: [],
  notDone: [],
  questions: [
    {
      id: "confirm",
      question: "你是想根据「数据源3有哪些表」生成一个数据服务吗？",
      kind: "single",
      options: [
        { value: "生成数据服务", label: "生成数据服务" },
        { value: "不用，只是问一下", label: "不用，只是问一下" },
      ],
      required: true,
      purpose: "confirm",
    },
  ],
};
const CONFIRM_REPLY = reply("你是想根据「数据源3有哪些表」生成一个数据服务吗？", undefined, CONFIRM_META);
const CLARIFY_META = {
  done: [],
  notDone: [],
  questions: [{ id: "q1", question: "用哪个数据源？", kind: "single", options: [{ value: "dw_sales", label: "营销数仓" }], required: true }],
};
const CLARIFY_REPLY = reply("先确认一下数据源。", undefined, CLARIFY_META);

/** 记录 compile/runDebug 调用次数：确认与不生成分支不能触发编译或试运行。 */
function tracked(state: ConsoleState): { state: ConsoleState; counts: () => { compiles: number; runs: number } } {
  let compiles = 0;
  let runs = 0;
  const rawRuntime = state.runtime as unknown as { runDebug: (...args: unknown[]) => Promise<unknown> };
  const runtime = new Proxy(state.runtime, {
    get(target, prop) {
      if (prop === "runDebug") return async (...args: unknown[]) => { runs += 1; return rawRuntime.runDebug(...args); };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return {
    state: {
      ...state,
      compiler: { compile: async (xml: string) => { compiles += 1; return state.compiler.compile(xml); } },
      runtime,
    },
    counts: () => ({ compiles, runs }),
  };
}

const draftOf = (overrides: Partial<Draft> = {}): Draft => ({ mods: {}, ...overrides });

describe("意图确认（D187）", () => {
  let base: ConsoleState;
  before(async () => {
    base = await createConsoleState({ history: false, now: FIXED_NOW });
  });

  const agentWith = (script: readonly string[]) => {
    const client = fakeClient(script);
    return { agent: createModelAgent({ client, model: "fake", style: "query" }), client };
  };

  it("A 问信息不生成协议：确认卡片复述诉求、给出自解释选项、不调模型不编译不试运行；确认轮不占澄清轮次", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("不应该被调用", UNIQUE_XML)]);
    const view = await agent.converse(trackedState.state, "数据源3有哪些表？", draftOf({ clarifyRounds: 1 }));
    assert.equal(view.status, "confirm_generate");
    assert.equal(view.xml, undefined, "没明确要求生成时不能给协议");
    assert.ok(view.reply.includes("数据源3有哪些表"));
    assert.equal(view.questions?.[0]?.purpose, "confirm");
    assert.equal(view.questions?.[0]?.kind, "single");
    assert.equal(view.questions?.[0]?.required, true);
    assert.deepEqual(view.questions?.[0]?.options?.map((option) => option.value), ["生成数据服务", "不用，只是问一下"]);
    assert.equal(view.draft.awaitingGenerateConfirm, true);
    assert.equal(view.draft.pendingRequest, "数据源3有哪些表？");
    assert.equal(view.draft.clarifyRounds, 1, "确认轮不增加澄清轮次");
    assert.deepEqual(trackedState.counts(), { compiles: 0, runs: 0 }, "确认轮不编译、不试运行");
    assert.equal(client.requests.length, 0, "明显的信息问句由状态机直接确认，不调用模型");
    // 草稿经页面/HTTP 往返不能丢确认状态
    const roundTrip = parseDraft(JSON.parse(JSON.stringify(view.draft)) as unknown);
    assert.equal(roundTrip.awaitingGenerateConfirm, true);
    assert.equal(roundTrip.pendingRequest, "数据源3有哪些表？");
  });

  it("A2 模型自己给出确认问题（purpose=confirm）且多写了协议：不编译，按确认卡片返回", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("你是想根据「数据源3的表清单」生成一个数据服务吗？", UNIQUE_XML, CONFIRM_META)]);
    const view = await agent.converse(trackedState.state, "数据源3的表清单", draftOf());
    assert.equal(view.status, "confirm_generate");
    assert.equal(view.xml, undefined, "即使模型多写了协议也丢掉");
    assert.equal(view.questions?.[0]?.purpose, "confirm");
    assert.deepEqual(trackedState.counts(), { compiles: 0, runs: 0 });
    assert.equal(client.requests.length, 1);
  });

  it("B 确认后下一轮直接生成完整协议，不再重复确认（卡片答案与自由文本都认）", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("这就生成。", UNIQUE_XML, { done: ["生成协议"], notDone: [] })]);
    const first = await agent.converse(trackedState.state, "数据源3有哪些表？", draftOf());
    assert.equal(first.status, "confirm_generate");
    assert.equal(client.requests.length, 0, "确认之前不调模型");
    const second = await agent.converse(trackedState.state, "（按上面的回答继续）", { ...first.draft, answers: { confirm: "生成数据服务" } });
    assert.ok(second.xml !== undefined, "确认后直接生成协议");
    assert.equal(second.status, undefined, "不再返回确认卡片");
    assert.equal(second.draft.awaitingGenerateConfirm, undefined);
    assert.ok(trackedState.counts().compiles > 0, "确认后才编译");
    assert.equal(client.requests.length, 1);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /用户对上一轮确认问题的回答/);
    assert.match(request, /生成数据服务/);
    assert.match(request, /用户已确认要生成数据服务：请直接输出完整协议，不要再询问是否生成/);
    assert.doesNotMatch(request, /澄清过 3 轮/);
    // 自由文本“生成数据服务”也算确认
    const free = tracked(base);
    const freeAgent = agentWith([reply("好的。", UNIQUE_XML)]);
    const asked = await freeAgent.agent.converse(free.state, "数据源3有哪些表？", draftOf());
    const confirmed = await freeAgent.agent.converse(free.state, "生成数据服务", asked.draft);
    assert.ok(confirmed.xml !== undefined, "直接打“生成数据服务”也直接生成");
    assert.equal(confirmed.status, undefined);
  });

  it("C 选不用：不生成协议、只做文字回答，不编译不试运行", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("数据源3有 dws_sales_region_monthly 等 3 张表。", UNIQUE_XML)]);
    const first = await agent.converse(trackedState.state, "数据源3有哪些表？", draftOf());
    assert.equal(first.status, "confirm_generate");
    const declined = await agent.converse(trackedState.state, "（按上面的回答继续）", { ...first.draft, answers: { confirm: "不用，只是问一下" } });
    assert.equal(declined.xml, undefined, "即使模型写了协议也不返回");
    assert.equal(declined.status, undefined);
    assert.equal(declined.draft.awaitingGenerateConfirm, undefined);
    assert.equal(declined.draft.pendingRequest, undefined);
    assert.match(declined.reply, /数据源3有 dws_sales_region_monthly 等 3 张表/);
    assert.deepEqual(trackedState.counts(), { compiles: 0, runs: 0 }, "不生成分支不编译、不试运行");
    assert.equal(client.requests.length, 1);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /用户选择不生成数据服务，只是询问信息/);
    // 自由文本“不用，只是问一下”也按不生成处理
    const free = tracked(base);
    const freeAgent = agentWith([reply("只是回答：数据源3有 3 张表。")]);
    const asked = await freeAgent.agent.converse(free.state, "数据源3有哪些表？", draftOf());
    const no = await freeAgent.agent.converse(free.state, "不用，只是问一下", asked.draft);
    assert.equal(no.xml, undefined);
    assert.match(no.reply, /只是回答/);
    assert.deepEqual(free.counts(), { compiles: 0, runs: 0 });
  });

  it("D 明确要求生成：直接生成协议，不先确认", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("做了。", UNIQUE_XML, { done: ["按大区汇总"], notDone: [] })]);
    const view = await agent.converse(trackedState.state, "做一个各大区近 12 个月销售汇总的服务", draftOf());
    assert.ok(view.xml !== undefined);
    assert.equal(view.status, undefined);
    assert.equal(client.requests.length, 1, "一轮直接生成");
    assert.ok(trackedState.counts().compiles > 0);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.doesNotMatch(request, /用户已确认要生成数据服务/);
  });

  it("E 已有草稿时只问服务信息：不产出新版本、不改协议，只回答", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([reply("做了。", UNIQUE_XML), reply("这个服务的入参有 months（统计月数，默认 12）和 region（大区）。", undefined, { done: [], notDone: [] })]);
    const first = await agent.converse(trackedState.state, "做一个各大区近 12 个月销售汇总的服务", draftOf());
    assert.ok(first.xml !== undefined);
    const before = trackedState.counts();
    const second = await agent.converse(trackedState.state, "这个服务的入参是什么", first.draft);
    assert.equal(second.xml, undefined, "只回答，不产出新协议");
    assert.equal(second.status, undefined, "不需要确认卡片");
    assert.match(second.reply, /入参有 months/);
    assert.equal(second.draft.xml, first.xml, "当前草稿协议保持不变");
    assert.equal(second.draft.serviceId, first.draft.serviceId);
    assert.deepEqual(trackedState.counts(), before, "询问信息不重新编译、不试运行");
    assert.equal(client.requests.length, 2);
    assert.match(client.requests[1]?.messages[0]?.content ?? "", /### 当前协议/);
  });

  it("F 已有草稿时明确要求修改：直接改，不先确认", async () => {
    const trackedState = tracked(base);
    const modified = UNIQUE_XML.replace('default="12"', 'default="6"');
    const { agent, client } = agentWith([reply("做了。", UNIQUE_XML), reply("把默认统计月数改成 6。", modified, { done: ["默认 months 改为 6"], notDone: [] })]);
    const first = await agent.converse(trackedState.state, "做一个各大区近 12 个月销售汇总的服务", draftOf());
    assert.ok(first.xml !== undefined);
    const second = await agent.converse(trackedState.state, "改一下，默认统计月数改成 6", first.draft);
    assert.ok(second.xml?.includes('default="6"'), "明确修改直接产出新协议");
    assert.equal(second.status, undefined);
    assert.equal(second.mode, "create");
    assert.equal(client.requests.length, 2);
    const request = client.requests[1]?.messages[0]?.content ?? "";
    assert.match(request, /### 当前协议/);
    assert.doesNotMatch(request, /用户已确认要生成数据服务/);
  });

  it("G 连续澄清 3 轮后，新的信息询问仍返回确认，不被 forced 强制生成；确认后照常生成", async () => {
    const trackedState = tracked(base);
    const { agent, client } = agentWith([CLARIFY_REPLY, CLARIFY_REPLY, CLARIFY_REPLY, reply("这就生成。", UNIQUE_XML)]);
    let draft = draftOf();
    for (let i = 0; i < 3; i += 1) {
      const view = await agent.converse(trackedState.state, `第 ${i + 1} 轮需求`, { ...draft, answers: { q1: "dw_sales" } });
      assert.equal(view.status, "need_input");
      draft = view.draft;
    }
    assert.equal(draft.clarifyRounds, 3);
    const asked = await agent.converse(trackedState.state, "数据源3有哪些表？", { ...draft, answers: {} });
    assert.equal(asked.status, "confirm_generate", "澄清 3 轮不能绕过意图确认");
    assert.equal(asked.xml, undefined);
    assert.equal(asked.questions?.[0]?.purpose, "confirm");
    assert.equal(asked.draft.clarifyRounds, 3, "确认轮不消耗也不清空澄清轮次");
    assert.equal(client.requests.length, 3, "信息询问直接给确认卡片，不带着 forced 调模型");
    const confirmed = await agent.converse(trackedState.state, "（按上面的回答继续）", { ...asked.draft, answers: { confirm: "生成数据服务" } });
    assert.ok(confirmed.xml !== undefined, "确认后照常生成协议");
    assert.equal(confirmed.status, undefined);
    const confirmedRequest = client.requests[3]?.messages[0]?.content ?? "";
    assert.match(confirmedRequest, /用户已确认要生成数据服务/);
    assert.doesNotMatch(confirmedRequest, /澄清过 3 轮/);
  });

  it("H 确认状态经 HTTP 往返：confirm_generate 带回等待状态与原始诉求，确认后直接生成", async () => {
    const client = fakeClient([reply("这就生成。", UNIQUE_XML, { done: ["生成协议"], notDone: [] })]);
    const handle = await startConsole({ port: 0, history: false, agent: createModelAgent({ client, model: "fake", style: "query" }) });
    try {
      const post = (body: unknown): Promise<Response> =>
        fetch(`${handle.url}/console/api/agent/converse`, {
          method: "POST",
          headers: { cookie: "dsp_session=alice-token", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const first = (await (await post({ message: "数据源3有哪些表？", draft: { mods: {} } })).json()) as { status?: string; xml?: string; draft?: Draft };
      assert.equal(first.status, "confirm_generate");
      assert.equal(first.xml, undefined);
      assert.equal(first.draft?.awaitingGenerateConfirm, true);
      assert.equal(first.draft?.pendingRequest, "数据源3有哪些表？");
      const second = (await (await post({ message: "（按上面的回答继续）", draft: { ...first.draft, answers: { confirm: "生成数据服务" } } })).json()) as { status?: string; xml?: string; draft?: Draft };
      assert.ok(second.xml !== undefined, "确认后直接生成");
      assert.equal(second.status, undefined);
      assert.equal(second.draft?.awaitingGenerateConfirm, undefined);
      assert.equal(second.draft?.pendingRequest, undefined);
      assert.equal(client.requests.length, 1, "确认前不调模型，确认后才调");
    } finally {
      await handle.close();
    }
  });

  it("确认问题兜底：漏写 purpose 时按选项识别；缺选项/必填时补齐", () => {
    const bare = { id: "q", question: "是否要生成服务？", kind: "text", options: [{ value: "生成数据服务", label: "生成" }, { value: "不用，只是问一下", label: "不用" }], required: false } satisfies ClarifyQuestion;
    assert.equal(hasConfirmQuestion([bare]), true);
    const normalized = normalizeConfirmQuestions([bare])[0];
    assert.equal(normalized?.kind, "single");
    assert.equal(normalized?.required, true);
    const missing = { id: "q", question: "是否要生成服务？", kind: "single", required: false, purpose: "confirm" } satisfies ClarifyQuestion;
    assert.deepEqual(normalizeConfirmQuestions([missing])[0]?.options?.map((option) => option.value), ["生成数据服务", "不用，只是问一下"]);
    assert.equal(hasConfirmQuestion([{ ...bare, options: [{ value: "dw_sales", label: "营销数仓" }], purpose: undefined }]), false);
  });

  it("信息问句识别：明确要求生成的服务即使带“是多少/有哪些”也不拦；普通问句要拦", () => {
    assert.equal(looksLikeInfoQuestion("数据源3有哪些表？"), true);
    assert.equal(looksLikeInfoQuestion("查一下华东区近 6 个月的销售额是多少？"), true);
    assert.equal(looksLikeInfoQuestion("这个服务的入参是什么"), true);
    assert.equal(looksLikeInfoQuestion("做一个查询大区销售额是多少的服务"), false);
    assert.equal(looksLikeInfoQuestion("生成一个列出有哪些客户的服务"), false);
    assert.equal(looksLikeInfoQuestion("按客户汇总近 12 个月的销售额，取前 10 名"), false);
    assert.equal(looksLikeInfoQuestion("结果缓存 5 分钟"), false);
    assert.ok(confirmGate("数据源3有哪些表？").questions[0]?.question?.includes("数据源3有哪些表"));
  });

  it("自由文本判定：生成/是/好 → yes；不用/只是问一下/否 → no；无关内容不猜", () => {
    assert.equal(confirmDecisionOf("生成", undefined), "yes");
    assert.equal(confirmDecisionOf("生成数据服务", undefined), "yes");
    assert.equal(confirmDecisionOf("好的", undefined), "yes");
    assert.equal(confirmDecisionOf("是", undefined), "yes");
    assert.equal(confirmDecisionOf("不用，只是问一下", undefined), "no");
    assert.equal(confirmDecisionOf("不用生成", undefined), "no");
    assert.equal(confirmDecisionOf("不", undefined), "no");
    assert.equal(confirmDecisionOf("（按上面的回答继续）", { confirm: "不用，只是问一下" }), "no");
    assert.equal(confirmDecisionOf("（按上面的回答继续）", { confirm: "生成数据服务" }), "yes");
    assert.equal(confirmDecisionOf("帮我看看订单表", undefined), undefined);
  });
});
