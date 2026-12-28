/**
 * 提示词里的完整示例：声明式 <query>（首选）与手写 <sql>（逃生口；评测时也是对照组）各两份。
 *
 * 示例里只要有一处写错，模型就会跟着错，所以 test/model-prompt.test.ts 守着：每一份都要在演示环境里
 * 编译通过、零告警，并在演示数据源上运行通过。暴露方式也是示例教出来的：模型照抄示例里的 <expose>，
 * 所以示例只暴露“用户那句话”里要的东西——没说要给大模型用，就不写 <mcp>。
 */

/** 各大区近 N 个完整月的销售额与同比：纯 <query> 的单表写法（聚合、窗口、相对时间都在数据源上）；
    同源关联并成一条 SQL 的写法见 sql 风格的同一份示例。 */
export const QUERY_REGION_SUMMARY = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.summary">
  <meta name="各大区销售汇总" description="按大区汇总近 N 个完整月的销售额与同比" tags="销售,大区"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="enum" source="d.region.code" label="大区"/>
  </inputs>
  <flow>
    <!-- 同比要用到 12 个月前的数据：多取 12 个月，下一步再筛回近 N 个月 -->
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <win func="lag" name="last_year_amt" of="sales_amt" partitionBy="region_code" order="month asc" offset="12"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months + 12 }}" format="month"/>
          <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>
        </where>
      </query>
    </step>
    <step id="summary" tool="formula" from="monthly">
      <!-- 筛回近 N 个完整月，与 <range> 默认的算法一致 -->
      <filter><![CDATA[ month >= dateFormat(periodStart("month", inputs.months), "YYYY-MM") ]]></filter>
      <aggregate by="region_code">
        <column func="sum" field="sales_amt" as="amount"/>
        <column func="sum" field="last_year_amt" as="last_year_amount"/>
      </aggregate>
      <derive name="yoy"><![CDATA[ last_year_amount == null ? null : round(amount / last_year_amount - 1, 4) ]]></derive>
      <sort by="amount desc"/>
    </step>
  </flow>
  <outputs>
    <output name="items" from="summary"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/sales/region-summary" rate="120/min"/>
  </expose>
</protocol>`;

/** 客户销售排行：聚合、占比与名次都在数据源算，聚合之后按名次筛、排序、取前 N。用户要给大模型当工具用，所以多一个 <mcp>。 */
export const QUERY_CUSTOMER_RANK = `<protocol xmlns="urn:dsp:protocol:2" id="customer.sales.rank">
  <meta name="客户销售排行" description="按客户汇总近 N 个完整月的销售额与订单数，取前 N 名并算占比" tags="销售,客户"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="topN" type="integer" label="取前几名" default="10" range="1,100"/>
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
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
        <having><cmp name="rnk" op="lte" value="{{ inputs.topN }}"/></having>
        <order by="sales_amt desc"/>
      </query>
    </step>
  </flow>
  <outputs>
    <output name="items" from="rank"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/customer/sales-rank" rate="60/min"/>
    <mcp tool="customer_sales_rank" description="按客户汇总近 N 个完整月的销售额与订单数，取前 N 名"/>
  </expose>
</protocol>`;

/** 手写 SQL 版本的「各大区销售汇总」：在 query 版（销售额与同比）之上多带目标达成率——月度销售额与年度目标同一数据源，关联并成一条 SQL（决策 D02）。 */
export const SQL_REGION_SUMMARY = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.summary">
  <meta name="各大区销售汇总" description="按大区汇总近 N 个完整月的销售额、同比与目标达成率" tags="销售,大区"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="enum" source="d.region.code" label="大区"/>
  </inputs>
  <flow>
    <!-- 同比要用到 12 个月前的数据：多取 12 个月，下一步再筛回近 N 个月。
         月度销售额与年度目标都在 dw_sales 上：关联并成一条 SQL（决策 D02） -->
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <sql><![CDATA[
        SELECT m.region_code, m.month,
               SUM(m.sales_amt) AS sales_amt,
               LAG(SUM(m.sales_amt), 12) OVER (PARTITION BY m.region_code ORDER BY m.month) AS last_year_amt,
               MAX(t.target_amt) AS target
        FROM   dws_sales_region_monthly m
        JOIN   dim_sales_target t ON m.region_code = t.region_code AND t.year = {{ dateFormat(periodStart('year', 1, 0, false), 'YYYY') }}
        WHERE  m.month >= {{ dateFormat(periodStart("month", inputs.months + 12), 'YYYY-MM') }}
          AND  m.month <  {{ dateFormat(periodEnd("month", inputs.months + 12), 'YYYY-MM') }}
        {{#if inputs.region}} AND m.region_code = {{ inputs.region }}{{/if}}
        GROUP  BY m.region_code, m.month
      ]]></sql>
    </step>
    <step id="summary" tool="formula" from="monthly">
      <filter><![CDATA[ month >= dateFormat(periodStart("month", inputs.months), "YYYY-MM") ]]></filter>
      <aggregate by="region_code">
        <column func="sum" field="sales_amt" as="amount"/>
        <column func="sum" field="last_year_amt" as="last_year_amount"/>
        <column func="max" field="target" as="target"/>
      </aggregate>
      <derive name="yoy"><![CDATA[ last_year_amount == null ? null : round(amount / last_year_amount - 1, 4) ]]></derive>
      <derive name="attainment"><![CDATA[ round(amount / target * 12 / inputs.months, 4) ]]></derive>
      <sort by="amount desc"/>
    </step>
  </flow>
  <outputs>
    <output name="items" from="summary"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/sales/region-summary" rate="120/min"/>
  </expose>
</protocol>`;

/** 与 QUERY_CUSTOMER_RANK 等价的手写 SQL 版本。 */
export const SQL_CUSTOMER_RANK = `<protocol xmlns="urn:dsp:protocol:2" id="customer.sales.rank">
  <meta name="客户销售排行" description="按客户汇总近 N 个完整月的销售额与订单数，取前 N 名并算占比" tags="销售,客户"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="topN" type="integer" label="取前几名" default="10" range="1,100"/>
  </inputs>
  <flow>
    <step id="rank" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <sql><![CDATA[
        SELECT customer_code, customer_name, region_code,
               SUM(sales_amt) AS sales_amt,
               SUM(order_cnt) AS order_cnt,
               SUM(sales_amt) / SUM(SUM(sales_amt)) OVER () AS share,
               RANK() OVER (ORDER BY SUM(sales_amt) DESC) AS rnk
        FROM   dwd_customer_sales_monthly
        WHERE  month >= {{ dateFormat(periodStart("month", inputs.months), 'YYYY-MM') }}
          AND  month <  {{ dateFormat(periodEnd("month", inputs.months), 'YYYY-MM') }}
        GROUP  BY customer_code, customer_name, region_code
        ORDER  BY sales_amt DESC
        LIMIT  {{ inputs.topN }}
      ]]></sql>
    </step>
  </flow>
  <outputs>
    <output name="items" from="rank"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/customer/sales-rank" rate="60/min"/>
    <mcp tool="customer_sales_rank" description="按客户汇总近 N 个完整月的销售额与订单数，取前 N 名"/>
  </expose>
</protocol>`;

/** 全部示例：名字 → XML。评测与提示词共用。 */
export const EXAMPLES: Readonly<Record<string, string>> = {
  "query:各大区销售汇总": QUERY_REGION_SUMMARY,
  "query:客户销售排行": QUERY_CUSTOMER_RANK,
  "sql:各大区销售汇总": SQL_REGION_SUMMARY,
  "sql:客户销售排行": SQL_CUSTOMER_RANK,
};
