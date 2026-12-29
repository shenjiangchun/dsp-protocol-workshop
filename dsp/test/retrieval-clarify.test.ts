// 语义检索、数据源范围与结构化澄清的专项测试（决策 D161–D164，外网需求验收用例 1–6）。
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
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
