// 汇总模板的同比写法（决策 D177）：不用 lag 按行取同期，去年同月折算成关联键、与当月按键配对。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { TEMPLATES } from "../src/adapters/console/agent/templates.ts";
import { loadProtocol } from "../src/protocol/load.ts";
import { checkExpressions } from "../src/protocol/exprcheck.ts";

const xml = TEMPLATES.regionSummary.render(TEMPLATES.regionSummary.base);

describe("汇总模板：同比键关联（决策 D177）", () => {
  test("结构合法、表达式核对通过", () => {
    const loaded = loadProtocol(xml);
    assert.deepEqual(loaded.errors, []);
    assert.ok(loaded.doc !== undefined);
    assert.deepEqual(checkExpressions(loaded.doc), []);
  });

  test("不再用 win lag 按行取同期", () => {
    assert.ok(!xml.includes("<win"), "模板里不应再有 <win>");
  });

  test("日期筛选全部在 SQL：当期 range 用 last、同期用 offset 前推 12 期", () => {
    assert.match(xml, /<range name="month" grain="month" last="\{\{ inputs\.months \}\}" format="month"\/>/);
    assert.match(xml, /<range name="month" grain="month" last="\{\{ inputs\.months \}\}" offset="12" format="month"\/>/);
    assert.ok(!xml.includes("<filter"), "formula 里不应再有日期筛选");
  });

  test("去年同月折算成关联键，与当月按键配对", () => {
    assert.match(xml, /derive name="pair_key"><!\[CDATA\[ dateFormat\(addMonths\(concat\(month, "-01"\), -12\), "YYYY-MM"\) \]\]><\/derive>/);
    assert.match(xml, /join left="cur_keys" right="prior_keys" on="region_code,pair_key" type="left" cardinality="many-to-one"/);
  });

  test("目标表关联声明 many-to-one（决策 D176）", () => {
    assert.match(xml, /join left="base" right="target" on="region_code" type="left" cardinality="many-to-one"/);
  });

  test("输出列不变：region_code、amount、last_year_amount、yoy（attainment 时还有 target、attainment）", () => {
    const doc = loadProtocol(xml).doc;
    const summary = doc?.flow.find((node) => node.kind === "step" && node.id === "summary");
    assert.ok(summary !== undefined && summary.kind === "step");
    assert.ok(summary.body.kind === "formula");
    const aggs = summary.body.ops.filter((op) => op.op === "aggregate").flatMap((op) => (op.op === "aggregate" ? op.columns.map((column) => column.as) : []));
    assert.deepEqual(aggs, ["amount", "last_year_amount", "target"]);
  });
});
