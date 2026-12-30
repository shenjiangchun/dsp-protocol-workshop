// 语义检索、数据源范围与结构化澄清的专项测试（决策 D161–D164，外网需求验收用例 1–6）。
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createConsoleState, startConsole } from "../src/adapters/console/index.ts";
import { createModelAgent } from "../src/adapters/console/agent/model/agent.ts";
import { consoleRetrievalPort } from "../src/adapters/console/semantics.ts";
import type { SemanticRetrievalPort } from "../src/platform/retrieval.ts";
import type { CompleteRequest, MessagesClient } from "../src/platform/model-gateway/client.ts";
import type { Draft } from "../src/adapters/console/types.ts";

const FIXED_NOW = (): Date => new Date("2026-12-26T08:00:00Z");

/** 按剧本回答的假模型：每次调用取下一条；用完了重复最后一条。 */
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

const QUESTION_ASK = {
  done: [],
  notDone: [],
  questions: [{ id: "q1", question: "用哪个数据源？", kind: "single", options: [{ value: "dw_sales", label: "营销数仓" }, { value: "ods_crm", label: "CRM 贴源层" }], required: true, reason: "两个数据源都有订单表" }],
};

const askReply = reply("先确认一下数据源。", undefined, QUESTION_ASK);
const REGION_XML = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.scoped">
  <meta name="各大区销售汇总"/>
  <inputs><param name="months" type="integer" label="统计月数" default="6" range="1,24"/></inputs>
  <flow>
    <step id="summary" tool="sql" datasource="dw_sales" maxRows="1000">
      <query><from table="dws_sales_region_monthly"/><dim name="region_code"/><agg func="sum" name="sales_amt"/><where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where><order by="sales_amt desc"/></query>
    </step>
  </flow>
  <outputs><output name="items" from="summary"/></outputs>
  <expose><api method="GET" path="/v1/sales/region-scoped"/></expose>
</protocol>`;
const CRM_XML = REGION_XML.replace('datasource="dw_sales"', 'datasource="ods_crm"').replace('id="sales.region.scoped"', 'id="sales.region.scoped.crm"').replace('path="/v1/sales/region-scoped"', 'path="/v1/sales/region-scoped-crm"').replace('table="dws_sales_region_monthly"', 'table="ods_crm_activity"');

describe("语义检索端口（D161）", () => {
  it("按数据源隔离：范围外的表/列绝不召回（验收 1）", async () => {
    const port = consoleRetrievalPort();
    const result = await port.retrieve({ query: "客户 销售", datasourceIds: ["dw_sales"], topK: 20 });
    assert.ok(result.items.length > 0);
    for (const item of result.items) {
      assert.equal(item.datasourceId, "dw_sales", `范围外召回：${item.datasourceId}`);
      assert.ok(item.score > 0 && item.score <= 1);
    }
    const ids = new Set(result.items.map((item) => item.id));
    assert.ok([...ids].some((id) => id.startsWith("dw_sales:")), "只命中 dw_sales 的资产");
    // 中文业务词经二元组能命中英文表名的中文注释
    const crm = await port.retrieve({ query: "工单", datasourceIds: ["dw_sales"] });
    assert.equal(crm.items.length, 0, "演示目录里没有工单，空结果由调用方回退全量目录");
  });

  it("检索不是真相源：范围收口后范围外的数据源编译被拒（验收 2/7）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const agent = createModelAgent({ client: fakeClient([reply("做了。", CRM_XML)]), model: "fake", style: "query" });
    const draft: Draft = { mods: {}, datasourceIds: ["dw_sales"] };
    const view = await agent.converse(state, "各大区近 6 个月的销售汇总", draft);
    assert.ok(view.xml !== undefined);
    assert.ok((view.preview?.issues ?? []).some((issue) => issue.code === "SEMANTIC" && issue.message.includes("未登记")), "范围外的数据源编译被拒");
  });
});

describe("结构化澄清（D163）", () => {
  it("缺数据源范围：need_input + 单选问题，不生成协议（验收 3）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const agent = createModelAgent({ client: fakeClient([askReply]), model: "fake", style: "query" });
    const view = await agent.converse(state, "看下工单", { mods: {} });
    assert.equal(view.status, "need_input");
    assert.equal(view.xml, undefined, "不生成协议");
    assert.ok((view.questions ?? []).length > 0);
    assert.equal(view.questions?.[0]?.id, "q1");
    assert.equal(view.questions?.[0]?.required, true);
  });

  it("回答后下一轮带回 answers，模型继续生成协议（验收 5）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const client = fakeClient([askReply, reply("按营销数仓来做。", REGION_XML)]);
    const agent = createModelAgent({ client, model: "fake", style: "query" });
    const asked = await agent.converse(state, "看下工单", { mods: {} });
    assert.equal(asked.status, "need_input");
    const second = await agent.converse(state, "（按上面的回答继续）", { ...asked.draft, answers: { q1: "dw_sales" } });
    assert.ok(second.xml !== undefined, "回答后生成协议");
    const request = client.requests[1]?.messages[0]?.content ?? "";
    assert.match(request, /用户对上一轮澄清问题的回答/);
    assert.match(request, /q1：dw_sales/);
  });
});

describe("检索降级（S10）", () => {
  it("检索超时：回退全量目录，回复里写明（验收 6）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const broken: SemanticRetrievalPort = {
      available() {
        return true;
      },
      async retrieve() {
        throw new Error("timeout");
      },
    };
    state.retrieval = broken;
    const client = fakeClient([reply("做了。", REGION_XML)]);
    const agent = createModelAgent({ client, model: "fake", style: "query" });
    const view = await agent.converse(state, "各大区近 6 个月的销售汇总", { mods: {} });
    assert.ok(view.xml !== undefined, "创建流程不阻塞");
    assert.match(view.reply, /语义检索不可用，已按全量目录生成/);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /## 环境信息/, "回退到全量目录");
  });
});

describe("检索命中补数据源标识（D182）", () => {
  it("检索命中时环境里仍有一节数据源清单：合法取值只有清单里的 id，且只列范围内的", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const client = fakeClient([reply("做了。", REGION_XML)]);
    const agent = createModelAgent({ client, model: "fake", style: "query" });
    const view = await agent.converse(state, "各大区近 6 个月的客户销售汇总", { mods: {}, datasourceIds: ["dw_sales"] });
    assert.ok(view.xml !== undefined);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /### 语义检索命中的资产/, "这一轮走的是检索命中");
    assert.match(request, /### 数据源\n数据源标识（datasource 属性）只能用下面清单里的 id/);
    assert.match(request, /- 数据源 dw_sales（营销数仓，方言 hive，默认密级：内部）/);
    assert.doesNotMatch(request, /ods_crm/, "范围外数据源不出现在清单里");
  });

  it("不给范围：清单列出全部数据源，模型看得见每一个合法 id", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const client = fakeClient([reply("做了。", REGION_XML)]);
    const agent = createModelAgent({ client, model: "fake", style: "query" });
    await agent.converse(state, "客户销售汇总", { mods: {} });
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /### 语义检索命中的资产/);
    assert.match(request, /- 数据源 dw_sales（/);
    assert.match(request, /- 数据源 ods_crm（/);
  });
});

describe("澄清答案与数据源范围经 HTTP 往返（D181）", () => {
  it("POST /console/api/agent/converse：answers、clarifyRounds、datasourceIds 都送到模型，返回草稿保范围", async () => {
    const client = fakeClient([reply("按营销数仓来做。", REGION_XML), askReply]);
    const handle = await startConsole({ port: 0, history: false, agent: createModelAgent({ client, model: "fake", style: "query" }) });
    try {
      const ask = (body: unknown): Promise<Response> =>
        fetch(`${handle.url}/console/api/agent/converse`, {
          method: "POST",
          headers: { cookie: "dsp_session=alice-token", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      // 上一轮澄清后用户发了答案：answers 与轮次到模型，数据源范围收口到 dw_sales
      const first = (await (await ask({ message: "（按上面的回答继续）", draft: { mods: {}, answers: { q1: "dw_sales" }, clarifyRounds: 2, datasourceIds: ["dw_sales"] } })).json()) as {
        status?: string; xml?: string; draft?: { datasourceIds?: string[] }; preview?: { issues?: { code: string }[] };
      };
      assert.ok(first.xml !== undefined, "回答后生成了协议");
      assert.deepEqual(first.draft?.datasourceIds, ["dw_sales"], "返回的草稿保留数据源范围");
      const request = client.requests[0]?.messages[0]?.content ?? "";
      assert.match(request, /用户对上一轮澄清问题的回答/);
      assert.match(request, /- q1：dw_sales/);
      assert.doesNotMatch(request, /此前已经澄清过 3 轮/, "轮次是 2，还没到强制给协议的轮次");
      assert.match(request, /- 数据源 dw_sales（/);
      assert.doesNotMatch(request, /ods_crm/, "范围外的数据源不列给模型");
      // 轮次到 3：强制这一轮直接给协议，不再进 need_input
      const second = (await (await ask({ message: "再问一句", draft: { mods: {}, answers: { q1: "dw_sales" }, clarifyRounds: 3, datasourceIds: ["dw_sales"] } })).json()) as { status?: string };
      assert.notEqual(second.status, "need_input");
      assert.match(client.requests[1]?.messages[0]?.content ?? "", /此前已经澄清过 3 轮/);
    } finally {
      await handle.close();
    }
  });

  it("need_input 的返回草稿：范围与澄清轮次带回页面，答案清空", async () => {
    const client = fakeClient([askReply]);
    const handle = await startConsole({ port: 0, history: false, agent: createModelAgent({ client, model: "fake", style: "query" }) });
    try {
      const response = await fetch(`${handle.url}/console/api/agent/converse`, {
        method: "POST",
        headers: { cookie: "dsp_session=alice-token", "content-type": "application/json" },
        body: JSON.stringify({ message: "看下工单", draft: { mods: {}, datasourceIds: ["dw_sales"] } }),
      });
      const view = (await response.json()) as { status?: string; questions?: unknown[]; draft?: { datasourceIds?: string[]; clarifyRounds?: number; answers?: unknown } };
      assert.equal(view.status, "need_input");
      assert.ok((view.questions ?? []).length > 0);
      assert.deepEqual(view.draft?.datasourceIds, ["dw_sales"], "need_input 也保留数据源范围");
      assert.equal(view.draft?.clarifyRounds, 1, "澄清轮次加一");
      assert.deepEqual(view.draft?.answers ?? {}, {}, "上一轮的答案已清空");
    } finally {
      await handle.close();
    }
  });
});
