import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import { Decimal } from "../src/expr/decimal.ts";
import { checkSqlTemplate, compileSql, maskSql, MAX_SQL_TEXT_LENGTH, statementProblem } from "../src/protocol/sql.ts";

const WHERE = { path: "flow/step[@id='monthly']/sql", stepId: "monthly" };
const INPUTS = [
  { name: "months", type: "integer" },
  { name: "ratio", type: "number" },
  { name: "region", type: "string" },
  { name: "flag", type: "boolean" },
  { name: "bizDate", type: "date" },
  { name: "range", type: "daterange" },
  { name: "regions", type: "string" },
  { name: "roster", type: "file" },
];

/** 渲染一条“SELECT … WHERE …”语句里 WHERE 之后的片段。 */
function where(fragment: string, inputs: Record<string, unknown>, all = INPUTS): string {
  return compileSql(`SELECT a FROM t WHERE ${fragment}`, all, WHERE)({ inputs });
}

function rulesOf(sql: string): string[] {
  return checkSqlTemplate(sql, WHERE).map((issue) => String((issue.detail as { rule?: string } | undefined)?.rule));
}

function sqlErrorOf(fn: () => unknown): DspError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof DspError, `应抛出 DspError，实际为：${String(error)}`);
    assert.equal(error.code, "SQL", error.message);
    return error;
  }
  assert.fail("应抛出 DspError（SQL），但代码正常返回了");
}

describe("SQL 模板", () => {
  describe("语句扫描", () => {
    test("字符串、引号标识符、注释、美元引用串里的内容被抹掉，长度不变", () => {
      const sql = [
        "SELECT 'a;--b' AS x, \"col;name\", `tick`, 'it''s', 'back\\;slash'",
        "-- 行注释 ; SELECT",
        "/* 块注释 ; */ FROM t",
        "$$dollar;$$ $tag$body--x$tag$ WHERE a = 1",
      ].join("\n");
      const { masked } = maskSql(sql);
      assert.equal(masked.length, sql.length);
      assert.equal(masked.includes(";"), false);
      assert.equal(masked.includes("--"), false);
      assert.equal(masked.replace(/\s+/g, " ").trim(), "SELECT AS x, , , , FROM t WHERE a = 1");
    });

    test("合规的查询", () => {
      assert.equal(statementProblem("SELECT 1"), undefined);
      assert.equal(statementProblem("  select a, b from t where c = 'x;y' order by 1;  "), undefined);
      assert.equal(statementProblem("WITH a AS (SELECT 1) SELECT * FROM a"), undefined);
      assert.equal(statementProblem("SELECT 1 -- 行尾的注释不是结尾\n"), undefined);
      assert.equal(statementProblem("SELECT 1\n/* 结尾的块注释不影响包成子查询 */"), undefined);
    });

    test("不合规的语句", () => {
      assert.match(statementProblem("") ?? "", /空的/);
      assert.match(statementProblem("SELECT 1; SELECT 2") ?? "", /单条语句/);
      assert.match(statementProblem("SELECT 1; DROP TABLE t") ?? "", /单条语句/);
      assert.match(statementProblem("UPDATE t SET a = 1") ?? "", /以 SELECT 或 WITH 开头/);
      assert.match(statementProblem("EXPLAIN SELECT 1") ?? "", /以 SELECT 或 WITH 开头/);
      assert.match(statementProblem("SELECT 1 -- 结尾是行注释") ?? "", /行注释/);
      assert.equal(statementProblem("SELECT 1 -- 注释后面有换行就不算结尾\n"), undefined);
      assert.match(statementProblem("SELECT 1; -- 分号后面跟注释\n") ?? "", /单条语句/);
    });

    test("字符串里的分号与注释符号不算", () => {
      assert.equal(statementProblem("SELECT ';' AS a, '-- x' AS b FROM t"), undefined);
    });
  });

  describe("静态检查", () => {
    test("合规的模板没有问题；条件块的各个分支都参与检查", () => {
      assert.deepEqual(rulesOf("SELECT a FROM t WHERE m >= {{ inputs.months }}{{#if inputs.region}} AND r = {{ inputs.region }}{{/if}}"), []);
      assert.deepEqual(rulesOf(["SELECT a", "{{#if inputs.flag}}", "FROM t", "{{else}}", "FROM u", "{{/if}}", "WHERE x = 1"].join("\n")), []);
    });

    test("不合规的模板", () => {
      assert.deepEqual(rulesOf("SELECT a FROM t WHERE id = :id"), ["SQL_TEMPLATE"]);
      assert.match(checkSqlTemplate("SELECT a FROM t WHERE id = :id", WHERE)[0]?.message ?? "", /:参数/);
      assert.deepEqual(rulesOf("SELECT a FROM t WHERE x::int = 1"), ["SQL_TEMPLATE"]);
      assert.deepEqual(rulesOf("SELECT a -- @if(x)\nFROM t"), ["SQL_TEMPLATE"]);
      assert.deepEqual(rulesOf("SELECT a FROM t; DROP TABLE t"), ["SQL_TEMPLATE", "SQL_READ_ONLY"]);
      assert.deepEqual(rulesOf("SELECT a INTO b FROM t"), ["SQL_READ_ONLY"]);
      assert.deepEqual(rulesOf("SELECT {{> layout }} FROM t"), ["SQL_TEMPLATE"]);
    });

    test("只读：关键字在字符串或注释里不算", () => {
      assert.deepEqual(rulesOf("SELECT 'insert into' AS note, c -- update\nFROM t"), []);
      assert.match(checkSqlTemplate("SELECT a FROM t; DELETE FROM t", WHERE).at(-1)?.message ?? "", /不能出现 DELETE/);
    });

    test("问题带协议路径、步骤与修复提示", () => {
      const issue = checkSqlTemplate("SELECT a FROM t WHERE id = :id", WHERE)[0];
      assert.ok(issue !== undefined);
      assert.equal(issue.code, "SQL");
      assert.equal(issue.path, WHERE.path);
      assert.equal(issue.stepId, WHERE.stepId);
      assert.equal(typeof issue.hint, "string");
    });

    test("模板语法错误与表达式语法错误都在静态检查里报出来", () => {
      const broken = checkSqlTemplate("SELECT {{ 1 + }} FROM t", WHERE);
      assert.equal(broken.length, 1);
      assert.equal(broken[0]?.code, "EXPR");
      assert.equal(broken[0]?.path, WHERE.path);
      assert.equal(broken[0]?.stepId, WHERE.stepId);
      assert.deepEqual(rulesOf("SELECT {{ nosuch(1) }} FROM t"), ["EXPR_COMPILE"]);
      assert.equal(checkSqlTemplate("SELECT {{ a }} FROM {{ 1", WHERE)[0]?.code, "EXPR");
    });
  });

  describe("字面量", () => {
    test("整数、数值、布尔、日期、空值", () => {
      const scope = { months: 12, ratio: Decimal.from("0.1"), flag: true, bizDate: "2026-12-26", none: null };
      assert.equal(
        compileSql("SELECT {{ inputs.months }}, {{ inputs.ratio }}, {{ inputs.flag }}, {{ inputs.bizDate }}, {{ inputs.none }}", INPUTS, WHERE)({ inputs: scope }),
        "SELECT 12, 0.1, TRUE, '2026-12-26', NULL",
      );
      assert.equal(where("f = {{ inputs.flag }}", { flag: false }), "SELECT a FROM t WHERE f = FALSE");
      assert.equal(where("m = {{ inputs.months }}", { months: Decimal.from("30") }), "SELECT a FROM t WHERE m = 30");
    });

    test("日期范围分别引用 .start 与 .end；直接引用范围本身报错", () => {
      const range = { start: "2026-01-01", end: "2026-03-31" };
      assert.equal(where("d >= {{ inputs.range.start }} AND d <= {{ inputs.range.end }}", { range }), "SELECT a FROM t WHERE d >= '2026-01-01' AND d <= '2026-03-31'");
      assert.match(sqlErrorOf(() => where("d >= {{ inputs.range }}", { range })).message, /日期入参的值不是日期/);
    });

    test("字符串：加单引号，单引号写成两个；汉字与常见符号原样", () => {
      assert.equal(where("r = {{ inputs.region }}", { region: "O'Brien 华东（a-b_c.d / 100%）" }), "SELECT a FROM t WHERE r = 'O''Brien 华东（a-b_c.d / 100%）'");
      assert.equal(where("r = {{ inputs.region }}", { region: "" }), "SELECT a FROM t WHERE r = ''");
    });

    test("字符串里有控制字符、反斜杠或过长时拒绝", () => {
      assert.match(sqlErrorOf(() => where("r = {{ inputs.region }}", { region: "a\\b" })).message, /控制字符或反斜杠/);
      assert.match(sqlErrorOf(() => where("r = {{ inputs.region }}", { region: "a\nb" })).message, /控制字符或反斜杠/);
      assert.match(sqlErrorOf(() => where("r = {{ inputs.region }}", { region: "x".repeat(MAX_SQL_TEXT_LENGTH + 1) })).message, /过长/);
    });

    test("数组：括号列表；空数组写成 (NULL)，IN 永远匹配不到任何行", () => {
      assert.equal(where("r IN {{ inputs.regions }}", { regions: ["east", "west"] }), "SELECT a FROM t WHERE r IN ('east', 'west')");
      assert.equal(where("r IN {{ inputs.regions }}", { regions: [] }), "SELECT a FROM t WHERE r IN (NULL)");
      assert.equal(where("id IN {{ inputs.months }}", { months: [1, 2] }), "SELECT a FROM t WHERE id IN (1, 2)");
    });

    test("类型与值对不上时拒绝，错误带步骤与路径", () => {
      const error = sqlErrorOf(() => where("m = -{{ inputs.months }}", { months: 12.5 }));
      assert.match(error.message, /不是整数/);
      assert.equal(error.stepId, "monthly");
      assert.equal(error.path, WHERE.path);
      assert.match(sqlErrorOf(() => where("f = {{ inputs.flag }}", { flag: "yes" })).message, /不是布尔/);
      assert.match(sqlErrorOf(() => where("d = {{ inputs.bizDate }}", { bizDate: "昨天" })).message, /格式不对/);
      assert.match(sqlErrorOf(() => where("h = {{ inputs.roster }}", { roster: { handle: "f1" } })).message, /文件入参/);
    });

    test("没有引用入参的表达式按值的运行时类型写", () => {
      assert.equal(
        compileSql("SELECT {{ 1 + 2 }}, {{ 0.1 + 0.2 }}, {{ \"x\" }}, {{ true }}, {{ null }}", [], WHERE)({}),
        "SELECT 3, 0.3, 'x', TRUE, NULL",
      );
      assert.match(sqlErrorOf(() => compileSql("SELECT {{ { a: 1 } }}", [], WHERE)({})).message, /不能写进 SQL/);
    });

    test("条件块按入参取值增减片段", () => {
      const sql = "SELECT a FROM t WHERE 1 = 1{{#if inputs.region}} AND r = {{ inputs.region }}{{/if}}";
      assert.equal(compileSql(sql, INPUTS, WHERE)({ inputs: { region: null } }), "SELECT a FROM t WHERE 1 = 1");
      assert.equal(compileSql(sql, INPUTS, WHERE)({ inputs: { region: "east" } }), "SELECT a FROM t WHERE 1 = 1 AND r = 'east'");
    });

    test("未登记的函数在编译期就报 EXPR，带步骤与路径", () => {
      let error: unknown;
      try {
        compileSql("SELECT {{ num(inputs.months) }}", INPUTS, WHERE);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof DspError, "编译应抛出 DspError");
      assert.equal(error.code, "EXPR");
      assert.match(error.message, /未登记的函数/);
      assert.equal(error.stepId, WHERE.stepId);
      assert.equal(error.path, WHERE.path);
    });

    test("十进制数不经双精度", () => {
      assert.equal(where("x > {{ inputs.ratio }}", { ratio: Decimal.add("0.1", "0.2") }), "SELECT a FROM t WHERE x > 0.3");
    });
  });

  describe("编译", () => {
    test("模板不合规时编译就抛 DspError（SQL）", () => {
      const error = sqlErrorOf(() => compileSql("SELECT a FROM t WHERE id = :id", INPUTS, WHERE));
      assert.match(error.message, /:参数/);
      assert.equal(error.path, WHERE.path);
    });

    test("渲染后的语句再检查一次：条件块把行注释拼到结尾时渲染期报错", () => {
      const sql = "SELECT a FROM t WHERE 1 = 1{{#if inputs.flag}} AND x = 1 -- 开关打开{{/if}}";
      assert.equal(compileSql(sql, INPUTS, WHERE)({ inputs: { flag: false } }), "SELECT a FROM t WHERE 1 = 1");
      assert.match(sqlErrorOf(() => compileSql(sql, INPUTS, WHERE)({ inputs: { flag: true } })).message, /渲染后的 SQL 不合规：不能以行注释/);
    });
  });
});