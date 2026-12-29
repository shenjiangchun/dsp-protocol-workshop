import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { flowEntries } from "../src/protocol/graph.ts";
import { loadProtocol } from "../src/protocol/load.ts";
import type { ProtocolDoc } from "../src/protocol/model.ts";
import { checkExpressions, compileExpression, inputNames, memberPaths, references, stepScope } from "../src/protocol/exprcheck.ts";

function fixture(name: string): string {
  return readFileSync(join(import.meta.dirname, "fixtures", "protocols", name), "utf8");
}

function docOf(xml: string): ProtocolDoc {
  const result = loadProtocol(xml);
  assert.deepEqual(result.errors, [], "样例应能加载");
  assert.ok(result.doc !== undefined);
  return result.doc;
}

/** 把样例里的一处文本换掉；换不到就报错，免得样例改了测试却悄悄通过。 */
function patched(xml: string, from: string, to: string): string {
  assert.ok(xml.includes(from), `样例里应含有 ${from}`);
  return xml.replace(from, to);
}

describe("表达式与模板的编译期检查", () => {
  describe("成员路径", () => {
    test("从根标识符出发的成员访问路径", () => {
      assert.deepEqual(memberPaths('ctx.caller.id + inputs.range.start + a.b[0] + f(x.y).z'), [
        "ctx.caller",
        "ctx.caller.id",
        "inputs.range",
        "inputs.range.start",
        "a.b",
        "x.y",
      ]);
      assert.deepEqual(memberPaths("1 + 2"), []);
      assert.deepEqual(memberPaths("{ a: inputs.months, b: [inputs.flag] }"), ["inputs.months", "inputs.flag"]);
    });

    test("是否引用了某个路径；引用到的入参", () => {
      assert.equal(references("ctx.caller.id == 'u1'", "ctx.caller"), true);
      assert.equal(references("ctx.now", "ctx.caller"), false);
      assert.equal(references("ctx.caller", "ctx"), true);
      assert.deepEqual(inputNames("inputs.range.start <= inputs.bizDate"), ["range", "bizDate"]);
      assert.deepEqual(inputNames("1 + 2"), []);
    });
  });

  describe("编译一段表达式", () => {
    const where = { path: "flow/step[@id='x']/expr", line: 7, stepId: "x" };
    const scope = { names: new Set(["inputs", "ctx"]), rowFields: false };

    test("作用域内的名字可用", () => {
      const result = compileExpression("{ at: ctx.now, months: inputs.months }", scope, where, "expr 步骤的表达式");
      assert.deepEqual(result.issues, []);
      assert.equal(typeof result.fn, "function");
    });

    test("作用域外的名字报 EXPR，带路径、行号、步骤与修复提示", () => {
      const result = compileExpression("months > 12", scope, where, "when 的条件");
      const issue = result.issues[0];
      assert.ok(issue !== undefined);
      assert.equal(result.fn, undefined);
      assert.equal(issue.code, "EXPR");
      assert.equal(issue.path, where.path);
      assert.equal(issue.line, 7);
      assert.equal(issue.stepId, "x");
      assert.match(issue.message, /when 的条件出错/);
      assert.match(issue.message, /months/);
      assert.equal(typeof issue.hint, "string");
      assert.equal((issue.detail as { rule?: string }).rule, "EXPR_COMPILE");
    });

    test("行内表达式不核对列名，但语法与函数照样检查", () => {
      const row = { names: scope.names, rowFields: true };
      assert.deepEqual(compileExpression("amount / target * 12 / inputs.months", row, where, "derive 的表达式").issues, []);
      const bad = compileExpression("nosuch(amount)", row, where, "derive 的表达式").issues[0];
      assert.match(bad?.message ?? "", /未登记的函数/);
      const syntax = compileExpression("amount +", row, where, "derive 的表达式").issues[0];
      assert.equal(syntax?.code, "EXPR");
      assert.deepEqual((syntax?.detail as { expr?: unknown }).expr, { line: 1, column: 9 });
    });

    test("嵌套过深报 LIMIT", () => {
      let deep = "inputs.a";
      for (let k = 0; k < 14; k += 1) deep += ".b";
      assert.equal(compileExpression(deep, scope, where, "表达式").issues[0]?.code, "LIMIT");
    });
  });

  describe("作用域", () => {
    test("步骤的作用域：入参、ctx、from 的根名字、in 的名字、所在循环的 item 与 i", () => {
      const doc = docOf(fixture("08-control-flow.dsp.xml"));
      const entries = flowEntries(doc);
      const note = entries.find((entry) => entry.step.id === "note");
      assert.ok(note !== undefined);
      assert.deepEqual([...stepScope(note.step, note).names].sort(), ["ctx", "i", "inputs", "item"]);
      const notes = entries.find((entry) => entry.step.id === "notes");
      assert.ok(notes !== undefined);
      assert.deepEqual([...stepScope(notes.step, notes).names].sort(), ["ctx", "inputs", "note"]);
      const byRegion = entries.find((entry) => entry.step.id === "byRegion");
      assert.ok(byRegion !== undefined);
      assert.ok(stepScope(byRegion.step, byRegion).names.has("series"), "并行分支里能看到分支之前的步骤");
      assert.equal(stepScope(byRegion.step, byRegion).names.has("byChannel"), false, "并发分支互相看不到");
    });
  });

  describe("整份协议", () => {
    test("样例里的表达式与模板都没有问题", () => {
      for (const name of ["01-json-api.dsp.xml", "03-report-md-html-pdf.dsp.xml", "06-analysis-insight.dsp.xml", "08-control-flow.dsp.xml", "10-paged-pull-and-writeback.dsp.xml"]) {
        assert.deepEqual(checkExpressions(docOf(fixture(name))), [], name);
      }
    });

    test("when 的条件引用了作用域外的名字", () => {
      const xml = patched(fixture("08-control-flow.dsp.xml"), "inputs.months > 12", "months > 12");
      const issues = checkExpressions(docOf(xml));
      assert.equal(issues.length, 1);
      assert.match(issues[0]?.path ?? "", /test/);
      assert.match(issues[0]?.message ?? "", /when 的条件出错/);
    });

    test("模板里引用了作用域外的名字：位置是那个模板元素", () => {
      const xml = patched(fixture("08-control-flow.dsp.xml"), "{{ item.region_code }}", "{{ region_code }}");
      const issues = checkExpressions(docOf(xml));
      assert.equal(issues.length, 1);
      assert.equal(issues[0]?.stepId, "note");
      assert.match(issues[0]?.path ?? "", /request\/param/);
      assert.equal((issues[0]?.detail as { rule?: string }).rule, "TEMPLATE_COMPILE");
    });

    test("引用别的步骤的产物要写在 from 里", () => {
      const xml = patched(fixture("08-control-flow.dsp.xml"), "{{ item.region_code }}", "{{ series }}");
      const issues = checkExpressions(docOf(xml));
      assert.equal(issues.length, 1);
      assert.match(issues[0]?.message ?? "", /series/);
      assert.match(issues[0]?.hint ?? "", /步骤名/);
    });

    test("forEach 的 over 引用了后面的步骤", () => {
      const xml = patched(fixture("08-control-flow.dsp.xml"), '<forEach over="byRegion"', '<forEach over="notes"');
      const issues = checkExpressions(docOf(xml));
      assert.equal(issues.length, 1);
      assert.match(issues[0]?.message ?? "", /forEach 的 over出错/);
    });

    test("repeat 的 until 能引用循环体内的步骤与 i", () => {
      assert.deepEqual(checkExpressions(docOf(fixture("10-paged-pull-and-writeback.dsp.xml"))), []);
      const xml = patched(fixture("10-paged-pull-and-writeback.dsp.xml"), "page.hasMore == false", "page.hasMore == i");
      assert.deepEqual(checkExpressions(docOf(xml)), []);
    });

    test("行内表达式里的列名不核对", () => {
      const xml = patched(fixture("01-json-api.dsp.xml"), "inputs.months", "inputs.months");
      assert.deepEqual(checkExpressions(docOf(xml)), []);
    });
  });
});

describe("行字段表达式收紧（决策 D172）", () => {
  const deriveXml = (expr: string, query = true): string => `
<protocol xmlns="urn:dsp:protocol:2" id="demo.region.summary">
  <meta name="演示"/>
  <inputs><param name="months" type="integer" default="6" range="1,24"/></inputs>
  <flow>
    <step id="sales" tool="sql" datasource="dw">
      ${query ? `<query><from table="dws_sales_region_monthly"/><dim name="region_code"/><agg func="sum" name="sales_amt"/><agg func="sum" name="target_amt"/></query>` : `<sql><![CDATA[SELECT region_code, sales_amt, target_amt FROM dws_sales_region_monthly]]></sql>`}
    </step>
    <step id="calc" tool="formula" from="sales">
      <derive name="attainment"><![CDATA[ sales_amt / target_amt ]]></derive>
      <derive name="bad"><![CDATA[ ${expr} ]]></derive>
    </step>
  </flow>
  <outputs><output name="items" from="calc"/></outputs>
</protocol>`;

  test("声明式查询的列集已知：拼错的列名被拒并提示相近列名", () => {
    const issues = checkExpressions(docOf(deriveXml("targte_amt * 2")));
    const bad = issues.find((issue) => /bad|derive/.test(issue.message) || /targte_amt/.test(issue.message));
    assert.ok(bad !== undefined, "应报出拼错列名的问题");
    assert.match(bad.message, /没有的名字|targte_amt/);
    assert.match(String(bad.hint), /target_amt/, "提示里应给出相近列名");
  });

  test("列集已知时引用不存在的列被拒", () => {
    const issues = checkExpressions(docOf(deriveXml("total_amount / target_amt")));
    assert.ok(issues.some((issue) => /total_amount/.test(issue.message)), "total_amount 不在已知列里，应报错");
  });

  test("手写 SQL 列集不可知：保持放行", () => {
    const issues = checkExpressions(docOf(deriveXml("targte_amt * 2", false)));
    assert.deepEqual(issues, []);
  });

  test("产物声明了 fields 时按声明列核对", () => {
    const xml = `
<protocol xmlns="urn:dsp:protocol:2" id="demo.region.summary">
  <meta name="演示"/>
  <inputs/>
  <flow>
    <step id="fetch" tool="sql" datasource="dw"><sql><![CDATA[SELECT * FROM t]]></sql>
      <out name="rows" fields="amount:decimal,region:string"/>
    </step>
    <step id="calc" tool="formula" from="fetch">
      <derive name="x"><![CDATA[ amout + 1 ]]></derive>
    </step>
  </flow>
  <outputs><output name="items" from="calc"/></outputs>
</protocol>`;
    const issues = checkExpressions(docOf(xml));
    const bad = issues.find((issue) => /amout/.test(issue.message));
    assert.ok(bad !== undefined, "amout 不在声明列里，应报错");
    assert.match(String(bad.hint), /amount/);
  });
});
