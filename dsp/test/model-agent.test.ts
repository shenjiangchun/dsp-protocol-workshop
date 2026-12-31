// 模型版智能体的后半段：环境信息、一轮对话、从详情页进来、接口接线。模型一律用假的，测试不碰网关。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { ConverseView, Draft } from "../src/adapters/console/types.ts";
import { createModelAgent } from "../src/adapters/console/agent/model/agent.ts";
import type { GenerationSummary } from "../src/adapters/console/agent/model/agent.ts";
import { catalogText, servicesText, toolText, turnText } from "../src/adapters/console/agent/model/context.ts";
import { QUERY_CUSTOMER_RANK, QUERY_REGION_SUMMARY } from "../src/adapters/console/agent/model/examples.ts";
import { asksFor, missingDelivery, missingExposure, unwantedExposure } from "../src/adapters/console/agent/model/expose.ts";
import { ModelGatewayError } from "../src/platform/model-gateway/client.ts";
import type { CompleteRequest, MessagesClient } from "../src/platform/model-gateway/client.ts";
import { latestOf } from "../src/adapters/console/services.ts";
import { loadXml } from "../src/adapters/console/views.ts";

/** 按剧本回答的假模型：每次调用取下一条；用完了重复最后一条。记下每次的请求，供断言。 */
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

const FIXED_NOW = (): Date => new Date("2026-12-26T08:00:00Z");
const REGION_SUMMARY = "sales.region.summary";

describe("环境信息", () => {
  it("数据源、表、列与样例：机密列不给样例值，样例取最新的一期", () => {
    const text = catalogText(FIXED_NOW());
    assert.match(text, /- 数据源 dw_sales（营销数仓，方言 hive，默认密级：内部）/);
    assert.match(text, /  - 表 dws_sales_region_monthly：各大区月度销售宽表/);
    assert.match(text, /    - sales_amt（number）销售额（元）/);
    assert.match(text, /    - contact_phone（string）联系电话（机密列）【机密列】/);
    assert.match(text, /"contact_phone":"（机密列，不给样例）"/);
    assert.doesNotMatch(text, /"1[3-9]\d{9}"/);
    assert.match(text, /- 样例：\{"region_code":"east","month":"2026-12","sales_amt":\d+(\.\d+)?\}/);
    assert.match(text, /### 维度（enum 入参的 source）\n- d\.region\.code：大区编码，取值 east=华东、north=华北、south=华南、west=西部/);
    assert.ok((text.match(/- 样例：/g) ?? []).length >= 8, "每张表都有样例，最多两行");
  });

  it("能用的工具与已有的服务", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const tools = toolText(state.env);
    assert.match(tools, /^### 能用的工具\nsql、formula、expr、protocol、render、script。\n/);
    const services = await servicesText(state);
    assert.match(services, /^### 已有的服务\n- sales\.region\.summary「各大区销售汇总」/);
    assert.match(services, /，v\d+ 生效中，可以被调用）：/);
    assert.match(services, /  入参：months（整数，默认 12）、region（枚举，d\.region\.code）；输出：items；暴露：GET \/v1\/sales\/region-summary/);
  });

  it("能用的工具跟着环境走：有渲染目标才教 render，登记了出站白名单才教 http，沙箱通过自检才教 script；放行演示接口时环境信息里写明参数与返回", async () => {
    const plain = toolText((await createConsoleState({ history: false, now: FIXED_NOW })).env);
    assert.equal(plain, ["### 能用的工具", "sql、formula、expr、protocol、render、script。", "render：把上一步的表格或文本做成文件，能做的格式有 md、html、txt、csv、xlsx、docx、pptx、pdf、parquet、svg、png。", "script：写一小段 javascript 处理 sql 与 formula 表达不了的逻辑；in 引用的表格按行数组传入，代码写 export default async function ({ 入参名 }) { return { out: … }; }。", "http、llm 不要写（环境里没有，或不由对话生成）。"].join("\n"));
    assert.doesNotMatch(catalogText(FIXED_NOW()), /外部接口/);
    const handle = await startConsole({ history: false, port: 0, outbound: ["http://127.0.0.1:8788/demo-api/"] });
    try {
      const env = handle.state.env;
      assert.deepEqual([...(env.outboundPrefixes ?? [])], ["http://127.0.0.1:8788/demo-api/"], "白名单登记的地址前缀进校验环境");
      const tools = toolText(env);
      assert.match(tools, /^### 能用的工具\nsql、formula、expr、protocol、render、script、http。\n/);
      assert.match(tools, /http：调用外部接口，只放行这些地址前缀：http:\/\/127\.0\.0\.1:8788\/demo-api\/。/);
      assert.match(tools, /llm 不要写/);
      const catalog = catalogText(FIXED_NOW(), env);
      assert.match(catalog, /### 外部接口（http 步骤只能访问放行的地址前缀）\n- GET http:\/\/127\.0\.0\.1:8788\/demo-api\/exchange-rate\?date=YYYY-MM-DD&base=USD：/);
      assert.match(catalog, /\n- GET http:\/\/127\.0\.0\.1:8788\/demo-api\/holidays\?month=YYYY-MM：/);
    } finally {
      await handle.close();
    }
  });

  it("用户消息：环境、当前协议、历史、要求四段", () => {
    const text = turnText({ environment: "## 环境信息", current: { xml: QUERY_CUSTOMER_RANK, note: "保持它的 id" }, history: [{ role: "user", text: "做排行" }, { role: "agent", text: "写了排行" }], message: "加个缓存" });
    const order = ["## 环境信息", "### 当前协议", "```xml", "### 之前的对话", "用户：做排行", "智能体：写了排行", "### 这次的要求\n加个缓存"].map((mark) => text.indexOf(mark));
    assert.ok(order.every((at) => at >= 0), text);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.equal(turnText({ environment: "环境", history: [], message: "要求" }), "环境\n\n### 这次的要求\n要求");
  });
});

describe("模型版智能体：一轮对话", () => {
  let state: ConsoleState;

  const agentWith = (script: readonly string[]): ReturnType<typeof createModelAgent> & { client: MessagesClient & { requests: CompleteRequest[] } } => {
    const client = fakeClient(script);
    return Object.assign(createModelAgent({ client, model: "fake-model" }), { client });
  };

  before(async () => {
    state = await createConsoleState({ history: false, now: FIXED_NOW });
  });

  it("新建：模型写的协议经编译器通过，页面拿到草稿、预览、人话说明与历史", async () => {
    const agent = agentWith([reply("我来做客户销售排行。", QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"'), { done: ["按客户汇总销售额与订单数", "取前 N 名并算占比"], notDone: [] })]);
    const view = await agent.converse(state, "按客户汇总近 12 个月的销售额和订单数，取前 10 名", { mods: {} });
    assert.equal(view.mode, "create");
    assert.ok(view.xml?.includes('id="customer.top.sales"'));
    assert.deepEqual(view.preview?.issues, []);
    assert.deepEqual(view.understood, ["按客户汇总销售额与订单数", "取前 N 名并算占比"]);
    assert.deepEqual(view.missed, []);
    assert.match(view.reply, /我来做客户销售排行。[\s\S]*先在右侧调试/);
    assert.equal(view.draft.xml, view.xml);
    assert.equal(view.draft.history?.length, 2);
    assert.equal(view.draft.history?.[0]?.role, "user");
    assert.equal(view.draft.serviceId, undefined);
    assert.equal(view.spec?.[0]?.k, "服务");
    assert.match(view.spec?.find((line) => line.k === "数据来源")?.v ?? "", /^dw_sales\.dwd_customer_sales_monthly$/);
    assert.match(view.spec?.find((line) => line.k === "暴露")?.v ?? "", /GET \/v1\/customer\/sales-rank、MCP customer_sales_rank/);
    assert.deepEqual(view.changes, []);
    assert.ok((view.suggestions ?? []).length > 0);
    const request = agent.client.requests[0]?.messages[0]?.content ?? "";
    // 语义检索（D161）：命中时是召回资产，没命中回退全量目录——两条路径都得有环境信息
    assert.match(request, /## 环境信息|### 语义检索命中的资产/);
    assert.doesNotMatch(request, /### 当前协议/);
    assert.match(agent.client.requests[0]?.system ?? "", /## sql 步骤：用 <query>/);
    assert.equal(agent.info.kind, "model");
    assert.equal(agent.info.label, "模型版 · fake-model");
  });

  it("接着改：带上当前协议与历史，模型在它的基础上改", async () => {
    const agent = agentWith([reply("第一次", QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"')), reply("加了缓存。", `${QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"').replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>")}`, { done: ["缓存 5 分钟"], notDone: [] })]);
    const first = await agent.converse(state, "按客户汇总近 12 个月的销售额，取前 10 名，要能给大模型当工具用", { mods: {} });
    const second = await agent.converse(state, "结果缓存 5 分钟", first.draft);
    const request = agent.client.requests[1]?.messages[0]?.content ?? "";
    assert.match(request, /### 当前协议\n这是之前一起写的草稿，还没保存；在它的基础上改。/);
    assert.match(request, /### 之前的对话\n用户：按客户汇总近 12 个月的销售额，取前 10 名，要能给大模型当工具用\n智能体：第一次/);
    assert.match(request, /### 这次的要求\n结果缓存 5 分钟$/);
    assert.ok(second.xml?.includes('cacheTtl="5m"'));
    assert.equal(second.mode, "create");
    assert.equal(second.draft.history?.length, 4);
  });

  it("要的改动协议里已经有了：协议原样，回复里如实写明没有变化（模型的说明不一定如实）", async () => {
    const xml = QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"');
    // 模型嘴上说“加了”，协议却原样交回（只差空白）
    const agent = agentWith([reply("我来做。", xml), reply("我加了缓存。", xml.replace(/\n  /g, "\n    "))]);
    const first = await agent.converse(state, "按客户汇总近 12 个月的销售额，取前 10 名，要能给大模型当工具用", { mods: {} });
    const second = await agent.converse(state, "结果缓存 5 分钟", first.draft);
    assert.equal(second.xml, first.xml, "只差空白的协议按没改处理，页面不用重新调试");
    assert.match(second.reply, /我加了缓存。[\s\S]*说明：这一轮协议没有变化，你要的已经是现状，不用再改。/);
    assert.equal(agent.client.requests.length, 2, "不算需要修复的轮次，不追问模型");
    const changed = agentWith([reply("我来做。", xml), reply("加了缓存。", xml.replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>"))]);
    await changed.converse(state, "按客户汇总近 12 个月的销售额，取前 10 名，要能给大模型当工具用", { mods: {} });
    const real = await changed.converse(state, "结果缓存 5 分钟", { ...first.draft, xml });
    assert.doesNotMatch(real.reply, /协议没有变化/);
  });

  it("导出类需求：输出没标成 download、接口没用 returns 指向它时提醒模型一次；改了就不再提醒", async () => {
    const flow = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.export">
  <meta name="各大区销售导出"/>
  <inputs><param name="months" type="integer" label="统计月数" default="6" range="1,24"/></inputs>
  <flow>
    <step id="summary" tool="sql" datasource="dw_sales" maxRows="1000">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
        <order by="sales_amt desc"/>
      </query>
    </step>
    <step id="report" tool="render" from="summary" to="csv">
      <out name="report" type="file" media="text/csv"/>
    </step>
  </flow>`;
    const inline = `${flow}
  <outputs><output name="report" from="report.report"/></outputs>
  <expose><api method="GET" path="/v1/sales/region-export" rate="60/min"/></expose>
</protocol>`;
    const download = inline.replace('from="report.report"/>', 'from="report.report" as="download"/>').replace('rate="60/min"/>', 'rate="60/min" returns="report"/>');
    const obedient = agentWith([reply("做了。", inline), reply("补上了。", download)]);
    const view = await obedient.converse(state, "把各大区近 6 个月的销售额导出成 CSV 文件，提供下载", { mods: {} });
    assert.ok(view.xml?.includes('as="download"'));
    assert.equal(obedient.client.requests.length, 2, "提醒一次，模型改了");
    const reminder = obedient.client.requests[1]?.messages.at(-1)?.content ?? "";
    assert.match(reminder, /输出「report」还是 inline[\s\S]*as 写在 <output> 上，不写在 <api> 上/);
    assert.match(reminder, /没有接口用 returns 指向「report」/);
    const right = agentWith([reply("做了。", download)]);
    await right.converse(state, "把各大区近 6 个月的销售额导出成 CSV 文件，提供下载", { mods: {} });
    assert.equal(right.client.requests.length, 1, "一次写对就不提醒");
    // 需求没说要文件时不管交付方式；点名修改已有服务时也不拿这一条打扰
    const plain = agentWith([reply("做了。", QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.performance"'))]);
    await plain.converse(state, "各大区近 12 个月的销售汇总和目标达成率", { mods: {} });
    assert.equal(plain.client.requests.length, 1);
    assert.deepEqual(missingDelivery("导出成 CSV", undefined), []);
  });

  it("需求要了的暴露方式不能漏：说了“每分钟统计”却没写 <schedule>，提醒模型一次；写全了就不提醒", async () => {
    const base = QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"');
    const withSchedule = base.replace("  </expose>", '    <schedule cron="* * * * *" tz="Asia/Shanghai"><arg name="topN">5</arg></schedule>\n  </expose>');
    const forgetful = agentWith([reply("做了。", base), reply("补上了。", withSchedule)]);
    const view = await forgetful.converse(state, "每分钟统计一次销售额最高的前 5 个客户，要能给大模型当工具用", { mods: {} });
    assert.ok(view.xml?.includes("<schedule"));
    assert.equal(forgetful.client.requests.length, 2, "提醒一次，模型补了");
    assert.match(forgetful.client.requests[1]?.messages.at(-1)?.content ?? "", /需求里要了定时、每天几点、每隔多久，协议的 <expose> 里却没有 <schedule>：按需求加上/);
    const complete = agentWith([reply("做了。", withSchedule)]);
    await complete.converse(state, "每分钟统计一次销售额最高的前 5 个客户，要能给大模型当工具用", { mods: {} });
    assert.equal(complete.client.requests.length, 1, "写全了就不提醒");
    assert.deepEqual(missingExposure("每天早上八点生成", loadXml(base).doc), ["schedule"]);
    assert.deepEqual(missingExposure("各大区销售汇总", loadXml(base).doc), []);
  });

  it("对话进度流：阶段、模型正文增量与每轮的协议都往外报（决策 D155）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const xml = QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.performance"');
    const client = fakeClient([reply("我来做。", xml)]);
    const original = client.complete.bind(client);
    client.complete = async (req) => {
      req.onText?.("我来");
      req.onText?.("做。");
      return original(req);
    };
    const agent = createModelAgent({ client, model: "fake", style: "query" });
    const events: string[] = [];
    const view = await agent.converse(state, "各大区近 12 个月的销售汇总", { mods: {} }, (event) => {
      events.push(
        event.kind === "stage" ? `stage:${event.stage}:${event.round}`
          : event.kind === "text" ? `text:${event.text}`
          : event.kind === "thinking" ? `thinking:${event.text}`
          : `artifact:${event.round}:${event.xml === undefined ? "none" : "xml"}`,
      );
    });
    assert.ok(view.xml !== undefined);
    assert.ok(events.some((event) => event.startsWith("stage:thinking:")), `有思考阶段：${events.join(" | ")}`);
    assert.ok(events.some((event) => event.startsWith("text:")), "模型正文增量也报");
    assert.ok(events.includes("artifact:1:xml"), "第一轮的协议报出来");
    assert.ok(events.some((event) => event.startsWith("stage:compiling:")), "编译阶段报出来");
    assert.ok(events.some((event) => event.startsWith("stage:testing:")), "试运行阶段报出来");
    assert.ok(events.some((event) => event.startsWith("stage:inspecting:")), "核对阶段报出来");
    assert.ok(events.findIndex((event) => event.startsWith("stage:thinking")) < events.findIndex((event) => event.startsWith("stage:compiling")), "顺序：先思考再编译");
  });

  it("试运行用登录用户的身份做权限判定（D167）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const principals: unknown[] = [];
    const original = state.runtime.runDebug.bind(state.runtime);
    state.runtime.runDebug = async (input) => {
      principals.push(input.principal);
      return original(input);
    };
    const agent = agentWith([reply("我来做。", QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.scope3"'))]);
    const principal = { kind: "caller" as const, caller: { id: "s00807290", roles: [], isAdmin: true, credentials: {} } };
    const view = await agent.converse(state, "各大区近 12 个月的销售汇总和目标达成率", { mods: {} }, undefined, principal);
    assert.ok(view.xml !== undefined);
    assert.ok(principals.length > 0, "试运行发生过");
    for (const got of principals) {
      assert.equal((got as { kind: string }).kind, "caller", "不是 owner debug");
      assert.equal((got as { caller: { id: string } }).caller.id, "s00807290");
    }
  });

  it("回复附试运行样例：内部公开的服务把真实的前 3 行带给用户（决策 D160）", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const xml = QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.performance2"');
    const agent = agentWith([reply("我来做。", xml)]);
    const view = await agent.converse(state, "各大区近 12 个月的销售汇总和目标达成率", { mods: {} });
    assert.ok(view.xml !== undefined);
    assert.match(view.reply, /试运行结果样例/);
    assert.match(view.reply, /- items：\d+ 行（列：region_code、amount、last_year_amount、yoy）/);
    assert.match(view.reply, /(east|north|south|west)、\d+、\d+、/);
  });

  it("机密级的服务不把值附进回复：只指路到调试面板", async () => {
    const state = await createConsoleState({ history: false, now: FIXED_NOW });
    const confidential = `<protocol xmlns="urn:dsp:protocol:2" id="contact.phone.lookup">
  <meta name="客户联系电话" risk="confidential"/>
  <inputs><param name="keyword" type="string" label="客户名称关键字" default=""/></inputs>
  <flow>
    <step id="contacts" tool="sql" datasource="dw_sales" maxRows="10">
      <query>
        <from table="dwd_customer_contact"/>
        <dim name="customer_name"/>
        <dim name="contact_phone"/>
        <order by="customer_name"/>
      </query>
    </step>
  </flow>
  <outputs><output name="items" from="contacts"/></outputs>
</protocol>`;
    const agent = agentWith([reply("做了。", confidential)]);
    const view = await agent.converse(state, "查客户联系电话", { mods: {} });
    assert.ok(view.xml !== undefined, "机密协议不暴露也能编译（控制台内用）");
    assert.doesNotMatch(view.reply, /试运行结果样例/, "机密值不进对话");
    assert.match(view.reply, /不进对话/);
  });

  it("说“去掉 MCP”是在说不要它：不算要了，不能反过来提醒模型把它加上；真要了的才算", () => {
    const base = QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"');
    const withMcp = loadXml(base).doc;
    const apiOnly = loadXml(base.replace(/\s*<mcp[^>]*\/>/, "")).doc;
    assert.ok(apiOnly?.expose.every((item) => item.kind === "api"), "样例去掉 MCP 之后只剩接口");
    for (const said of ["修改各大区销售汇总：去掉 MCP，只保留 HTTP 接口", "不要 MCP 了", "把 MCP 工具取消", "MCP 撤掉，改成 HTTP 接口"]) {
      assert.equal(asksFor(said, "mcp"), false, said);
      assert.deepEqual(missingExposure(said, apiOnly), [], `${said}：不该提醒补 MCP`);
    }
    for (const said of ["改成走 MCP 给智能体用", "只提供 MCP", "加上 MCP，同时每天早上八点推送", "只保留 HTTP 接口，另外加个 MCP"]) assert.equal(asksFor(said, "mcp"), true, said);
    for (const said of ["MCP 改成 HTTP 接口", "MCP 和定时都去掉，只走接口"]) assert.equal(asksFor(said, "mcp"), false, said);
    assert.equal(asksFor("每天早上八点推送，去掉 MCP", "schedule"), true, "去掉的是 MCP，定时照算要了");
    for (const said of ["定时任务不要了，只保留接口", "去掉定时，其他不变"]) {
      assert.equal(asksFor(said, "schedule"), false, said);
      assert.deepEqual(missingExposure(said, apiOnly), [], `${said}：不该提醒加定时`);
    }
    // 协议里还留着需求说要去掉的：这个方向才是该提醒的
    assert.deepEqual(unwantedExposure("去掉 MCP，只保留 HTTP 接口", withMcp).map((item) => item.kind), ["mcp"]);
    assert.deepEqual(unwantedExposure("各大区销售汇总，给大模型当工具用", withMcp).map((item) => item.kind), [], "需求确实要了 MCP：不算多暴露");
  });

  it("模型判断做不了：没有协议，说明与没做的事带回来", async () => {
    const agent = agentWith(["协议只能读数据，不能删除。\n```json\n{\"done\": [], \"notDone\": [\"删除客户数据\"]}\n```"]);
    const view = await agent.converse(state, "把过期客户删掉", { mods: {} });
    assert.equal(view.xml, undefined);
    assert.equal(view.reply, "协议只能读数据，不能删除。");
    assert.deepEqual(view.missed, ["删除客户数据"]);
    assert.deepEqual(view.understood, []);
    assert.equal(agent.client.requests.length, 1);
  });

  it("新建时 id 撞上已有服务：提醒模型换一个；换了按新建走，没换按出新一版处理并在回复里说明；点名修改时不提醒", async () => {
    const clashing = QUERY_REGION_SUMMARY;
    const renamed = clashing.replace('id="sales.region.summary"', 'id="sales.region.performance"').replaceAll("/v1/sales/region-summary", "/v1/sales/region-performance");
    const obedient = agentWith([reply("我来做。", clashing), reply("换了一个 id。", renamed)]);
    const view = await obedient.converse(state, "各大区近 12 个月的销售汇总和目标达成率，按销售额从高到低排", { mods: {} });
    assert.equal(view.mode, "create", "换了 id 就是新建");
    assert.ok(view.xml?.includes('id="sales.region.performance"'));
    assert.equal(view.draft.serviceId, undefined);
    assert.deepEqual(view.changes, []);
    assert.equal(obedient.client.requests.length, 2, "提醒一次，模型改了 id");
    assert.match(obedient.client.requests[1]?.messages.at(-1)?.content ?? "", /id「sales\.region\.summary」已经是已有服务「各大区销售汇总」的 id。这是新建服务：换一个没被占用的 id/);
    const stubborn = agentWith([reply("我来做。", clashing)]);
    const kept = await stubborn.converse(state, "各大区近 12 个月的销售汇总和目标达成率", { mods: {} });
    assert.equal(kept.mode, "upgrade", "提醒后仍撞：按给已有服务出新一版处理");
    assert.equal(kept.draft.serviceId, REGION_SUMMARY);
    assert.match(kept.reply, /按给它出新一版处理（当前 v\d+），完成后会成为它的新版本/);
    const editing = agentWith([reply("改了描述。", clashing.replace('tags="销售,大区"', 'tags="销售,大区,汇总"'))]);
    const upgraded = await editing.converse(state, "加一个汇总标签", { mods: {}, serviceId: REGION_SUMMARY });
    assert.equal(upgraded.mode, "upgrade");
    assert.equal(editing.client.requests.length, 1, "点名了要改的服务，不算撞 id，不提醒");
  });

  it("配了缓存却缓存不了（协议里引用了时钟）：提醒模型一次，改成相对时间后不再提醒；没改的草稿带着告警交给页面", async () => {
    const fresh = QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.annual"').replaceAll("/v1/sales/region-summary", "/v1/sales/region-annual");
    const clock = fresh.replace('dateFormat(periodStart("month", inputs.months), "YYYY-MM")', "dateFormat(ctx.now, 'YYYY-MM')").replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>");
    const fixed = fresh.replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>");
    const obedient = agentWith([reply("做了。", clock), reply("改成相对时间了。", fixed)]);
    const view = await obedient.converse(state, "今年的各大区销售汇总，结果缓存 5 分钟", { mods: {} });
    assert.ok(view.xml?.includes('periodStart("month", inputs.months)'));
    assert.doesNotMatch(view.xml ?? "", /ctx\.now/);
    assert.deepEqual(view.preview?.warnings, []);
    assert.equal(obedient.client.requests.length, 2, "提醒一次，模型改掉了");
    assert.match(obedient.client.requests[1]?.messages.at(-1)?.content ?? "", /协议配了缓存时长（cacheTtl），但表达式里引用了时钟 ctx\.now 或请求号 ctx\.requestId，结果缓存不会生效。/);
    const stubborn = agentWith([reply("做了。", clock)]);
    const kept = await stubborn.converse(state, "今年的各大区销售汇总，结果缓存 5 分钟", { mods: {} });
    assert.equal(stubborn.client.requests.length, 2);
    assert.match(kept.xml ?? "", /ctx\.now/);
    assert.deepEqual(kept.preview?.warnings.map((item) => [item.code, item.path]), [["SEMANTIC", "policies"]], "没改：告警随草稿的预览给页面，不拦");
    assert.equal(kept.preview?.facts?.nondeterministic, true, "页面据此写“不缓存（引用了时钟或请求号）”");
  });

  /** 只取了 11 月一期：lag 取不到 10 月，环比整列都是空值。编译与试运行都拦不住，只能看结果（评测里的 c17）。 */
  const SINGLE_PERIOD_MOM = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.mom">
  <meta name="各大区销售环比" description="指定月份相对上一个月的环比增长率"/>
  <inputs/>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <win func="lag" name="last_month_amt" of="sales_amt" partitionBy="region_code" order="month asc" offset="1"/>
        <where><range name="month" grain="month" from="2026-11" to="2026-11" format="month"/></where>
      </query>
    </step>
    <step id="summary" tool="formula" from="monthly">
      <derive name="mom"><![CDATA[ last_month_amt == null ? null : round(sales_amt / last_month_amt - 1, 4) ]]></derive>
    </step>
  </flow>
  <outputs><output name="items" from="summary"/></outputs>
  <expose><api method="GET" path="/v1/sales/region-mom" rate="60/min"/></expose>
</protocol>`;
  const MOM_REQUEST = "各大区 2026 年 11 月的销售额对 10 月的环比增长率";

  it("试运行通过但输出里有整列为空的列：提醒模型检查一次，它坚持原样就照收，并把可疑之处告诉用户", async () => {
    const client = fakeClient([reply("做了环比。", SINGLE_PERIOD_MOM), reply("确认过，这是预期的。", SINGLE_PERIOD_MOM)]);
    let summary: GenerationSummary | undefined;
    const agent = createModelAgent({ client, model: "fake-model", onGeneration: (got) => { summary = got; } });
    const view = await agent.converse(state, MOM_REQUEST, { mods: {} });
    assert.equal(client.requests.length, 2);
    assert.match(client.requests[1]?.messages.at(-1)?.content ?? "", /用默认入参试运行也跑通了，但有 \d+ 处请你核对/);
    assert.match(client.requests[1]?.messages.at(-1)?.content ?? "", /列 last_month_amt 在所有行里都是空值/);
    assert.match(view.reply, /已用默认入参试运行通过。先在右侧调试，满意后点「完成」。/);
    assert.match(view.reply, /提醒：试运行的结果里[\s\S]*列 mom 在所有行里都是空值/);
    // 提醒的那一轮不算“按反馈改”
    assert.doesNotMatch(view.reply, /改了 \d+ 轮/);
    assert.equal(summary?.reminded, true);
    assert.equal(summary?.rounds, 2);
    assert.equal(summary?.firstClean, false);
  });

  it("提醒之后模型把上一期取进来：用改后的协议，回复里不再提醒", async () => {
    const fixed = SINGLE_PERIOD_MOM
      .replace('from="2026-11" to="2026-11"', 'from="2026-10" to="2026-11"')
      .replace('<derive name="mom">', '<filter><![CDATA[ month == "2026-11" ]]></filter>\n      <derive name="mom">');
    const agent = agentWith([reply("做了环比。", SINGLE_PERIOD_MOM), reply("多取了一期。", fixed)]);
    const view = await agent.converse(state, MOM_REQUEST, { mods: {} });
    assert.equal(agent.client.requests.length, 2);
    assert.ok(view.xml?.includes('from="2026-10"'));
    assert.match(view.reply, /已用默认入参试运行通过/);
    assert.doesNotMatch(view.reply, /提醒：/);
    assert.doesNotMatch(view.reply, /改了 \d+ 轮/);
  });

  it("新建时多暴露了需求没要的 MCP：提醒模型一次，去掉之后照常；话里要了就不提醒", async () => {
    const apiOnly = QUERY_CUSTOMER_RANK.replace(/^\s*<mcp [^\n]*\n/m, "");
    const agent = agentWith([reply("做了排行。", QUERY_CUSTOMER_RANK), reply("去掉了 MCP。", apiOnly)]);
    const view = await agent.converse(state, "按客户汇总近 12 个月的销售额和订单数，取前 10 名", { mods: {} });
    assert.equal(agent.client.requests.length, 2);
    assert.match(agent.client.requests[1]?.messages.at(-1)?.content ?? "", /需求里没有提到给大模型、智能体当工具，协议的 <expose> 里却多了 <mcp>/);
    assert.doesNotMatch(view.xml ?? "", /<mcp\b/);
    assert.match(view.reply, /已用默认入参试运行通过/);
    assert.doesNotMatch(view.reply, /提醒：/);
    // 话里说了要给大模型当工具：不提醒。“每天的活动次数”里的“每天”是粒度，不算要了定时
    const fresh = QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"');
    const asked = agentWith([reply("做了排行。", fresh)]);
    const kept = await asked.converse(state, "按客户汇总近 12 个月的销售额和订单数，取前 10 名，要能给大模型当工具用", { mods: {} });
    assert.equal(asked.client.requests.length, 1, "MCP 是要了的、id 也没撞：不提醒");
    assert.match(kept.xml ?? "", /<mcp\b/);
    const daily = agentWith([reply("做了日报。", QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="crm.activity.daily"'))]);
    await daily.converse(state, "近 30 天每天的活动次数", { mods: {} });
    assert.equal(daily.client.requests.length, 2, "这句没要 MCP，协议里有，照样提醒");
  });

  it("网关失败：翻译成一句话的错误，不带请求内容", async () => {
    const client: MessagesClient = {
      async complete() {
        throw new ModelGatewayError("timeout", "180 秒内没有返回");
      },
    };
    const agent = createModelAgent({ client, model: "fake-model" });
    await assert.rejects(agent.converse(state, "做一个排行", { mods: {} }), (err: unknown) => {
      assert.ok(err instanceof Object && "code" in err);
      const error = err as unknown as { code: string; message: string };
      assert.equal(error.code, "TOOL");
      assert.match(error.message, /^模型网关在时限内没有返回：180 秒内没有返回$/);
      return true;
    });
  });
});

describe("模型版智能体：在已有服务上改", () => {
  let state: ConsoleState;
  let latestXml: string;
  let latestVersion: number;

  before(async () => {
    state = await createConsoleState({ history: false, now: FIXED_NOW });
    const versions = await state.runtime.registry.listVersions(REGION_SUMMARY);
    const latest = latestOf(versions);
    latestXml = latest?.xml ?? "";
    latestVersion = latest?.version ?? 0;
  });

  it("从详情页进来（空的一句话）：摆出当前版本，不调模型", async () => {
    const client = fakeClient(["不该被调用"]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "", { mods: {}, serviceId: REGION_SUMMARY });
    assert.equal(client.requests.length, 0);
    assert.equal(view.xml, latestXml);
    assert.equal(view.mode, "upgrade");
    assert.equal(view.baseVersion, latestVersion);
    assert.deepEqual(view.changes, []);
    assert.equal(view.draft.serviceId, REGION_SUMMARY);
    assert.equal(view.draft.xml, latestXml);
    assert.match(view.reply, /最新版本（v\d+）的协议。说改哪里/);
  });

  it("点名修改：保持 id，相对最新版本列出改动，原有的验收用例带过来", async () => {
    const changed = latestXml.replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>");
    const client = fakeClient([reply("加了 5 分钟缓存。", changed, { done: ["缓存 5 分钟"], notDone: [] })]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "修改各大区销售汇总：加 5 分钟缓存", { mods: {} });
    assert.ok(view.xml?.includes('cacheTtl="5m"'));
    assert.equal(view.mode, "upgrade");
    assert.equal(view.draft.serviceId, REGION_SUMMARY);
    assert.equal(view.baseVersion, latestVersion);
    assert.deepEqual((view.changes ?? []).map((change) => [change.kind, change.where, change.id]), [["mod", "meta", "policies"]]);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /这是「各大区销售汇总」的最新版本（v\d+）；保持它的 id/);
    assert.ok(request.includes(latestXml.trim()));
    assert.match(request, /各大区销售汇总」（最新 v\d+，v\d+ 生效中，可以被调用）/);
  });

  it("模型顺手改了步骤名（它交的草稿里没带旧用例）：当成问题喂回去，改回原名，旧用例才继续跑得通", async () => {
    const withTests = latestXml.replace('id="summary"', 'id="totals"').replace('from="summary"', 'from="totals"');
    assert.notEqual(withTests, latestXml);
    const renamed = withTests.replace(/\n  <tests>[\s\S]*<\/tests>/, "");
    assert.doesNotMatch(renamed, /<tests>/, "模型交的草稿不带用例，旧用例是之后带过来的");
    const fixed = latestXml.replace("</outputs>", "</outputs>\n  <policies cacheTtl=\"5m\"/>").replace(/\n  <tests>[\s\S]*<\/tests>/, "");
    const client = fakeClient([reply("加好了。", renamed), reply("把步骤名改回去了。", fixed)]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "修改各大区销售汇总：加 5 分钟缓存", { mods: {} });
    assert.equal(client.requests.length, 2);
    assert.match(client.requests[1]?.messages[2]?.content ?? "", /已有的验收用例「[^"]+」引用了步骤 "summary"/);
    assert.match(client.requests[1]?.messages[2]?.content ?? "", /不要改步骤的 id/);
    assert.ok(view.xml?.includes('id="summary"'));
    assert.ok(view.xml?.includes('cacheTtl="5m"'));
    assert.match(view.xml ?? "", /<case name="east-6-months"/, "旧用例带过来了");
    assert.deepEqual(view.preview?.issues, []);
    assert.doesNotMatch(view.reply, /沿用的旧用例/);
  });

  it("草稿里自己带了改名后的旧用例：编译器就会报，走的是普通的修复回路", async () => {
    const withTests = latestXml.replace('id="summary"', 'id="totals"').replace('from="summary"', 'from="totals"');
    const client = fakeClient([reply("加好了。", withTests)]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "修改各大区销售汇总：加 5 分钟缓存", { mods: {} });
    assert.equal(client.requests.length, 4, "假的模型每轮都交同一版：改满三轮停下");
    assert.match(client.requests[1]?.messages[2]?.content ?? "", /expect 的 from 引用了不存在的步骤 "summary"/);
    assert.ok((view.preview?.issues.length ?? 0) > 0);
  });

  it("用户要求删掉的入参：旧用例里引用它的那几条照旧带着（激活时会拦下），回复里点明", async () => {
    const noRegion = latestXml.split("\n").filter((line) => !line.includes('type="enum"') && !line.includes("when=\"inputs.region\"")).join("\n");
    assert.ok(!noRegion.includes('<param name="region" type'));
    const client = fakeClient([reply("去掉了大区入参。", noRegion, { done: ["去掉大区入参"], notDone: [] })]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "修改各大区销售汇总：去掉大区入参", { mods: {} });
    assert.equal(client.requests.length, 1, "删入参是用户要求的，不算问题");
    assert.ok(view.xml !== undefined && !/<inputs>[\s\S]*?name="region"[\s\S]*?<\/inputs>/.test(view.xml), "入参声明里没有 region 了");
    assert.match(view.xml ?? "", /<param name="region">east<\/param>/, "旧用例原样带着");
    assert.match(view.reply, /沿用的旧用例有 \d+ 处在新版本下对不上（「[^」]+」引用了入参 "region"）/);
  });

  it("模型改了 id：当成另一个服务的新建，不碰原来的", async () => {
    const client = fakeClient([reply("我另起了一个。", QUERY_REGION_SUMMARY.replace('id="sales.region.summary"', 'id="sales.region.summary.v2"'))]);
    const agent = createModelAgent({ client, model: "fake-model" });
    const view = await agent.converse(state, "各大区销售汇总再做一个带缓存的", { mods: {}, serviceId: REGION_SUMMARY });
    assert.equal(view.mode, "create");
    assert.equal(view.draft.serviceId, undefined);
  });
});

describe("控制台接口：装了模型版智能体", () => {
  let handle: ConsoleHandle;
  let client: MessagesClient & { requests: CompleteRequest[] };
  const base = (): string => handle.url;

  before(async () => {
    client = fakeClient([reply("来了。", QUERY_CUSTOMER_RANK.replace('id="customer.sales.rank"', 'id="customer.top.sales"'))]);
    handle = await startConsole({ port: 0, history: false, now: FIXED_NOW, agent: createModelAgent({ client, model: "fake-model" }) });
  });
  after(async () => {
    await handle.close();
  });

  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`${base()}${path}`, {
      method,
      headers: { cookie: "dsp_session=alice-token", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") === true ? (JSON.parse(text) as unknown) : text };
  };

  it("会话里说明现在装的是哪一个智能体", async () => {
    const session = await call("GET", "/console/api/session");
    assert.equal(session.status, 200);
    const body = session.body as { agent: { kind: string; label: string; model: string; style: string; description: string }; notice: string };
    assert.deepEqual(body.agent, { kind: "model", label: "模型版 · fake-model", model: "fake-model", style: "query", description: body.agent.description });
    assert.match(body.notice, /接了模型网关（fake-model）/);
  });

  it("对话接口把页面带回的当前协议与历史交给智能体", async () => {
    const view = (await call("POST", "/console/api/agent/converse", { message: "按客户汇总近 12 个月的销售额，取前 10 名", draft: { mods: {} } })).body as ConverseView;
    assert.ok(view.xml?.includes('id="customer.top.sales"'));
    client.requests.length = 0;
    const second = (await call("POST", "/console/api/agent/converse", {
      message: "缓存 5 分钟",
      draft: { ...view.draft, history: [...(view.draft.history ?? []), { role: "bogus", text: "丢掉" }, { role: "agent", text: 1 }] },
    })).body as ConverseView;
    assert.ok(second.xml !== undefined);
    const request = client.requests[0]?.messages[0]?.content ?? "";
    assert.match(request, /### 当前协议/);
    assert.match(request, /### 之前的对话\n用户：按客户汇总近 12 个月的销售额，取前 10 名\n智能体：来了。\n\n### 这次的要求/);
    assert.doesNotMatch(request, /丢掉/);
    assert.equal(((second.draft as Draft).history ?? []).length, 4);
  });

  it("没装模型时还是离线规则版", async () => {
    const plain = await startConsole({ port: 0, history: false, now: FIXED_NOW });
    try {
      const response = await fetch(`${plain.url}/console/api/session`);
      const body = (await response.json()) as { agent: { kind: string; label: string }; notice: string };
      assert.deepEqual(body.agent.kind, "offline");
      assert.match(body.agent.label, /离线规则版/);
      assert.match(body.notice, /离线规则版，没有接模型网关/);
    } finally {
      await plain.close();
    }
  });
});
