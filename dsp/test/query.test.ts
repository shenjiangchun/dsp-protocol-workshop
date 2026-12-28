// <query> 的测试：转写（各方言、单层与两层、窗口、条件、相对时间）、校验规则、表达式翻 SQL，以及在演示数据源上真执行。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { demoRowsOf } from "../src/adapters/console/demodata.ts";
import { SESSION_COOKIE } from "../src/platform/local/memory-ports.ts";
import type { Principal } from "../src/core/types.ts";
import type { Table } from "../src/core/table.ts";
import { checkQuery } from "../src/query/check.ts";
import { dialectOf } from "../src/query/dialect.ts";
import type { SqlDialect } from "../src/query/dialect.ts";
import { exprToSql } from "../src/query/expr-sql.ts";
import type { AggFunc, CmpOp, QueryAgg, QueryColumn, QueryCond, QueryDecl, QueryDim, QuerySort, QueryWin, WinFunc } from "../src/query/ast.ts";
import { DEFAULT_MAX_ROWS, exprText, toSql } from "../src/query/sql.ts";
import { loadProtocol, validateAll } from "../src/protocol/index.ts";
import { ruleOf } from "../src/protocol/model.ts";

const at = { path: "flow/step[@id='q']/query[1]", line: 3 };
const dim = (name: string): QueryDim => ({ kind: "dim", name, ...at });
const agg = (func: AggFunc, name: string, field?: string, expr?: string): QueryAgg => ({ kind: "agg", func, name, field, expr, ...at });
const win = (func: WinFunc, name: string, extra: Partial<QueryWin> = {}): QueryWin => ({ kind: "win", func, name, partitionBy: [], order: [], ...extra, ...at });
const cmp = (name: string, op: CmpOp, value?: string, when?: string): QueryCond => ({ kind: "cmp", name, op, value, when, ...at });
const range = (name: string, extra: Partial<Extract<QueryCond, { kind: "range" }>> = {}): QueryCond => ({ kind: "range", name, ...at, ...extra });
const order = (...fields: string[]): QuerySort[] => fields.map((field) => ({ field, desc: false }));
const decl = (columns: QueryColumn[], extra: Partial<QueryDecl> = {}): QueryDecl => ({ table: "t", columns, where: [], having: [], ...at, ...extra });
/** 转写并把空白压成单个空格，断言起来短。 */
const sql = (query: QueryDecl, dialect: string = "mysql", maxRows?: number): string =>
  toSql(query, { dialect: dialectOf(dialect), maxRows }).replace(/\s+/g, " ").trim();
const COLUMNS = ["region_code", "month", "sales_amt", "activity_date", "channel", "cost_amt"];
const rules = (query: QueryDecl): string[] => checkQuery(query, { dialect: dialectOf("mysql"), columns: COLUMNS }).map((problem) => problem.rule);

describe("query：转写", () => {
  test("只有分组列：一层；筛选、排序、取前几行直接接在后面", () => {
    const out = sql(decl([dim("region_code"), dim("month")], { where: [cmp("region_code", "eq", "{{ inputs.region }}")], order: order("month"), take: "{{ inputs.topN }}" }));
    assert.equal(out, "SELECT region_code, month FROM t WHERE 1 = 1 AND region_code = {{ inputs.region }} ORDER BY month ASC LIMIT {{ inputs.topN }}");
    assert.equal(sql(decl([dim("channel")])), "SELECT channel FROM t");
  });

  test("聚合：普通列进 GROUP BY，聚合列带别名；没有后续筛选时不套外层", () => {
    const out = sql(decl([dim("region_code"), agg("sum", "amount", "sales_amt"), agg("count", "n"), agg("countDistinct", "customers", "region_code")]));
    assert.equal(out, "SELECT region_code, SUM(sales_amt) AS amount, COUNT(*) AS n, COUNT(DISTINCT region_code) AS customers FROM t GROUP BY region_code");
  });

  test("聚合之后再筛选、排序、取前几行：写成两层，先筛后取", () => {
    const out = sql(decl([dim("region_code"), agg("sum", "amount", "sales_amt")], { having: [cmp("amount", "gt", "1000000")], order: [{ field: "amount", desc: true }], take: "3" }));
    assert.equal(
      out,
      "SELECT region_code, amount FROM ( SELECT region_code, SUM(sales_amt) AS amount FROM t GROUP BY region_code ) AS q WHERE 1 = 1 AND amount > 1000000 ORDER BY amount DESC LIMIT 3",
    );
  });

  test("有排序却没写 take：兜底一个行数上限（步骤的 maxRows，缺省一万）", () => {
    assert.match(sql(decl([dim("region_code")], { order: order("region_code") })), / ORDER BY region_code ASC LIMIT 10000$/);
    assert.match(sql(decl([dim("region_code")], { order: order("region_code") }), "mysql", 500), / LIMIT 500$/);
    assert.equal(DEFAULT_MAX_ROWS, 10000);
  });

  test("窗口：排序键可以是聚合列，转写时展开成聚合式；并列的行补上分组键", () => {
    const ranked = sql(decl([dim("customer_name"), dim("region_code"), agg("sum", "sales_amt", "sales_amt"), win("rank", "rnk", { order: [{ field: "sales_amt", desc: true }] })]));
    assert.match(ranked, /RANK\(\) OVER \(ORDER BY SUM\(sales_amt\) DESC, customer_name ASC, region_code ASC\) AS rnk/);
    assert.doesNotMatch(ranked, /DENSE_RANK/);
    const lagged = sql(decl([dim("region_code"), dim("month"), agg("sum", "sales_amt", "sales_amt"), win("lag", "last_year", { of: "sales_amt", partitionBy: ["region_code"], order: order("month"), offset: 12 })]));
    assert.match(lagged, /LAG\(SUM\(sales_amt\), 12\) OVER \(PARTITION BY region_code ORDER BY month ASC, region_code ASC\) AS last_year/);
    const running = sql(decl([dim("month"), agg("sum", "sales_amt", "sales_amt"), win("runningSum", "total", { of: "sales_amt", order: order("month") })]));
    assert.match(running, /SUM\(SUM\(sales_amt\)\) OVER \(ORDER BY month ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW\) AS total/);
    const shared = sql(decl([dim("region_code"), dim("customer_name"), agg("sum", "sales_amt", "sales_amt"), win("share", "share", { of: "sales_amt", partitionBy: ["region_code"] })]));
    assert.match(shared, /\(CAST\(SUM\(sales_amt\) AS DECIMAL\(38, 10\)\) \/ SUM\(SUM\(sales_amt\)\) OVER \(PARTITION BY region_code\)\) AS share/);
    const whole = sql(decl([dim("customer_name"), agg("sum", "sales_amt", "sales_amt"), win("share", "share", { of: "sales_amt" })]));
    assert.match(whole, /\/ SUM\(SUM\(sales_amt\)\) OVER \(\)\) AS share/);
  });

  test("时间分桶：文本日期列四方言相同；真正的日期列按方言取整", () => {
    const bucket = (store: "string" | "date", grain: "month" | "year" | "day"): QueryColumn => ({ kind: "bucket", name: "m", of: "activity_date", grain, store, ...at });
    assert.equal(sql(decl([bucket("string", "month"), agg("count", "n")])), "SELECT SUBSTR(activity_date, 1, 7) AS m, COUNT(*) AS n FROM t GROUP BY SUBSTR(activity_date, 1, 7)");
    assert.equal(sql(decl([bucket("string", "year")])), "SELECT SUBSTR(activity_date, 1, 4) AS m FROM t");
    assert.equal(sql(decl([bucket("string", "day")])), "SELECT activity_date AS m FROM t");
    assert.match(sql(decl([bucket("date", "month")]), "mysql"), /DATE_FORMAT\(activity_date, '%Y-%m'\) AS m/);
    assert.match(sql(decl([bucket("date", "month")]), "hive"), /date_format\(activity_date, 'yyyy-MM'\) AS m/);
    assert.match(sql(decl([bucket("date", "year")]), "postgres"), /to_char\(activity_date, 'YYYY'\) AS m/);
    assert.match(sql(decl([bucket("date", "year")]), "opengauss"), /to_char\(activity_date, 'YYYY'\) AS m/);
    assert.equal(sql(decl([bucket("date", "day")])), "SELECT CAST(activity_date AS DATE) AS m FROM t");
  });

  test("表达式度量与条件聚合：翻成算式与 CASE，不多套括号", () => {
    const out = sql(decl([dim("channel"), agg("sum", "gross", undefined, "cost_amt * 2"), agg("sum", "web_cnt", undefined, 'channel == "官网" ? 1 : 0')]));
    assert.match(out, /SUM\(cost_amt \* 2\) AS gross/);
    assert.match(out, /SUM\(CASE WHEN \(channel = '官网'\) THEN 1 ELSE 0 END\) AS web_cnt/);
  });

  test("条件：模板值、裸写的入参、字面量、各种运算，以及 when", () => {
    const out = sql(decl([dim("channel")], {
      where: [
        cmp("channel", "eq", "{{ inputs.channel }}"), cmp("region_code", "eq", "inputs.region"), cmp("channel", "ne", "直销"),
        cmp("channel", "contains", "企"), cmp("channel", "notContains", "直"), cmp("region_code", "in", "{{ inputs.regions }}"),
        cmp("region_code", "notIn", "{{ inputs.regions }}"), cmp("channel", "isNull"), cmp("cost_amt", "lte", "1000.5"), cmp("channel", "eq", "it's"),
        cmp("month", "gte", "inputs.from"),
        { kind: "group", op: "or", items: [cmp("channel", "eq", "a"), { kind: "group", op: "and", not: true, items: [cmp("channel", "eq", "b")], ...at }], ...at },
      ],
    }));
    assert.equal(
      out,
      "SELECT channel FROM t WHERE 1 = 1" +
        " AND channel = {{ inputs.channel }} AND region_code = {{ inputs.region }}" +
        " AND (channel <> '直销' OR channel IS NULL)" +
        " AND channel LIKE CONCAT('%', '企', '%')" +
        " AND (channel NOT LIKE CONCAT('%', '直', '%') OR channel IS NULL)" +
        " AND region_code IN {{ inputs.regions }}" +
        " AND (region_code NOT IN {{ inputs.regions }} OR region_code IS NULL)" +
        " AND channel IS NULL AND cost_amt <= 1000.5 AND channel = 'it''s' AND month >= {{ inputs.from }}" +
        " AND ((channel = 'a') OR NOT ((channel = 'b')))" .replace("((channel = 'a') OR NOT ((channel = 'b')))", "(channel = 'a' OR NOT (channel = 'b'))"),
    );
    const when = sql(decl([dim("channel")], { where: [cmp("channel", "eq", "{{ inputs.channel }}", "inputs.channel"), { kind: "group", op: "or", items: [cmp("channel", "eq", "a")], when: "{{ inputs.any }}", ...at }] }));
    assert.equal(when, "SELECT channel FROM t WHERE 1 = 1{{#if inputs.channel}} AND channel = {{ inputs.channel }}{{/if}}{{#if inputs.any}} AND (channel = 'a'){{/if}}");
  });

  test("相对时间：写成 periodStart、periodEnd 的模板表达式，每次调用时才落成日期；属性里的花括号会被去掉", () => {
    const out = sql(decl([dim("month")], { where: [range("month", { grain: "month", last: "{{ inputs.months + 12 }}", format: "month" })] }));
    assert.equal(
      out,
      'SELECT month FROM t WHERE 1 = 1 AND (month >= {{ dateFormat(periodStart("month", inputs.months + 12, 0, true), "YYYY-MM") }}' +
        ' AND month < {{ dateFormat(periodEnd("month", inputs.months + 12, 0, true), "YYYY-MM") }})',
    );
    const days = sql(decl([dim("activity_date")], { where: [range("activity_date", { grain: "day", last: "30", complete: false, offset: "7" })] }));
    assert.match(days, /activity_date >= \{\{ dateFormat\(periodStart\("day", 30, 7, false\), "YYYY-MM-DD"\) \}\}/);
    assert.match(days, /activity_date < \{\{ dateFormat\(periodEnd\("day", 30, 7, false\), "YYYY-MM-DD"\) \}\}/);
    assert.equal(exprText(" {{ a + 1 }} "), "a + 1");
    assert.equal(exprText("a + 1"), "a + 1");
  });

  test("绝对时间：两端都包含；模板值一律并成 concat，渲染出来才是带引号的文本", () => {
    assert.equal(sql(decl([dim("month")], { where: [range("month", { from: "{{ inputs.from }}", to: "2026-12" })] })), "SELECT month FROM t WHERE 1 = 1 AND (month >= {{ concat(inputs.from) }} AND month <= '2026-12')");
    assert.equal(sql(decl([dim("month")], { where: [range("month", { to: "2026-12" })] })), "SELECT month FROM t WHERE 1 = 1 AND month <= '2026-12'");
    // 表达式和文字混着写：原样交给渲染器会变成 2025-01 这样的算式
    const year = sql(decl([dim("region_code")], { where: [range("month", { from: "{{ inputs.year }}-01", to: "{{ inputs.year + 1 }}-01", format: "month" })] }));
    assert.equal(year, "SELECT region_code FROM t WHERE 1 = 1 AND (month >= {{ concat(inputs.year, '-01') }} AND month <= {{ concat(inputs.year + 1, '-01') }})");
    // 比较值混着写也一样；整个值就是一个表达式时保持原样（按入参类型写字面量）
    assert.match(sql(decl([dim("channel")], { where: [cmp("channel", "like", "{{ inputs.keyword }}%")] })), /channel LIKE \{\{ concat\(inputs\.keyword, '%'\) \}\}/);
    assert.equal(sql(decl([dim("channel")], { where: [cmp("cost_amt", "lte", "{{ inputs.max * 2 }}")] })), "SELECT channel FROM t WHERE 1 = 1 AND cost_amt <= {{ inputs.max * 2 }}");
    assert.match(sql(decl([dim("month")], { take: "10" })), / LIMIT 10$/);
    assert.match(sql(decl([dim("month")], { take: "inputs.topN" })), / LIMIT \{\{ inputs\.topN \}\}$/);
  });
});

describe("query：校验", () => {
  test("合法的查询没有问题", () => {
    const out = decl([dim("region_code"), dim("month"), agg("sum", "sales_amt", "sales_amt"), win("lag", "ly", { of: "sales_amt", partitionBy: ["region_code"], order: order("month") })], {
      where: [range("month", { grain: "month", last: "12" })], having: [cmp("sales_amt", "gt", "1")], order: [{ field: "sales_amt", desc: true }], take: "5",
    });
    assert.deepEqual(rules(out), []);
  });

  test("每条规则都报得出，并指到出错的元素", () => {
    const cases: ReadonlyArray<readonly [QueryDecl, string]> = [
      [{ ...decl([dim("channel")]), table: "" }, "QUERY_TABLE_MISSING"],
      [decl([]), "QUERY_NO_COLUMNS"],
      [decl([dim("channel"), dim("channel")]), "QUERY_NAME_DUPLICATE"],
      [decl([dim("nope")]), "QUERY_COLUMN_UNKNOWN"],
      [decl([agg("sum", "x", "nope")]), "QUERY_COLUMN_UNKNOWN"],
      [decl([{ kind: "bucket", name: "m", of: "nope", grain: "month", store: "string", ...at }]), "QUERY_COLUMN_UNKNOWN"],
      [decl([agg("sum", "x", "sales_amt", "cost_amt * 2")]), "QUERY_AGG_BODY"],
      [decl([agg("countDistinct", "x")]), "QUERY_AGG_FIELD"],
      [decl([agg("sum", "x", undefined, "sales_amt +")]), "QUERY_EXPR"],
      [decl([agg("sum", "x", undefined, "includes(sales_amt, \"a\")")]), "QUERY_EXPR"],
      [decl([agg("sum", "x", undefined, "nope * 2")]), "QUERY_COLUMN_UNKNOWN"],
      [decl([agg("sum", "x", "sales_amt"), win("rank", "r", { order: order("sales_amt") })]), "QUERY_WINDOW_GROUP"],
      [decl([dim("month"), agg("sum", "x", "sales_amt"), win("lag", "ly", { order: order("month"), partitionBy: ["month"] })]), "QUERY_WINDOW_TARGET"],
      [decl([dim("month"), agg("sum", "x", "sales_amt"), win("rank", "r")]), "QUERY_WINDOW_ORDER"],
      [decl([dim("month"), agg("sum", "x", "sales_amt"), win("lag", "ly", { of: "x", order: order("month") })]), "QUERY_WINDOW_PARTITION"],
      [decl([dim("month"), dim("channel"), agg("sum", "x", "sales_amt"), win("lag", "ly", { of: "x", order: order("month"), partitionBy: ["sales_amt"] })]), "QUERY_WINDOW_KEY"],
      [decl([dim("month"), dim("channel"), agg("sum", "x", "sales_amt"), win("rank", "r", { order: order("sales_amt", "month") })]), "QUERY_WINDOW_ORDER_KEY"],
      [decl([dim("channel")], { where: [cmp("channel", "eq")] }), "QUERY_CMP_VALUE"],
      [decl([dim("channel")], { where: [cmp("channel", "isNull", "1")] }), "QUERY_CMP_VALUE"],
      [decl([dim("channel")], { where: [range("month")] }), "QUERY_RANGE_EMPTY"],
      [decl([dim("month")], { where: [range("month", { last: "3", from: "2026-01" })] }), "QUERY_RANGE_MIX"],
      [decl([dim("month")], { where: [range("month", { last: "3" })] }), "QUERY_RANGE_GRAIN"],
      [decl([dim("channel")], { where: [{ kind: "group", op: "or", items: [], ...at }] }), "QUERY_GROUP_EMPTY"],
      [decl([dim("channel")], { where: [{ kind: "group", op: "or", items: [cmp("channel", "eq", "a", "inputs.a")], ...at }] }), "QUERY_WHEN_NESTED"],
      [decl([dim("channel")], { where: [cmp("nope", "eq", "1")] }), "QUERY_COLUMN_UNKNOWN"],
      [decl([dim("channel")], { where: [{ kind: "expr", expr: "nope > 1", ...at }] }), "QUERY_COLUMN_UNKNOWN"],
      [decl([dim("channel")], { having: [cmp("channel", "eq", "a")] }), "QUERY_HAVING_NO_AGG"],
      [decl([dim("channel"), agg("sum", "x", "sales_amt")], { having: [cmp("channel", "eq", "a"), cmp("nope", "eq", "a"), { kind: "expr", expr: "nope > 1", ...at }] }), "QUERY_HAVING_NAME"],
      [decl([agg("sum", "x", "sales_amt")], { take: "5" }), "QUERY_SINGLE_ROW"],
      [decl([agg("sum", "x", "sales_amt")], { order: order("x") }), "QUERY_SINGLE_ROW"],
      [decl([dim("channel"), agg("sum", "x", "sales_amt")], { order: order("nope") }), "QUERY_HAVING_NAME"],
    ];
    for (const [query, rule] of cases) {
      const found = rules(query);
      assert.ok(found.includes(rule), `${rule}：实际是 ${found.join("、") || "（没有问题）"}`);
    }
    const where = checkQuery(decl([dim("nope")]), { dialect: dialectOf("mysql"), columns: COLUMNS })[0];
    assert.equal(where?.path, at.path);
    assert.equal(where?.line, 3);
    // 不给表的列时不核对列（加载时还没有登记信息）
    assert.deepEqual(rules(decl([dim("nope")])), ["QUERY_COLUMN_UNKNOWN"]);
    assert.deepEqual(checkQuery(decl([dim("nope")]), { dialect: dialectOf("mysql") }), []);
  });

  test("整组可以带 when；组里的条件不行", () => {
    const grouped = decl([dim("channel")], { where: [{ kind: "group", op: "or", when: "inputs.k", items: [cmp("channel", "eq", "a"), cmp("channel", "eq", "b")], ...at }] });
    assert.deepEqual(rules(grouped), []);
  });
});

describe("query：表达式翻 SQL", () => {
  const dialect: SqlDialect = dialectOf("mysql");
  const run = (source: string, names: readonly string[] = ["a", "b"]): string => {
    const result = exprToSql(source, { dialect, resolveName: (name) => (names.includes(name) ? name : undefined) });
    assert.equal(result.problem, undefined, source);
    return result.sql ?? "";
  };

  test("字面量、列、入参、算术、比较、逻辑、三元", () => {
    assert.equal(run("1.50"), "1.5");
    assert.equal(run("\"it's\""), "'it''s'");
    assert.equal(run("true"), "TRUE");
    assert.equal(run("null"), "NULL");
    assert.equal(run("a + b * 2"), "(a + (b * 2))");
    assert.equal(run("a % 2"), "(a % 2)");
    assert.equal(run("-a"), "-(a)");
    assert.equal(run("a == 1 && b != 2 || !(a < 3)"), "(((a = 1) AND (b <> 2)) OR NOT ((a < 3)))");
    assert.equal(run("a === 1 ? b : 0"), "CASE WHEN (a = 1) THEN b ELSE 0 END");
    assert.equal(run("a ?? b"), "COALESCE(a, b)");
  });

  test("相除：左边转定点小数，除数做 NULLIF——四方言都不取整、除零得空值", () => {
    assert.equal(run("a / b"), "(CAST(a AS DECIMAL(38, 10)) / NULLIF(b, 0))");
  });

  test("入参写成模板占位符，渲染时按入参类型写字面量；引用到的列与入参都报出来", () => {
    const result = exprToSql("a > inputs.min && b == inputs.flag", { dialect, resolveName: (name) => name });
    assert.equal(result.sql, "((a > {{ inputs.min }}) AND (b = {{ inputs.flag }}))");
    assert.deepEqual(result.names, ["a", "b"]);
    assert.deepEqual(result.inputs, ["min", "flag"]);
  });

  test("白名单里的函数；字符长度按方言", () => {
    assert.equal(run("round(a, 2)"), "ROUND(a, 2)");
    assert.equal(run("substr(a, 1, 3)"), "SUBSTR(a, 1, 3)");
    assert.equal(run("coalesce(a, b, 0)"), "COALESCE(a, b, 0)");
    assert.equal(run("len(a)"), "CHAR_LENGTH(a)");
    assert.equal(exprToSql("len(a)", { dialect: dialectOf("postgres"), resolveName: (name) => name }).sql, "LENGTH(a)");
  });

  test("翻不了的写法都报问题：语法错误、未知列、白名单外的函数、参数个数、下标与对象、含模板标记的字符串", () => {
    const problem = (source: string): string | undefined => exprToSql(source, { dialect, resolveName: (name) => (name === "a" ? name : undefined) }).problem?.message;
    assert.match(problem("a +") ?? "", /语法错误/);
    assert.match(problem("nope + 1") ?? "", /"nope" 不是这张表的列/);
    assert.match(problem("includes(a, 'x')") ?? "", /函数 includes 翻不成 SQL/);
    assert.match(problem("round(a, 1, 2)") ?? "", /需要 1 到 2 个参数，实际是 3 个/);
    assert.match(problem("a[0]") ?? "", /下标/);
    assert.match(problem("a.b") ?? "", /翻不成 SQL/);
    assert.match(problem("'{{ x }}'") ?? "", /模板标记/);
  });
});

describe("query：加载、按方言重写、真执行", () => {
  const wrap = (body: string, inputs = ""): string => `<protocol xmlns="urn:dsp:protocol:2" id="try.query.one">
  <meta name="试跑" description="试 query 的声明式写法"/>
  <inputs>${inputs}</inputs>
  <flow>${body}</flow>
  <outputs><output name="items" from="out"/></outputs>
</protocol>`;
  const principal: Principal = { kind: "caller", caller: { id: "alice", roles: [], isAdmin: true, credentials: { [SESSION_COOKIE]: "alice-token" } } };
  const rowsOf = (outputs: Record<string, { value: unknown }>, name: string): Table["rows"] => (outputs[name]?.value as Table | undefined)?.rows ?? [];

  test("加载时得到语法树与按通用写法转写的 SQL；规则检查按数据源方言重写", async () => {
    const state = await createConsoleState({ history: false });
    const body = wrap(`<step id="out" tool="sql" datasource="ods_crm" maxRows="10000">
      <query>
        <from table="ods_crm_activity"/>
        <bucket name="month" of="activity_date" grain="month" store="date"/>
        <agg func="count" name="activity_cnt"/>
        <order by="month desc"/>
      </query>
    </step>`);
    const doc = loadProtocol(body).doc;
    assert.ok(doc !== undefined);
    const step = (await import("../src/protocol/graph.ts")).allSteps(doc)[0];
    assert.ok(step?.body.kind === "sql" && step.body.query !== undefined);
    assert.match(step.body.sql, /SUBSTR\(activity_date, 1, 7\) AS month/, "加载时先按通用写法转写：文本日期列按月归并");
    // 规则检查在同一份文档上按数据源方言重写
    const validation = validateAll(doc, state.env);
    assert.equal(validation.ok, true, JSON.stringify(validation.errors));
    assert.match(step.body.sql, /DATE_FORMAT\(activity_date, '%Y-%m'\) AS month/, "ods_crm 是 mysql 方言，日期列按月归并用 DATE_FORMAT");
    assert.deepEqual((await state.compiler.compile(body)).errors, []);
  });

  test("在演示数据源上真执行：近 6 个完整月、每个大区一行，同比窗口取到去年同月", async () => {
    const state = await createConsoleState({ history: false, now: (): Date => new Date("2026-12-26T08:00:00Z") });
    const body = wrap(`<step id="out" tool="sql" datasource="dw_sales" maxRows="10000">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <win func="lag" name="last_year_amt" of="sales_amt" partitionBy="region_code" order="month asc" offset="12"/>
        <where><range name="month" grain="month" last="{{ inputs.months + 12 }}" format="month"/></where>
        <order by="region_code, month asc"/>
      </query>
    </step>`, '<param name="months" type="integer" default="6"/>');
    const run = await state.runtime.runDebug({ xml: body, inputs: {}, principal, signal: new AbortController().signal });
    assert.equal(run.status, "ok", JSON.stringify(run.issues));
    const rows = rowsOf(run.outputs, "items");
    assert.equal(rows.length, 4 * 18, "6 个月加 12 个月的回看，共 18 个月 × 4 个大区；当月没走完不算");
    assert.deepEqual([...new Set(rows.map((row) => row.month))].sort().slice(0, 2), ["2025-06", "2025-07"]);
    const east = rows.filter((row) => row.region_code === "east").sort((a, b) => String(a.month).localeCompare(String(b.month)));
    assert.equal(east[0]?.last_year_amt, null);
    assert.equal(east[12]?.last_year_amt, east[0]?.sales_amt, "第 13 个月的去年同月值，正是第 1 个月的销售额");
  });

  test("绝对区间里表达式和文字混着写：真执行的结果与写死区间的一致（2025 年全年）", async () => {
    const state = await createConsoleState({ history: false, now: (): Date => new Date("2026-12-26T08:00:00Z") });
    const yearQuery = (from: string, to: string): string => wrap(`<step id="out" tool="sql" datasource="dw_sales" maxRows="1000">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" from="${from}" to="${to}" format="month"/></where>
        <order by="region_code"/>
      </query>
    </step>`, '<param name="year" type="integer" default="2025"/>');
    const run = async (body: string): Promise<Table["rows"]> => {
      const result = await state.runtime.runDebug({ xml: body, inputs: {}, principal, signal: new AbortController().signal });
      assert.equal(result.status, "ok", JSON.stringify(result.issues));
      return rowsOf(result.outputs, "items");
    };
    const mixed = await run(yearQuery("{{ inputs.year }}-01", "{{ inputs.year }}-12"));
    const single = await run(yearQuery("{{ inputs.year }}-01", "{{ concat(inputs.year, '-12') }}"));
    const fixed = await run(yearQuery("2025-01", "2025-12"));
    assert.equal(mixed.length, 4, "渲染成 month >= '2025-01'；写成算式 2025-01 时一行都查不到");
    assert.deepEqual(mixed, fixed);
    assert.deepEqual(single, fixed);
  });

  test("相对时间跟着注入的运行时钟走，不读系统时钟：时钟定在 2025-06-15 时，近 30 天是 05-16 到 06-14", async () => {
    const at = new Date("2025-06-15T08:00:00Z");
    const state = await createConsoleState({ history: false, now: (): Date => at });
    const body = wrap(`<step id="out" tool="sql" datasource="ods_crm" maxRows="10000">
      <query>
        <from table="ods_crm_activity"/>
        <bucket name="day" of="activity_date" grain="day"/>
        <agg func="count" name="activity_cnt"/>
        <where><range name="activity_date" grain="day" last="30" format="date"/></where>
        <order by="day asc"/>
      </query>
    </step>`);
    const result = await state.runtime.runDebug({ xml: body, inputs: {}, principal, signal: new AbortController().signal });
    assert.equal(result.status, "ok", JSON.stringify(result.issues));
    const days = rowsOf(result.outputs, "items").map((row) => String(row.day)).sort();
    const expected = [...new Set((demoRowsOf("ods_crm_activity", at) ?? []).map((row) => String(row.activity_date)))].filter((day) => day >= "2025-05-16" && day <= "2025-06-14").sort();
    assert.ok(expected.length >= 20, `演示数据在窗口里应该有二十来天，实际 ${expected.length}`);
    assert.deepEqual(days, expected, "窗口按运行时钟算：05-16 到 06-14（06-15 还没走完，不算）");
  });

  test("问题指到出错的元素：未登记的列、sql 与 query 并存、引用了没声明的入参", async () => {
    const state = await createConsoleState({ history: false });
    const bad = wrap(`<step id="out" tool="sql" datasource="dw_sales"><query><from table="dws_sales_region_monthly"/><dim name="region"/><agg func="sum" name="sales_amt"/><where><cmp name="region_code" op="eq" value="{{ inputs.region }}"/></where></query></step>`);
    const errors = (await state.compiler.compile(bad)).errors;
    assert.deepEqual(errors.map((issue) => [issue.code, ruleOf(issue), issue.path]), [
      ["SEMANTIC", "QUERY_COLUMN_UNKNOWN", "flow/step[@id='out']/query[1]/dim[1]"],
      ["SEMANTIC", "INPUT_REF", "flow/step[@id='out']/query[1]"],
    ]);
    const both = wrap(`<step id="out" tool="sql" datasource="dw_sales"><query><from table="dws_sales_region_monthly"/><dim name="region_code"/></query><sql>SELECT 1</sql></step>`);
    const first = (await state.compiler.compile(both)).errors[0];
    assert.ok(first !== undefined);
    assert.equal(ruleOf(first), "BODY_SQL_QUERY_MIX");
  });
});
