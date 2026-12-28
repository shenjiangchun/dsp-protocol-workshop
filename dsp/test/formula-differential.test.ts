// 差分测试（决策 D48）：同一份逻辑，formula 在内存里算与演示数据源上的 SQL 算，结果要对得上。
// 用固定时钟让演示数据确定：参考 SQL 与协议里的相对时间表达式取到同一个窗口。
import assert from "node:assert/strict";
import test from "node:test";
import { createDemoRuntime, demoTableData } from "../src/adapters/demo.ts";
import { createDemoSql } from "../src/adapters/demo-sql.ts";

/** 固定时刻：2026-12-15。近 12 个完整月是 2025-12 到 2026-11；今年是 2026。 */
const NOW = new Date("2026-12-15T00:00:00Z");

// 参考引擎与运行期用同一份演示数据、同一个时刻
const sql = createDemoSql(demoTableData(NOW), () => NOW);
const runtime = createDemoRuntime({ now: () => NOW });

const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-9);

/** 表 → 按 region_code 索引的行。 */
const byRegion = (rows: readonly Record<string, unknown>[]): Map<string, Record<string, unknown>> =>
  new Map(rows.map((row) => [String(row.region_code), row]));

/** 走演示 SQL 引擎跑参考 SQL（方言 hive，跟协议里的 sql 步骤同一条路）。 */
async function reference(sqlText: string): Promise<Record<string, unknown>[]> {
  const result = await sql.query(sqlText, "dw_sales", 10_000);
  return result.table.rows;
}

test("差分：汇总与达成率（formula join+derive 对照一条 SQL）", async () => {
  const xml = `<protocol xmlns="urn:dsp:protocol:2" id="verify.diff.summary">
  <meta name="差分对照：汇总与达成率"/>
  <inputs><param name="months" type="integer" default="12" range="1,24"/></inputs>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000">
      <sql><![CDATA[
        SELECT region_code, SUM(sales_amt) AS amount
        FROM   dws_sales_region_monthly
        WHERE  month >= {{ dateFormat(periodStart("month", inputs.months), "YYYY-MM") }}
        GROUP  BY region_code
      ]]></sql>
    </step>
    <step id="target" tool="sql" datasource="dw_sales" maxRows="500">
      <sql><![CDATA[
        SELECT region_code, target_amt
        FROM   dim_sales_target
        WHERE  year = {{ dateFormat(periodStart("year", 1, 0, false), "YYYY") }}
      ]]></sql>
    </step>
    <step id="summary" tool="formula" from="monthly,target">
      <join left="monthly" right="target" on="region_code" type="left"/>
      <derive name="attainment"><![CDATA[ round(amount / target_amt * 12 / inputs.months, 4) ]]></derive>
    </step>
  </flow>
  <outputs><output name="items" from="summary"/></outputs>
</protocol>`;
  const run = await runtime.runDebug({ xml, inputs: { months: 12 } });
  assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
  const table = run.outputs.items?.value as { rows: Record<string, unknown>[] };

  const expected = byRegion(await reference(`
    SELECT m.region_code, m.amount, m.amount * 1.0 / t.target_amt AS attainment
    FROM   (SELECT region_code, SUM(sales_amt) AS amount
            FROM dws_sales_region_monthly WHERE month >= '2025-12' GROUP BY region_code) m
    JOIN   (SELECT region_code, target_amt FROM dim_sales_target WHERE year = '2026') t
    ON     m.region_code = t.region_code
  `));
  assert.ok(expected.size >= 4, `参考结果要有大区行，实际 ${expected.size}`);
  assert.equal(table.rows.length, expected.size, "行数一致");
  for (const row of table.rows) {
    const ref = expected.get(String(row.region_code));
    assert.ok(ref, `大区 ${String(row.region_code)} 在参考结果里`);
    assert.ok(near(Number(String(row.amount)), Number(ref.amount)), `${String(row.region_code)} 的 amount：formula ${String(row.amount)} vs SQL ${Number(ref.amount)}`);
    // formula 的 derive 是 round(…, 4)，参考侧同样取整到 4 位再比
    const attainmentExpected = Math.round(Number(ref.attainment) * 10_000) / 10_000;
    assert.ok(near(Number(String(row.attainment)), attainmentExpected), `${String(row.region_code)} 的 attainment：formula ${String(row.attainment)} vs SQL ${attainmentExpected}`);
  }
});

test("差分：占比（formula share 对照全表求和再相除）", async () => {
  const xml = `<protocol xmlns="urn:dsp:protocol:2" id="verify.diff.share">
  <meta name="差分对照：占比"/>
  <inputs><param name="months" type="integer" default="12" range="1,24"/></inputs>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000">
      <sql><![CDATA[
        SELECT region_code, SUM(sales_amt) AS amount
        FROM   dws_sales_region_monthly
        WHERE  month >= {{ dateFormat(periodStart("month", inputs.months), "YYYY-MM") }}
        GROUP  BY region_code
      ]]></sql>
    </step>
    <step id="share" tool="formula" from="monthly">
      <derive name="share" func="share"><![CDATA[ amount ]]></derive>
    </step>
  </flow>
  <outputs><output name="items" from="share"/></outputs>
</protocol>`;
  const run = await runtime.runDebug({ xml, inputs: { months: 12 } });
  assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
  const table = run.outputs.items?.value as { rows: Record<string, unknown>[] };

  const expected = byRegion(await reference(`
    SELECT region_code, SUM(sales_amt) AS amount
    FROM dws_sales_region_monthly WHERE month >= '2025-12' GROUP BY region_code
  `));
  const total = [...expected.values()].reduce((sum, row) => sum + Number(row.amount), 0);
  assert.ok(total > 0);
  assert.equal(table.rows.length, expected.size);
  for (const row of table.rows) {
    const ref = expected.get(String(row.region_code));
    assert.ok(ref);
    const shareExpected = Number(ref.amount) / total;
    assert.ok(near(Number(String(row.share)), shareExpected), `${String(row.region_code)} 的 share：formula ${String(row.share)} vs SQL ${shareExpected}`);
  }
});
