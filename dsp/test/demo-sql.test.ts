// 演示数据源的方言改写：Hive、MySQL 里常见的写法，在 SQLite 上等价执行；字符串与注释里的不动。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { createDemoSql, translate } from "../src/adapters/demo-sql.ts";

const AT = new Date("2026-12-26T08:00:00Z");

describe("演示数据源：方言改写", () => {
  it("带小数位的定点小数转型按实数走：整数相除才不会取整", () => {
    assert.equal(translate("CAST(70 AS DECIMAL(38, 10)) / 265", AT), "CAST(70 AS REAL) * 1.0 / 265");
    assert.equal(translate("cast(sum(order_cnt) as decimal(18,2)) / sum(sales_amt)", AT), "CAST(sum(order_cnt) AS REAL) * 1.0 / sum(sales_amt)");
    assert.equal(translate("CAST(x AS NUMERIC(10, 4)) / y", AT), "CAST(x AS REAL) * 1.0 / y");
    // 没有小数位的、别的类型的，原样保留
    assert.equal(translate("CAST(x AS DECIMAL(18)) / y", AT), "CAST(x AS DECIMAL(18)) * 1.0 / y");
    assert.equal(translate("CAST(x AS CHAR(10))", AT), "CAST(x AS CHAR(10))");
    // 字符串里的不动
    assert.equal(translate("SELECT 'cast(1 as decimal(2, 1))'", AT), "SELECT 'cast(1 as decimal(2, 1))'");
  });

  it("left、right 换成 substr；LEFT JOIN 与字符串里的不算", () => {
    assert.equal(translate("LEFT(month, 7)", AT), "substr(month, 1, 7)");
    assert.equal(translate("right(name, 2)", AT), "substr(name, -2)");
    assert.equal(translate("SELECT 'left(a, 1)' FROM t LEFT JOIN u ON 1 = 1", AT), "SELECT 'left(a, 1)' FROM t LEFT JOIN u ON 1 = 1");
  });

  it("除号前乘 1.0：整数相除也得小数；字符串、注释里的除号不动", () => {
    assert.equal(translate("COUNT(*) / SUM(COUNT(*)) OVER ()", AT), "COUNT(*) * 1.0 / SUM(COUNT(*)) OVER ()");
    assert.equal(translate("a + b / c / d", AT), "a + b * 1.0 / c * 1.0 / d");
    assert.equal(translate("SELECT 'a/b' /* x/y */ FROM t -- p/q\nWHERE a / 2 = 1", AT), "SELECT 'a/b' /* x/y */ FROM t -- p/q\nWHERE a * 1.0 / 2 = 1");
  });

  it("真执行：整数相除得到小数", async () => {
    const sql = createDemoSql([{ datasource: "dw_sales", name: "t", columns: [{ name: "n", type: "number" }], rows: [{ n: 1 }, { n: 1 }, { n: 2 }] }]);
    try {
      const result = await sql.query("SELECT COUNT(*) AS c, COUNT(*) / 2 AS half FROM t", "dw_sales", 100);
      assert.equal(result.table.rows[0]?.c, 3);
      assert.equal(result.table.rows[0]?.half, 1.5, "3 / 2 在 Hive、MySQL 里是 1.5，SQLite 原本会取整成 1");
    } finally {
      sql.close();
    }
  });

  it("真执行：计数相除得到小数，left 取年份", async () => {
    const state = await createConsoleState({ history: false, now: () => AT });
    const xml = `<protocol xmlns="urn:dsp:protocol:2" id="try.demo.dialect">
  <meta name="试跑"/>
  <inputs/>
  <flow>
    <step id="out" tool="sql" datasource="ods_crm" maxRows="1000">
      <sql><![CDATA[
        SELECT channel, COUNT(*) AS cnt,
               CAST(COUNT(*) AS DECIMAL(38, 10)) / SUM(COUNT(*)) OVER () AS share,
               LEFT(MAX(activity_date), 4) AS sample_year
        FROM   ods_crm_activity
        GROUP  BY channel
        ORDER  BY channel
      ]]></sql>
    </step>
  </flow>
  <outputs><output name="items" from="out"/></outputs>
</protocol>`;
    const run = await state.runtime.runDebug({ xml, inputs: {} });
    assert.equal(run.status, "ok", JSON.stringify(run.issues));
    const table = run.outputs.items?.value as { rows: Record<string, unknown>[] } | undefined;
    const rows = table?.rows ?? [];
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.ok(Number(row.share) > 0 && Number(row.share) < 1, `占比应该是 0 到 1 之间的小数：${JSON.stringify(row)}`);
      assert.equal(row.sample_year, "2026");
    }
    assert.ok(Math.abs(rows.reduce((total, row) => total + Number(row.share), 0) - 1) < 1e-9);
  });
});
