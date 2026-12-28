// SQL 表列提取测试：FROM、JOIN 之后的表名（模式.表、逗号列表、子查询内部、CTE 排除），注释、字符串、引号标识符、
// 模板块里的内容不算；列按标识符精确匹配；任何输入都不抛错。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { allSteps, extractSqlRefs, loadProtocol, referencedColumns } from "../src/protocol/index.ts";

const tables = (sql: string): string[] => extractSqlRefs(sql).tables;
const FIXTURES = new URL("./fixtures/protocols/", import.meta.url);

/** 登记的表与列。 */
const REGISTRY = new Map<string, readonly string[]>([
  ["sales", ["region_code", "month", "sales_amt"]],
  ["regions", ["id", "name"]],
]);

describe("表", () => {
  it("FROM 之后的表名；模式.表；保留首次出现的写法并去重", () => {
    assert.deepEqual(tables("SELECT a, b FROM sales"), ["sales"]);
    assert.deepEqual(tables("SELECT * FROM dw.sales"), ["dw.sales"]);
    assert.deepEqual(tables("SELECT * FROM catalog.dw.sales"), ["catalog.dw.sales"]);
    assert.deepEqual(tables("SELECT * FROM Sales WHERE 1 = 1 UNION ALL SELECT * FROM SALES"), ["Sales"]);
    assert.deepEqual(tables("SELECT * FROM b JOIN a ON b.x = a.y, c"), ["b", "a", "c"], "按首次出现的顺序");
    assert.deepEqual(tables(""), []);
    assert.deepEqual(tables("SELECT 1"), []);
  });

  it("JOIN 的各种写法与逗号列表", () => {
    const joins = "SELECT * FROM sales s INNER JOIN regions r ON s.region_code = r.id LEFT OUTER JOIN channels c USING (channel) CROSS JOIN flags f NATURAL JOIN dims d RIGHT JOIN t t1 ON t1.x = d.x STRAIGHT_JOIN u";
    assert.deepEqual(tables(joins), ["sales", "regions", "channels", "flags", "dims", "t", "u"]);
    assert.deepEqual(tables("SELECT * FROM a, b AS y, c z"), ["a", "b", "c"]);
    assert.deepEqual(tables("SELECT * FROM a x JOIN b ON a.x = b.x, c"), ["a", "b", "c"], "连接之后还可以跟逗号列表");
    assert.deepEqual(tables("SELECT * FROM a, UNNEST(items) AS item, b"), ["a", "b"], "表函数不是表");
    assert.deepEqual(tables("SELECT * FROM (SELECT id FROM t) s JOIN u ON s.id = u.id, v"), ["t", "u", "v"]);
    assert.deepEqual(tables("SELECT * FROM ONLY public.t"), ["public.t"]);
  });

  it("子查询不是表，但它里面的 FROM、JOIN 照常取", () => {
    assert.deepEqual(tables("SELECT * FROM (SELECT id FROM raw) t"), ["raw"]);
    assert.deepEqual(tables("SELECT * FROM (SELECT 1) x"), []);
    assert.deepEqual(tables("SELECT * FROM (VALUES (1), (2)) v"), []);
    assert.deepEqual(tables("SELECT * FROM a WHERE id IN (SELECT id FROM b)"), ["a", "b"]);
    assert.deepEqual(tables("SELECT * FROM a JOIN LATERAL (SELECT TOP 1 * FROM b WHERE b.a_id = a.id) x ON 1 = 1"), ["a", "b"]);
    // 函数参数里的 FROM 不是子句
    assert.deepEqual(tables("SELECT EXTRACT(YEAR FROM d), SUBSTRING(name FROM 2 FOR 3), TRIM(BOTH 'x' FROM name), POSITION(',' IN name), OVERLAY(name PLACING 'y' FROM 2) FROM a WHERE a.x IS DISTINCT FROM b.y"), ["a"]);
    assert.deepEqual(tables("SELECT * FROM a WHERE x = COALESCE(nick, name)"), ["a"], "函数参数里的逗号不是表列表");
    assert.deepEqual(tables("SELECT * FROM a JOIN (SELECT * FROM t WHERE x IN (1, 2)) s ON s.id = a.id WHERE y = COALESCE(nick, name)"), ["a", "t"]);
  });

  it("WITH 定义的 CTE 名不算表", () => {
    assert.deepEqual(tables("WITH t AS (SELECT id FROM raw) SELECT * FROM t JOIN dim ON t.id = dim.id"), ["raw", "dim"]);
    assert.deepEqual(tables("WITH a AS (SELECT id FROM raw), b AS (SELECT * FROM a) SELECT * FROM b, fact"), ["raw", "fact"]);
    assert.deepEqual(tables("WITH t (a, b) AS (SELECT x, y FROM raw) SELECT * FROM t"), ["raw"]);
    assert.deepEqual(tables("WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM t WHERE n < 10) SELECT n FROM t"), []);
    // 同名的真实表在别处出现时仍然算：CTE 名只排除它自己那个写法
    assert.deepEqual(tables("WITH sales AS (SELECT id FROM raw) SELECT * FROM dw.sales"), ["raw", "dw.sales"]);
  });

  it("注释与字符串里的内容不算", () => {
    assert.deepEqual(tables("SELECT * FROM sales -- FROM hidden\nWHERE 1 = 1"), ["sales"]);
    assert.deepEqual(tables("/* FROM hidden JOIN hidden2 */ SELECT * FROM sales /* , hidden3 */"), ["sales"]);
    assert.deepEqual(tables("SELECT * FROM sales WHERE name = 'FROM fake' AND note = 'it''s FROM x, y'"), ["sales"]);
    assert.deepEqual(tables("SELECT * FROM sales WHERE name = '-- not a comment, FROM x'"), ["sales"]);
    assert.deepEqual(tables("SELECT * FROM sales -- , hidden\n JOIN visible ON 1 = 1"), ["sales", "visible"]);
    assert.deepEqual(tables("SELECT 'a' /* comment */ , 'b' FROM sales"), ["sales"]);
  });

  it("引号标识符：可以是表名，不可能是关键字", () => {
    assert.deepEqual(tables('SELECT * FROM "Sales Facts"'), ["Sales Facts"]);
    assert.deepEqual(tables('SELECT * FROM "dw"."sales"'), ["dw.sales"]);
    assert.deepEqual(tables("SELECT * FROM `dw`.`sales`"), ["dw.sales"]);
    assert.deepEqual(tables('SELECT "from", `join` FROM sales'), ["sales"]);
    assert.deepEqual(tables('SELECT * FROM "we""ird"'), ['we"ird']);
  });

  it("模板块整块跳过", () => {
    assert.deepEqual(tables("SELECT * FROM sales WHERE month >= {{ inputs.month }}"), ["sales"]);
    assert.deepEqual(tables("SELECT * FROM sales {{#if region }} JOIN regions ON regions.id = sales.region_id {{/if}}"), ["sales", "regions"]);
    assert.deepEqual(tables("SELECT {{ columns }} FROM {{ table_name }}"), []);
    assert.deepEqual(tables("SELECT * FROM sales WHERE id IN ({{#each ids}}{{ this }},{{/each}} 0)"), ["sales"]);
  });

  it("增删改语句", () => {
    assert.deepEqual(tables("DELETE FROM logs WHERE ts < ?"), ["logs"]);
    assert.deepEqual(tables("INSERT INTO logs (a, b) SELECT a, b FROM staging, src"), ["staging", "src"]);
    assert.deepEqual(tables("UPDATE a SET x = 1, y = 2 FROM b WHERE a.id = b.id"), ["b"]);
    assert.deepEqual(tables("SELECT * FROM a; SELECT * FROM b"), ["a", "b"]);
  });
});

describe("列", () => {
  it("不给登记列时，只返回带限定的引用", () => {
    assert.deepEqual(extractSqlRefs("SELECT region_code, month FROM sales"), { tables: ["sales"], columns: { sales: [] } });
    assert.deepEqual(extractSqlRefs("SELECT s.region_code, r.name FROM sales s JOIN regions r ON s.id = r.id"), {
      tables: ["sales", "regions"],
      columns: { sales: ["region_code", "id"], regions: ["name", "id"] },
    });
  });

  it("给了登记列：登记列里在语句中出现的列，按首次出现的顺序", () => {
    assert.deepEqual(extractSqlRefs("SELECT region_code, month, sales_amt - sales_amt FROM sales", REGISTRY), {
      tables: ["sales"],
      columns: { sales: ["region_code", "month", "sales_amt"] },
    });
    assert.deepEqual(extractSqlRefs("SELECT sales_amt, region_code FROM sales WHERE month = 1 GROUP BY region_code", REGISTRY).columns, {
      sales: ["sales_amt", "region_code", "month"],
    });
    // 没有登记的表只有带限定的引用
    assert.deepEqual(extractSqlRefs("SELECT x.note, plain FROM sales s JOIN other x ON x.id = s.id", REGISTRY).columns, {
      sales: ["id"],
      other: ["note", "id"],
    });
  });

  it("按标识符精确匹配，不分大小写，返回登记里的写法", () => {
    assert.deepEqual(extractSqlRefs("SELECT REGION_CODE FROM sales", REGISTRY).columns, { sales: ["region_code"] });
    assert.deepEqual(extractSqlRefs("SELECT region_code FROM sales", new Map([["sales", ["Region_Code", "MONTH"]]])).columns, { sales: ["Region_Code"] });
    assert.deepEqual(extractSqlRefs("SELECT region FROM sales", new Map([["sales", ["region_code"]]])).columns, { sales: [] });
    assert.deepEqual(extractSqlRefs("SELECT region_code FROM sales", new Map([["sales", ["region"]]])).columns, { sales: [] });
    assert.deepEqual(extractSqlRefs("SELECT identification FROM sales", new Map([["sales", ["id"]]])).columns, { sales: [] });
  });

  it("带限定的引用总是算：带本表的别名、表名、模式限定的算；带别的表的不算", () => {
    const registry = new Map<string, readonly string[]>([["sales", ["region_code"]], ["regions", ["name"]]]);
    assert.deepEqual(extractSqlRefs("SELECT s.region_code FROM sales s", registry).columns, { sales: ["region_code"] });
    assert.deepEqual(extractSqlRefs("SELECT sales.region_code FROM sales", registry).columns, { sales: ["region_code"] });
    assert.deepEqual(extractSqlRefs("SELECT dw.sales.region_code FROM dw.sales", registry).columns, { "dw.sales": ["region_code"] });
    // ON 里的 r.id、s.id 带限定，即使不在登记列里也算
    assert.deepEqual(extractSqlRefs("SELECT r.name, s.region_code FROM sales s JOIN regions r ON r.id = s.id", registry).columns, {
      sales: ["region_code", "id"],
      regions: ["name", "id"],
    });
    // 本表的别名与另一张表登记的列同名：别名声明不是列引用，name.name 由本表别名限定，不算到 regions 头上
    assert.deepEqual(extractSqlRefs("SELECT name.name, plain FROM sales name JOIN regions r ON 1 = 1", registry).columns, { sales: ["name"], regions: [] });
    // 表名、子查询的别名与某张表登记的列同名时也不算
    assert.deepEqual(extractSqlRefs("SELECT * FROM sales JOIN regions r ON 1 = 1", new Map([["sales", ["regions", "r", "sales"]]])).columns, { sales: [], regions: [] });
    // 结构体取字段 col.field 的第一段不是限定符：仍然是列引用
    assert.deepEqual(extractSqlRefs("SELECT props.json FROM sales", new Map([["sales", ["props"]]])).columns, { sales: ["props"] });
    // 三段名字里的中间一段是限定符
    assert.deepEqual(extractSqlRefs("SELECT dw.sales.sales FROM dw.sales", new Map([["dw.sales", ["sales"]]])).columns, { "dw.sales": ["sales"] });
  });

  it("注释、字符串、模板块里的列名不算", () => {
    assert.deepEqual(extractSqlRefs("SELECT region_code FROM sales WHERE note = 'month' -- sales_amt\n/* month */", REGISTRY).columns, { sales: ["region_code"] });
    assert.deepEqual(extractSqlRefs("SELECT region_code, {{ extra }} FROM sales", REGISTRY).columns, { sales: ["region_code"] });
  });

  it("不带限定的列名分不清属于哪张表：登记列里有这个名字的表都算引用了（偏保守）", () => {
    // id 在外层属于 sales，但只有 regions 登记了 id；region_code 只在 sales 的登记列里
    assert.deepEqual(extractSqlRefs("SELECT region_code FROM sales WHERE id IN (SELECT region_code FROM regions)", REGISTRY).columns, {
      sales: ["region_code"],
      regions: ["id"],
    });
    const both = new Map<string, readonly string[]>([["sales", ["id"]], ["regions", ["id"]]]);
    assert.deepEqual(extractSqlRefs("SELECT r.id FROM sales s JOIN regions r ON r.id = s.id", both).columns, { sales: ["id"], regions: ["id"] });
  });

  it("referencedColumns：某张表登记的列里哪些被引用了", () => {
    assert.deepEqual(referencedColumns("SELECT region_code, month FROM sales", "sales", ["region_code", "month", "sales_amt"]), ["region_code", "month"]);
    assert.deepEqual(referencedColumns("SELECT x FROM dw.sales WHERE y = 1", "dw.sales", ["x", "y"]), ["x", "y"]);
    assert.deepEqual(referencedColumns("SELECT x FROM dw.sales", "sales", ["x"]), ["x"], "按不带模式的名字也能找到");
    assert.deepEqual(referencedColumns("SELECT x FROM SALES", "sales", ["x"]), ["x"]);
    assert.deepEqual(referencedColumns("SELECT t.amt FROM sales t", "sales", ["amt"]), ["amt"]);
    assert.deepEqual(referencedColumns("SELECT REGION_CODE FROM sales", "sales", ["Region_Code"]), ["Region_Code"], "返回登记里的写法");
    assert.deepEqual(referencedColumns("SELECT region_code FROM sales", "sales", ["region"]), []);
    assert.deepEqual(referencedColumns("SELECT region_code FROM other", "sales", ["region_code"]), [], "语句里没有这张表");
    assert.deepEqual(referencedColumns("SELECT region_code FROM sales", "sales", []), []);
    // 与 extractSqlRefs 的结果一致
    const sql = "SELECT s.region_code, r.name, month FROM sales s JOIN regions r ON r.id = s.id";
    for (const [table, columns] of REGISTRY) {
      assert.deepEqual(referencedColumns(sql, table, columns), extractSqlRefs(sql, REGISTRY).columns[table], table);
    }
  });
});

describe("健壮性", () => {
  it("认不出的语句不抛错", () => {
    const odd: readonly string[] = [
      "", " ", "SELECT", "FROM", "FROM (", "(((", ")))", "'", '"', "`", "/*", "--", "{{", "{{ inputs.x", "' OR 1=1 --", "\\",
      "SELECT * FROM", "SELECT * FROM a WHERE", ") ; FROM (", "FROM , , ,", "WITH", "WITH x AS", "WITH x AS (SELECT", "FROM a JOIN b ON",
      "SELECT * FROM a 'unterminated", "SELECT * FROM a /* unterminated", "SELECT * FROM 日本.表 WHERE 列 = 1",
    ];
    for (const sql of odd) {
      const refs = extractSqlRefs(sql);
      assert.ok(Array.isArray(refs.tables) && typeof refs.columns === "object", sql);
      assert.ok(refs.tables.every((table) => typeof table === "string" && table.length > 0), sql);
      for (const columns of Object.values(refs.columns)) assert.ok(columns.every((column) => typeof column === "string"), sql);
      assert.ok(Array.isArray(referencedColumns(sql, "a", ["b"])), sql);
    }
    assert.deepEqual(tables("SELECT * FROM 日本.表 WHERE 列 = 1"), ["日本.表"]);
    assert.deepEqual(tables("FROM , , ,"), []);
    assert.deepEqual(tables("WITH x AS (SELECT"), []);
  });

  it("非字符串输入当作空语句", () => {
    for (const bad of [undefined, null, 42, {}, []]) {
      assert.deepEqual(extractSqlRefs(bad as unknown as string), { tables: [], columns: {} });
      assert.deepEqual(referencedColumns(bad as unknown as string, "a", ["b"]), []);
    }
  });

  it("同一条语句提取两次结果相同", () => {
    const sql = "SELECT * FROM a JOIN b ON a.x = b.x";
    assert.deepEqual(extractSqlRefs(sql), extractSqlRefs(sql));
  });

  it("样例里的 SQL", () => {
    const load = (file: string): string[] => {
      const result = loadProtocol(readFileSync(new URL(file, FIXTURES), "utf8"));
      assert.deepEqual(result.errors, []);
      return allSteps(result.doc ?? assert.fail("应有 doc")).flatMap((step) => (step.body.kind === "sql" ? [step.body.sql] : []));
    };
    // 主表在 CTE 内部，CTE 名 monthly、stats 不是表；模板块里的表达式不参与
    const [insight] = load("06-analysis-insight.dsp.xml");
    assert.ok(insight !== undefined);
    assert.deepEqual(extractSqlRefs(insight).tables, ["dws_sales_region_monthly"]);
    const registry = new Map<string, readonly string[]>([["dws_sales_region_monthly", ["region_code", "month", "sales_amt", "unused"]]]);
    assert.deepEqual(extractSqlRefs(insight, registry).columns, { dws_sales_region_monthly: ["region_code", "month", "sales_amt"] });
    assert.deepEqual(load("01-json-api.dsp.xml").flatMap((sql) => extractSqlRefs(sql).tables), ["dws_sales_region_monthly", "dim_sales_target"]);
  });
});
