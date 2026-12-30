/**
 * 离线智能体的四个演示模板：每个模板是一段带槽位的协议，槽位由对话里认出的修改（Mods）填充。
 *
 * 这不是模型生成。模板与说法都是写死的，只用来在本机没有模型网关时把
 * “对话 → 协议 → 调试 → 完成”这条链路走通；接上模型网关之后页面与接口不变。
 *
 * 查数据一律用 <query> 声明：近 N 个月、近 N 天都是“已经走完的整期”，边界每次调用时算；
 * 能在数据源算的（聚合、窗口、名次、占比、取前 N）都在数据源算，比值、关联才放到 formula。
 */
import type { Mods, SpecLine, TemplateId } from "../types.ts";

export interface Template {
  id: TemplateId;
  serviceId: string;
  name: string;
  description: string;
  tags: string;
  datasource: string;
  tables: string[];
  /** 默认槽位。 */
  base: Mods;
  render(mods: Mods): string;
  describe(mods: Mods): SpecLine[];
}

/** XML 属性值转义。 */
export function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const open = (id: string, meta: string): string => `<protocol xmlns="urn:dsp:protocol:2" id="${esc(id)}">\n  ${meta}\n`;
const close = (): string => "</protocol>\n";

function policies(cache: string): string {
  return `  <policies cacheTtl="${cache}"/>\n\n`;
}

const sortOf = (mods: Mods, fallback: { field: string; desc: boolean }): { field: string; desc: boolean } => mods.sort ?? fallback;
const sortText = (sort: { field: string; desc: boolean }): string => `${sort.field} ${sort.desc ? "desc" : "asc"}`;

function exposeBlock(mods: Mods, fallbackPath: string, mcp: { tool: string; description: string }, fallbackRate: string): string {
  const lines: string[] = [];
  lines.push(`    <api method="GET" path="${esc(mods.apiPath ?? fallbackPath)}" rate="${esc(mods.rate ?? fallbackRate)}"/>`);
  if (mods.mcp !== false) lines.push(`    <mcp tool="${mcp.tool}" description="${esc(mcp.description)}"/>`);
  if (mods.schedule !== undefined) {
    lines.push(`    <schedule cron="${esc(mods.schedule.cron)}" tz="Asia/Shanghai">`);
    for (const [name, value] of Object.entries(mods.schedule.args)) lines.push(`      <arg name="${esc(name)}">${esc(value)}</arg>`);
    lines.push("    </schedule>");
  }
  return `  <expose>\n${lines.join("\n")}\n  </expose>\n`;
}

const cacheLine = (mods: Mods): string => (mods.cache === false ? "不缓存" : mods.cache ? `缓存 ${mods.cache}` : "不缓存（默认）");

// ───────────── 各大区销售汇总 ─────────────

const regionSummary: Template = {
  id: "regionSummary",
  serviceId: "sales.region.summary",
  name: "各大区销售汇总",
  description: "按大区汇总近 N 个月销售额、同比与目标达成率",
  tags: "销售,大区",
  datasource: "dw_sales",
  tables: ["dws_sales_region_monthly", "dim_sales_target"],
  base: { monthsDefault: 12, monthsRange: "1,24", region: true, attainment: true, apiPath: "/v1/sales/region-summary", rate: "120/min", mcp: true, sort: { field: "amount", desc: true } },
  render(mods: Mods) {
    const region = mods.region !== false;
    const attainment = mods.attainment !== false;
    const months = mods.monthsDefault ?? 12;
    const range = mods.monthsRange ?? "1,24";
    const sort = sortOf(mods, { field: "amount", desc: true });
    // 同比不用 lag 按行取同期（数据缺月会错位，决策 D177）：日期筛选全部在 SQL（range 的 offset 把同样的窗口往前推 12 期），
    // formula 只做派生关联键、join 与分组聚合。
    const regionCmp = region ? `          <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>\n` : "";
    const monthly = `    <step id="current" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months }}" format="month"/>
${regionCmp}        </where>
      </query>
    </step>
    <step id="prior" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months }}" offset="12" format="month"/>
${regionCmp}        </where>
      </query>
    </step>
    <step id="cur_keys" tool="formula" from="current">
      <derive name="pair_key"><![CDATA[ dateFormat(addMonths(concat(month, "-01"), -12), "YYYY-MM") ]]></derive>
    </step>
    <step id="prior_keys" tool="formula" from="prior">
      <derive name="pair_key"><![CDATA[ month ]]></derive>
      <derive name="last_year_amt"><![CDATA[ sales_amt ]]></derive>
    </step>
    <step id="base" tool="formula" from="cur_keys,prior_keys">
      <join left="cur_keys" right="prior_keys" on="region_code,pair_key" type="left" cardinality="many-to-one"/>
    </step>
`;
    const summary = attainment
      ? `    <step id="summary" tool="formula" from="base,target">
      <join left="base" right="target" on="region_code" type="left" cardinality="many-to-one"/>
      <aggregate by="region_code">
        <column func="sum" field="sales_amt"      as="amount"/>
        <column func="sum" field="last_year_amt"  as="last_year_amount"/>
        <column func="max" field="target"         as="target"/>
      </aggregate>
      <derive name="yoy"><![CDATA[ last_year_amount == null ? null : round(amount / last_year_amount - 1, 4) ]]></derive>
      <derive name="attainment"><![CDATA[ round(amount / target * 12 / inputs.months, 4) ]]></derive>
      <sort by="${sortText(sort)}"/>
    </step>
`
      : `    <step id="summary" tool="formula" from="base">
      <aggregate by="region_code">
        <column func="sum" field="sales_amt"     as="amount"/>
        <column func="sum" field="last_year_amt" as="last_year_amount"/>
      </aggregate>
      <derive name="yoy"><![CDATA[ last_year_amount == null ? null : round(amount / last_year_amount - 1, 4) ]]></derive>
      <sort by="${sortText(sort)}"/>
    </step>
`;
    return (
      open(this.serviceId, `<meta name="${esc(mods.name ?? this.name)}" description="${esc(mods.description ?? this.description)}" tags="${this.tags}"/>`) +
      `  <inputs>
    <param name="months" type="integer" label="统计月数" default="${months}" range="${range}"/>
${region ? `    <param name="region" type="enum" source="d.region.code" label="大区"/>\n` : ""}  </inputs>

  <flow>
${monthly}${attainment ? `
    <step id="target" tool="sql" datasource="dw_sales" maxRows="500" timeout="10s">
      <query>
        <from table="dim_sales_target"/>
        <dim name="region_code"/>
        <agg func="max" name="target" field="target_amt"/>
        <where><cmp name="year" op="eq" value="{{ dateFormat(periodStart('year', 1, 0, false), 'YYYY') }}"/></where>
      </query>
    </step>
` : ""}${summary}  </flow>

  <outputs>
    <output name="items" from="summary"/>
  </outputs>

` +
      (mods.cache ? policies(mods.cache) : "") +
      exposeBlock(mods, "/v1/sales/region-summary", { tool: "sales_region_summary", description: "各大区销售汇总、同比与目标达成率" }, "120/min") +
      close()
    );
  },
  describe(mods: Mods): SpecLine[] {
    return [
      { k: "数据源与表", v: "营销数仓 dw_sales：dws_sales_region_monthly、dim_sales_target" },
      { k: "入参", v: `months 统计月数（默认 ${mods.monthsDefault ?? 12}，范围 ${mods.monthsRange ?? "1,24"}）${mods.region !== false ? "；region 大区（可选）" : ""}` },
      { k: "计算", v: mods.attainment !== false ? "数据源按大区、月份汇总并取去年同月与今年目标；formula 关联目标、筛回近 N 个完整月，汇总后派生同比与达成率" : "数据源按大区、月份汇总并取去年同月；formula 筛回近 N 个完整月，汇总后派生同比" },
      { k: "排序", v: sortText(sortOf(mods, { field: "amount", desc: true })) },
      { k: "接口", v: `GET ${mods.apiPath ?? "/v1/sales/region-summary"}，限流 ${mods.rate ?? "120/min"}` },
      { k: "MCP", v: mods.mcp !== false ? "sales_region_summary" : "不暴露" },
      { k: "定时", v: mods.schedule ? mods.schedule.cron : "无" },
      { k: "缓存", v: cacheLine(mods) },
    ];
  },
};

// ───────────── 客户销售排行 ─────────────

const customerRank: Template = {
  id: "customerRank",
  serviceId: "customer.sales.rank",
  name: "客户销售排行",
  description: "按客户汇总近 N 个月销售额与订单数，取前 N 名",
  tags: "销售,客户",
  datasource: "dw_sales",
  tables: ["dwd_customer_sales_monthly"],
  base: { monthsDefault: 12, monthsRange: "1,24", region: true, topN: 10, apiPath: "/v1/customer/sales-rank", rate: "60/min", mcp: true, sort: { field: "sales_amt", desc: true } },
  render(mods: Mods) {
    const region = mods.region !== false;
    const sort = sortOf(mods, { field: "sales_amt", desc: true });
    return (
      open(this.serviceId, `<meta name="${esc(mods.name ?? this.name)}" description="${esc(mods.description ?? this.description)}" tags="${this.tags}"/>`) +
      `  <inputs>
    <param name="months" type="integer" label="统计月数" default="${mods.monthsDefault ?? 12}" range="${mods.monthsRange ?? "1,24"}"/>
${region ? `    <param name="region" type="enum" source="d.region.code" label="大区"/>\n` : ""}    <param name="topN" type="integer" label="取前几名" default="${mods.topN ?? 10}" range="1,100"/>
  </inputs>

  <flow>
    <step id="rank" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dwd_customer_sales_monthly"/>
        <dim name="customer_code"/>
        <dim name="customer_name"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <agg func="sum" name="order_cnt"/>
        <win func="share" name="share" of="sales_amt"/>
        <win func="rank" name="rnk" order="sales_amt desc"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months }}" format="month"/>
${region ? `          <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>\n` : ""}        </where>
        <having><cmp name="rnk" op="lte" value="{{ inputs.topN }}"/></having>
        <order by="${sortText(sort)}"/>
      </query>
    </step>
  </flow>

  <outputs>
    <output name="items" from="rank"/>
  </outputs>

` +
      (mods.cache ? policies(mods.cache) : "") +
      exposeBlock(mods, "/v1/customer/sales-rank", { tool: "customer_sales_rank", description: "按客户汇总销售额与订单数，取前 N 名" }, "60/min") +
      close()
    );
  },
  describe(mods: Mods): SpecLine[] {
    return [
      { k: "数据源与表", v: "营销数仓 dw_sales：dwd_customer_sales_monthly" },
      { k: "入参", v: `months 统计月数（默认 ${mods.monthsDefault ?? 12}，范围 ${mods.monthsRange ?? "1,24"}）${mods.region !== false ? "；region 大区（可选）" : ""}；topN 取前几名（默认 ${mods.topN ?? 10}）` },
      { k: "计算", v: "全部在数据源算：近 N 个完整月按客户汇总销售额与订单数，算占比与名次，取前 topN 名" },
      { k: "排序", v: sortText(sortOf(mods, { field: "sales_amt", desc: true })) },
      { k: "接口", v: `GET ${mods.apiPath ?? "/v1/customer/sales-rank"}，限流 ${mods.rate ?? "60/min"}` },
      { k: "MCP", v: mods.mcp !== false ? "customer_sales_rank" : "不暴露" },
      { k: "定时", v: mods.schedule ? mods.schedule.cron : "无" },
      { k: "缓存", v: cacheLine(mods) },
    ];
  },
};

// ───────────── 客户活动汇总 ─────────────

const crmActivity: Template = {
  id: "crmActivity",
  serviceId: "crm.activity.summary",
  name: "客户活动汇总",
  description: "按客户、活动类型、渠道汇总近 N 天的市场活动次数与花费",
  tags: "市场,活动",
  datasource: "ods_crm",
  tables: ["ods_crm_activity"],
  base: { daysDefault: 90, customer: true, apiPath: "/v1/crm/activity-summary", rate: "60/min", mcp: true, sort: { field: "cost_amt", desc: true } },
  render(mods: Mods) {
    const customer = mods.customer !== false;
    const sort = sortOf(mods, { field: "cost_amt", desc: true });
    return (
      open(this.serviceId, `<meta name="${esc(mods.name ?? this.name)}" description="${esc(mods.description ?? this.description)}" tags="${this.tags}"/>`) +
      `  <inputs>
    <param name="days" type="integer" label="统计天数" default="${mods.daysDefault ?? 90}" range="1,365"/>
${customer ? `    <param name="customer" type="string" label="客户编码"/>\n` : ""}  </inputs>

  <flow>
    <step id="activity" tool="sql" datasource="ods_crm" maxRows="10000" timeout="30s">
      <query>
        <from table="ods_crm_activity"/>
        <dim name="customer_code"/>
        <dim name="activity_type"/>
        <dim name="channel"/>
        <agg func="count" name="activity_cnt"/>
        <agg func="sum" name="cost_amt"/>
        <where>
          <range name="activity_date" grain="day" last="{{ inputs.days }}" format="date"/>
${customer ? `          <cmp name="customer_code" op="eq" value="{{ inputs.customer }}" when="inputs.customer"/>\n` : ""}        </where>
      </query>
    </step>

    <step id="summary" tool="formula" from="activity">
      <derive name="avg_cost"><![CDATA[ round(cost_amt / activity_cnt, 2) ]]></derive>
      <sort by="${sortText(sort)}"/>
    </step>
  </flow>

  <outputs>
    <output name="items" from="summary"/>
  </outputs>

` +
      (mods.cache ? policies(mods.cache) : "") +
      exposeBlock(mods, "/v1/crm/activity-summary", { tool: "crm_activity_summary", description: "按客户、活动类型、渠道汇总活动次数与花费" }, "60/min") +
      close()
    );
  },
  describe(mods: Mods): SpecLine[] {
    return [
      { k: "数据源与表", v: "CRM 贴源层 ods_crm：ods_crm_activity" },
      { k: "入参", v: `days 统计天数（默认 ${mods.daysDefault ?? 90}，范围 1,365）${mods.customer !== false ? "；customer 客户编码（可选）" : ""}` },
      { k: "计算", v: "数据源按客户、活动类型、渠道汇总近 N 个完整天的次数与花费；formula 派生单次活动平均花费" },
      { k: "排序", v: sortText(sortOf(mods, { field: "cost_amt", desc: true })) },
      { k: "接口", v: `GET ${mods.apiPath ?? "/v1/crm/activity-summary"}，限流 ${mods.rate ?? "60/min"}` },
      { k: "MCP", v: mods.mcp !== false ? "crm_activity_summary" : "不暴露" },
      { k: "定时", v: mods.schedule ? mods.schedule.cron : "无" },
      { k: "缓存", v: cacheLine(mods) },
    ];
  },
};

// ───────────── 客户联系明细（机密） ─────────────

const contactDetail: Template = {
  id: "contactDetail",
  serviceId: "customer.contact.detail",
  name: "客户联系明细",
  description: "按客户或联系人关键字查最近联系记录，含联系电话（机密列）",
  tags: "客户,联系",
  datasource: "dw_sales",
  tables: ["dwd_customer_contact"],
  base: { keyword: true },
  render(mods: Mods) {
    const keyword = mods.keyword !== false;
    return (
      open(this.serviceId, `<meta name="${esc(mods.name ?? this.name)}" description="${esc(mods.description ?? this.description)}" tags="${this.tags}" risk="confidential"/>`) +
      `  <inputs>
${keyword ? `    <param name="keyword" type="string" label="关键字：客户或联系人名称"/>\n` : ""}  </inputs>

  <flow>
    <step id="contacts" tool="sql" datasource="dw_sales" maxRows="2000" timeout="10s">
      <query>
        <from table="dwd_customer_contact"/>
        <dim name="customer_code"/>
        <dim name="customer_name"/>
        <dim name="contact_name"/>
        <dim name="title"/>
        <dim name="contact_phone"/>
        <dim name="last_contact_date"/>
${keyword ? `        <where>
          <or when="inputs.keyword">
            <cmp name="customer_name" op="contains" value="{{ inputs.keyword }}"/>
            <cmp name="contact_name" op="contains" value="{{ inputs.keyword }}"/>
          </or>
        </where>
` : ""}        <order by="last_contact_date desc"/>
      </query>
    </step>
  </flow>

  <outputs>
    <output name="items" from="contacts"/>
  </outputs>

` +
      close()
    );
  },
  describe(mods: Mods): SpecLine[] {
    return [
      { k: "数据源与表", v: "营销数仓 dw_sales：dwd_customer_contact（contact_phone 是机密列）" },
      { k: "入参", v: mods.keyword !== false ? "keyword 关键字（可选）" : "无" },
      { k: "计算", v: "一条只读查询，按最近联系时间倒序，最多 2000 行" },
      { k: "密级", v: "机密：须第二人激活" },
      { k: "暴露", v: "不对外暴露（协议规则：机密协议只能在控制台内调试与即席使用）" },
    ];
  },
};

export const TEMPLATES: Readonly<Record<TemplateId, Template>> = { regionSummary, customerRank, crmActivity, contactDetail };

export function templateOf(id: string | undefined): Template | undefined {
  return Object.values(TEMPLATES).find((template) => template.id === id);
}
