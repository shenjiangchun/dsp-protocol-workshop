// 重复识别（registry/similar.ts）：画像的折算、四路信号各自的算法、过线与排序、排除自己。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findSimilar, idStem, keywordsOf, profileOf, SIMILAR_MIN, SIMILAR_WEIGHT } from "../src/registry/similar.ts";
import type { SimilarProfile } from "../src/registry/similar.ts";
import { loadProtocol } from "../src/protocol/load.ts";

const REGISTRY = new Map<string, string[]>([
  ["dws_sales_region_monthly", ["region_code", "month", "sales_amt"]],
  ["dwd_customer_sales_monthly", ["customer_code", "customer_name", "region_code", "month", "sales_amt", "order_cnt"]],
]);

/** 一份只够折画像的协议：没有 sql 时是一个 expr 步骤（不查表）。 */
function xml(body: { id: string; name: string; description?: string; tags?: string; intent?: string; table?: string; datasource?: string; api?: string; method?: string }): string {
  const sql = body.table === undefined ? undefined : `    <step id="q" tool="sql" datasource="${body.datasource ?? "dw_sales"}">\n      <query>\n        <from table="${body.table}"/>\n        <dim name="region_code"/>\n      </query>\n    </step>\n`;
  return (
    `<protocol xmlns="urn:dsp:protocol:2" id="${body.id}">\n` +
    `  <meta name="${body.name}"${body.description === undefined ? "" : ` description="${body.description}"`}${body.tags === undefined ? "" : ` tags="${body.tags}"`}/>\n` +
    `  <inputs/>\n` +
    (body.intent === undefined ? "" : `  <intent><question>${body.intent}</question></intent>\n`) +
    `  <flow>\n${sql ?? '    <step id="expr" tool="expr"><expr>1</expr></step>\n'}  </flow>\n` +
    `  <outputs>\n    <output name="items" from="${sql === undefined ? "expr" : "q"}"/>\n  </outputs>\n` +
    (body.api === undefined ? "" : `  <expose>\n    <api method="${body.method ?? "GET"}" path="${body.api}"/>\n  </expose>\n`) +
    `</protocol>\n`
  );
}

function profile(body: Parameters<typeof xml>[0], extra: Partial<SimilarProfile> = {}): SimilarProfile {
  const loaded = loadProtocol(xml(body));
  assert.deepEqual(loaded.errors, [], "测试用的协议要能解析");
  const result = profileOf(loaded.doc, extra, { registry: REGISTRY });
  assert.ok(result !== undefined);
  return result;
}

const summary = profile({ id: "sales.region.summary", name: "各大区销售汇总", description: "按大区汇总近 N 个月销售额、同比与目标达成率", tags: "销售,大区", intent: "各大区的销售情况怎么样", table: "dws_sales_region_monthly", api: "/v1/sales/region-summary" }, { status: "active", version: 2 });
const rank = profile({ id: "customer.sales.rank", name: "客户销售排行", description: "按客户汇总近 N 个月销售额与订单数，取前 N 名", tags: "销售,客户", table: "dwd_customer_sales_monthly", api: "/v1/customer/sales-rank" }, { status: "active", version: 1 });
const contact = profile({ id: "customer.contact.detail", name: "客户联系明细", description: "按客户或联系人关键字查最近联系记录" }, { status: "draft", version: 1 });
const existing = [summary, rank, contact];

/** 与已有服务的文字、标识都无关的草稿：只剩要测的那一路信号。 */
const plain = (id: string): { name: string; description: string } => ({ name: "alpha beta", description: "gamma delta zeta" });

describe("重复识别：画像", () => {
  it("从协议折出标识、名称、描述、标签、数据源、表、接口、意图问题；状态与版本号原样带着", () => {
    assert.deepEqual(summary, {
      id: "sales.region.summary",
      name: "各大区销售汇总",
      description: "按大区汇总近 N 个月销售额、同比与目标达成率",
      tags: ["销售", "大区"],
      datasources: ["dw_sales"],
      tables: [{ datasource: "dw_sales", table: "dws_sales_region_monthly" }],
      apis: [{ method: "GET", path: "/v1/sales/region-summary" }],
      questions: ["各大区的销售情况怎么样"],
      status: "active",
      version: 2,
    });
    assert.deepEqual(profile({ id: "a.b.c", name: "n" }).questions, []);
    assert.equal(profileOf(undefined), undefined);
  });
});

describe("重复识别：各路信号", () => {
  it("表：同一个数据源的同名表算同一张表，重叠度 1 时就是表的权重；换了数据源就不算同一张", () => {
    const sameTable = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), table: "dws_sales_region_monthly" });
    const [candidate] = findSimilar(sameTable, [summary]);
    assert.ok(candidate !== undefined);
    assert.equal(candidate.serviceId, "sales.region.summary");
    assert.equal(candidate.score, SIMILAR_WEIGHT.tables);
    assert.deepEqual(candidate.signals, ["查同样的表：dw_sales.dws_sales_region_monthly"]);
    assert.equal(candidate.reason, "查同样的表：dw_sales.dws_sales_region_monthly");
    assert.deepEqual([candidate.name, candidate.status, candidate.version], ["各大区销售汇总", "active", 2]);
    const otherSource = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), table: "dws_sales_region_monthly", datasource: "dw_sales_b" });
    assert.deepEqual(findSimilar(otherSource, [summary]), []);
  });

  it("表：重叠度按较少的一边算——草稿两张表都已有、或已有两张草稿只有一张", () => {
    const both = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), table: "dws_sales_region_monthly" });
    // 草稿只查一张表，已有的也只查这一张：重叠度 1；再把草稿的表换成另一张（没有交集）就是 0
    assert.equal(findSimilar(both, [summary])[0]?.score, SIMILAR_WEIGHT.tables);
    const none = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), table: "dwd_customer_sales_monthly" });
    assert.equal(findSimilar(none, [summary])[0], undefined);
  });

  it("接口：方法相同且路径相同记满分，路径参数的名字不计；方法不同不算", () => {
    const same = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v1/sales/region-summary" });
    assert.deepEqual(findSimilar(same, [summary]).map((item) => [item.score, item.reason]), [[SIMILAR_WEIGHT.path, "接口相同：GET /v1/sales/region-summary"]]);
    const paramMine = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v1/sales/region-summary/{code}" });
    const paramTheirs = { ...summary, apis: [{ method: "GET", path: "/v1/sales/region-summary/{id}" }] };
    assert.deepEqual(findSimilar(paramMine, [paramTheirs]).map((item) => item.signals), [["接口相同：GET /v1/sales/region-summary/{id}"]]);
    const post = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v1/sales/region-summary", method: "POST" });
    assert.deepEqual(findSimilar(post, [summary]), []);
  });

  it("接口：静态段有一半以上相同算相近（0.2），单独一路不过线，叠加表的信号才列出来", () => {
    const alike = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v1/sales/region-summary-v2" });
    assert.deepEqual(findSimilar(alike, [summary]), []);
    const alikeAndTable = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v1/sales/region-summary-v2", table: "dws_sales_region_monthly" });
    const [candidate] = findSimilar(alikeAndTable, [summary]);
    assert.ok(candidate !== undefined);
    assert.equal(candidate.score, SIMILAR_WEIGHT.tables + SIMILAR_WEIGHT.pathAlike);
    assert.deepEqual(candidate.signals, ["查同样的表：dw_sales.dws_sales_region_monthly", "接口路径相近：GET /v1/sales/region-summary"]);
    const unrelated = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), api: "/v2/crm/activity-summary" });
    assert.deepEqual(findSimilar(unrelated, [summary]), []);
  });

  it("标识：只差后缀记 0.6——.v2、_v2、结尾的 2、copy，大小写不计", () => {
    for (const id of ["sales.region.summary.v2", "sales.region.summary_v2", "sales.region.summary2", "sales.region.summarycopy"]) {
      const draft = profile({ id, ...plain(id) });
      const [candidate] = findSimilar(draft, [summary]);
      assert.ok(candidate !== undefined, `${id} 应被判为只差后缀`);
      assert.equal(candidate.score, SIMILAR_WEIGHT.idStem, id);
      assert.equal(candidate.reason, `标识只差后缀：sales.region.summary`, id);
    }
    // 加载器只认小写的标识，大写的写法进不了协议；画像可以手工拼，比较时同样不分大小写
    const upper = { ...profile({ id: "sales.region.summary.v2", ...plain("x") }), id: "SALES.REGION.SUMMARY.v2" };
    assert.equal(findSimilar(upper, [summary])[0]?.score, SIMILAR_WEIGHT.idStem);
  });

  it("标识：段落有一半以上相同记 0.15，单独不过线；加上文字重合一起过线", () => {
    const sameDomain = profile({ id: "sales.region.trend", ...plain("sales.region.trend") });
    assert.deepEqual(findSimilar(sameDomain, [summary]), []);
    const domainAndWords = profile({ id: "sales.region.trend", name: "各大区销售汇总（按月）", description: "alpha beta" });
    const [candidate] = findSimilar(domainAndWords, [summary]);
    assert.ok(candidate !== undefined);
    assert.ok(candidate.score >= SIMILAR_MIN);
    assert.deepEqual(candidate.signals, ["名称与描述关键词重合：各大区销售汇总", "标识同出一域：sales.region"]);
    const far = profile({ id: "crm.activity.summary", ...plain("crm.activity.summary") });
    assert.deepEqual(findSimilar(far, [summary]), []);
  });

  it("文字：名称与描述几乎相同（换了标识、不查表）也能过线；只共用“客户”两个字不会提示", () => {
    const twins = profile({ id: "dw.trend.month", name: "各大区销售汇总", description: "按大区汇总近 N 个月销售额、同比与目标达成率", tags: "销售,大区", intent: "各大区的销售情况怎么样" });
    const [candidate] = findSimilar(twins, [summary]);
    assert.ok(candidate !== undefined);
    assert.equal(candidate.score, SIMILAR_WEIGHT.text);
    assert.match(candidate.reason, /^名称与描述关键词重合：/);
    const barely = profile({ id: "dw.trend.month", name: "客户回款计划", description: "按季度列出每个客户的回款计划" });
    assert.deepEqual(findSimilar(barely, [contact]), []);
    assert.deepEqual(findSimilar(barely, [rank]), []);
  });
});

describe("重复识别：候选列表", () => {
  it("按相似度从高到低，并列时按标识；低于 SIMILAR_MIN 的不列；limit 截断", () => {
    // 草稿与汇总一模一样（表、接口、文字、标识主干都命中，封顶 1）；另一个已有的服务只与它查同一张表；
    // 排行、联系明细与它无关，不过线
    const draft = profile({ id: "sales.region.summary.v2", name: "各大区销售汇总", description: "按大区汇总近 N 个月销售额、同比与目标达成率", table: "dws_sales_region_monthly", api: "/v1/sales/region-summary" });
    const sameTableOnly = profile({ id: "dw.trend.month", ...plain("dw.trend.month"), table: "dws_sales_region_monthly" }, { status: "disabled", version: 4 });
    const list = findSimilar(draft, [...existing, sameTableOnly]);
    assert.deepEqual(list.map((item) => item.serviceId), ["sales.region.summary", "dw.trend.month"]);
    assert.deepEqual(list.map((item) => item.score), [1, SIMILAR_WEIGHT.tables]);
    assert.equal(list[0]?.signals.length, 4);
    assert.deepEqual(list[1]?.signals, ["查同样的表：dw_sales.dws_sales_region_monthly"]);
    assert.deepEqual(findSimilar(draft, [...existing, sameTableOnly], { limit: 1 }).map((item) => item.serviceId), ["sales.region.summary"]);
    // 并列按标识排：两个文字完全一样、标识无关的已有服务
    const tieDraft = profile({ id: "dw.trend.month", name: rank.name, description: rank.description, tags: "销售,客户" });
    const ties = [{ ...rank, id: "b.sales.rank", status: undefined, version: undefined }, { ...rank, id: "a.sales.rank", status: undefined, version: undefined }];
    assert.deepEqual(findSimilar(tieDraft, ties).map((item) => [item.serviceId, item.score]), [["a.sales.rank", SIMILAR_WEIGHT.text], ["b.sales.rank", SIMILAR_WEIGHT.text]]);
    assert.deepEqual(findSimilar(tieDraft, ties, { limit: 0 }), []);
  });

  it("排除自己：同标识的与 excludeId 指向的不参与——给已有服务出新版本不提示它自己", () => {
    const draft = { ...summary, status: undefined, version: undefined };
    assert.deepEqual(findSimilar(draft, existing), [], "同标识直接跳过");
    const renamed = { ...summary, id: "sales.region.summary.v2" };
    assert.deepEqual(findSimilar(renamed, existing).map((item) => item.serviceId), ["sales.region.summary"]);
    assert.deepEqual(findSimilar(renamed, existing, { excludeId: "sales.region.summary" }), []);
  });

  it("都不查表、没有接口、文字也无关时没有候选：空列表", () => {
    const fresh = profile({ id: "dw.trend.month", ...plain("dw.trend.month") });
    assert.deepEqual(findSimilar(fresh, existing), []);
    assert.deepEqual(findSimilar(fresh, []), []);
  });
});

describe("重复识别：小工具", () => {
  it("标识的主干：小写、抹平分隔符、去掉结尾的版本与副本类后缀（可以连着出现）；只去结尾的", () => {
    assert.equal(idStem("Sales.Region.Summary"), "salesregionsummary");
    assert.equal(idStem("sales.region.summary.v2"), "salesregionsummary");
    assert.equal(idStem("sales_region_summary_v2"), "salesregionsummary");
    assert.equal(idStem("sales-region-summary-v2.copy"), "salesregionsummary");
    assert.equal(idStem("sales.region.summary"), "salesregionsummary");
    assert.equal(idStem("sales.region.brief"), "salesregionbrief");
    assert.equal(idStem("订单.汇总.副本2"), "订单汇总");
    assert.equal(idStem("v2.sales"), "v2sales");
  });

  it("关键词：中文按相邻两个汉字、英文按单词，去掉填充词与纯数字，单个汉字保留", () => {
    assert.deepEqual([...keywordsOf("各大区近 12 个月的销售 TOP 10")].sort(), ["各大", "大区", "区近", "个月", "月的", "的销", "销售"].sort());
    assert.deepEqual([...keywordsOf("Sales-Rank by customer")].sort(), ["customer", "rank", "sales"]);
    const filled = keywordsOf("默认取前 10 名 TOP n");
    assert.ok(!filled.has("默认") && !filled.has("取前") && !filled.has("top") && !filled.has("n") && !filled.has("10"));
    assert.deepEqual([...keywordsOf("客户")], ["客户"]);
    assert.deepEqual([...keywordsOf("12 34")], []);
  });
});
