import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { FileRef } from "../src/core/types.ts";
import { Decimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";
import { compileTemplate, markdownToHtml, templateIssue } from "../src/template/index.ts";

type Scope = Record<string, unknown>;
type Target = "html" | "md" | "txt" | "none";

function render(source: string, scope: Scope = {}, target: Target = "none"): string {
  return compileTemplate(source, { target })(scope);
}

/** 断言编译或渲染抛出 ExprError，并返回它。 */
function errorOf(fn: () => unknown): ExprError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
    return error;
  }
  assert.fail("应抛出 ExprError，但代码正常返回了");
}

const trend: FileRef = { handle: "f-1", name: "trend.png", media: "image/png", size: 1024 };

const regions = [
  { region_code: "华东", amount: Decimal.from("1234567.891"), target: Decimal.from("1300000"), attainment: Decimal.from("0.9497"), yoy: Decimal.from("0.123") },
  { region_code: "华北", amount: Decimal.from("987654.3"), target: Decimal.from("1000000"), attainment: Decimal.from("0.98765"), yoy: Decimal.from("-0.02") },
];

describe("模板渲染", () => {
  describe("基础", () => {
    test("插值：没有的名字是空串", () => {
      assert.equal(render("你好，{{ name }}", { name: "世界" }), "你好，世界");
      assert.equal(render("你好，{{ name }}"), "你好，");
    });

    test("表达式在模板里照常计算，数值是十进制的", () => {
      assert.equal(render("{{ amount * 2 }}", { amount: Decimal.from("1.25") }), "2.5");
      assert.equal(render("{{ 0.1 + 0.2 }}"), "0.3");
      assert.equal(render("{{ upper(region) }}-{{ len(items) }}", { region: "east", items: [1, 2, 3] }), "EAST-3");
    });

    test("按目标转义；txt 与 none 不转义", () => {
      const value = '<b>&"x"</b>';
      assert.equal(render("{{ v }}", { v: value }, "none"), value);
      assert.equal(render("{{ v }}", { v: value }, "txt"), value);
      assert.equal(render("{{ v }}", { v: value }, "html"), "&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;");
      assert.equal(render("{{ v }}", { v: value }, "md"), "&lt;b&gt;&amp;\\\"x\\\"&lt;/b&gt;");
    });

    test("格式化助手的输出不再转义：日期、千分位在 Markdown 里原样显示；json 里有数据原文，照样转义", () => {
      const scope = { ctx: { now: "2026-12-26T01:00:00.000Z", tz: "Asia/Shanghai" }, v: Decimal.from("1234.5") };
      assert.equal(render("{{ date(ctx.now) }} {{ num(v, \"#,##0.00\") }} {{ pct(0.5) }}", scope, "md"), "2026-12-26 1,234.50 50.0%");
      assert.equal(render('{{ json({ a: "<x>" }) }}', {}, "html"), '{&quot;a&quot;:&quot;&lt;x&gt;&quot;}');
      assert.equal(render('{{ json({ a: "<x>" }) }}', {}, "none"), '{"a":"<x>"}');
    });

    test("数据里的脚本与 Markdown 结构不会生效", () => {
      const evil = '<img src=x onerror="alert(1)">\n# 假标题';
      assert.equal(render("{{ v }}", { v: evil }, "html"), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;\n# 假标题");
      assert.equal(render("{{ v }}", { v: "a|b" }, "md"), "a\\|b");
    });

    test("条件", () => {
      const source = "{{#if a}}A{{else if b}}B{{else}}C{{/if}}";
      assert.equal(render(source, { a: true, b: true }), "A");
      assert.equal(render(source, { a: false, b: true }), "B");
      assert.equal(render(source, { a: null, b: 0 }), "C");
    });

    test("条件里的比较按空值传播", () => {
      assert.equal(render("{{#if missing > 0}}有{{else}}无{{/if}}"), "无");
    });
  });

  describe("循环", () => {
    const items = [
      { name: "甲", n: Decimal.from(1) },
      { name: "乙", n: Decimal.from(2) },
    ];

    test("循环体内直接写字段名；item 与 i 可用", () => {
      const source = "{{#each items}}[{{ i }}:{{ name }}/{{ item.name }}/{{ n * 10 }}]{{/each}}";
      assert.equal(render(source, { items }), "[0:甲/甲/10][1:乙/乙/20]");
    });

    test("循环体里仍能访问外层：入参与 ctx", () => {
      assert.equal(render("{{#each items}}{{ name }}@{{ inputs.m }} {{/each}}", { items, inputs: { m: 12 }, ctx: { tz: "UTC" } }), "甲@12 乙@12 ");
    });

    test("要遍历的值是空时什么都不输出；不是数组时报错并指出行号", () => {
      assert.equal(render("a{{#each items}}x{{/each}}b", {}), "ab");
      assert.equal(render("a{{#each items}}x{{/each}}b", { items: [] }), "ab");
      const error = errorOf(() => render("a\n  {{#each items}}x{{/each}}", { items: "不是数组" }));
      assert.equal(error.code, "EXPR");
      assert.equal(error.line, 2);
      assert.equal(error.column, 3);
      assert.match(error.message, /必须是数组/);
    });

    test("嵌套循环", () => {
      const scope = { groups: [{ title: "一组", members: ["a", "b"] }, { title: "二组", members: ["c"] }] };
      assert.equal(render("{{#each groups}}{{ title }}:{{#each members}}{{ item }}{{/each}};{{/each}}", scope), "一组:ab;二组:c;");
    });

    test("独占一行的标签不留下空行", () => {
      const source = ["表头", "{{#each items}}", "- {{ name }}", "{{/each}}", "表尾"].join("\n");
      assert.equal(render(source, { items }), "表头\n- 甲\n- 乙\n表尾");
    });

    test("数据里的同名列不覆盖保留名字，也不会改到原型", () => {
      const item = JSON.parse('{"inputs": "x", "ctx": "y", "item": "z", "i": "9", "__proto__": "p", "name": "甲"}') as object;
      const scope = { items: [item], inputs: { real: 1 } };
      assert.equal(render("{{#each items}}{{ inputs.real }}{{ name }}{{/each}}", scope), "1甲");
      assert.equal(Object.hasOwn({}, "polluted"), false);
      assert.equal(({} as { p?: string }).p, undefined);
    });
  });

  describe("编译期与运行期的错误", () => {
    test("表达式语法错误：编译时就报，位置是标签所在处", () => {
      const error = errorOf(() => compileTemplate("abc\n  {{ 1 + }}"));
      assert.equal(error.code, "EXPR");
      assert.equal(error.line, 2);
      assert.equal(error.column, 3);
    });

    test("未登记的函数在编译时报错", () => {
      assert.match(errorOf(() => compileTemplate("{{ foo(1) }}")).message, /foo/);
    });

    test("给定允许的名字后，引用别的名字是编译错误", () => {
      assert.doesNotThrow(() => compileTemplate("{{ a }}", { allowedNames: new Set(["a", "inputs", "ctx"]) }));
      assert.match(errorOf(() => compileTemplate("{{ b }}", { allowedNames: new Set(["a"]) })).message, /b/);
    });

    test("运行期出错也带上模板里的位置", () => {
      const error = errorOf(() => render("x\n{{ num(v) }}", { v: "不是数值" }));
      assert.equal(error.line, 2);
      assert.equal(error.column, 1);
      assert.match(error.message, /不是数值/);
    });

    test("转成统一错误模型的一条问题，并带上协议路径", () => {
      const error = errorOf(() => compileTemplate("  {{ 1 + }}"));
      const issue = templateIssue(error, "flow/step[@id='report']/template");
      assert.equal(issue.code, "EXPR");
      assert.equal(issue.message, error.message);
      assert.equal(issue.line, 1);
      assert.equal(issue.column, 3);
      assert.equal(issue.path, "flow/step[@id='report']/template");
      assert.equal(typeof issue.hint, "string");
    });
  });

  describe("助手", () => {
    test("num：默认千分位，可给样式或小数位数；空值得空串；舍入与表达式一致（半偶）", () => {
      const scope = { v: Decimal.from("1234567.891"), h: Decimal.from("1234.5") };
      const source = '{{ num(v) }}|{{ num(v, 2) }}|{{ num(h, "0.00") }}|{{ num(h, "#,##0") }}|{{ num(none) }}|{{ num(h, 0) }}';
      assert.equal(render(source, scope), "1,234,567.89|1,234,567.89|1234.50|1,234||1,234");
      assert.equal(render('{{ num(0.125, "0.00") }}'), "0.12");
      assert.equal(render('{{ num(1235.5, "#,##0") }}'), "1,236");
    });

    test("pct：比例转成百分比", () => {
      const scope = { v: Decimal.from("0.1234") };
      const source = '{{ pct(v) }}|{{ pct(v, 2) }}|{{ pct(v, "0.00%") }}|{{ pct(v, "0.00") }}|{{ pct(v, 0) }}|{{ pct(none) }}';
      assert.equal(render(source, scope), "12.3%|12.34%|12.34%|12.34%|12%|");
    });

    test("date：按协议时区格式化，默认只到日", () => {
      const scope = { ctx: { now: "2026-12-26T00:30:45.000Z", tz: "Asia/Shanghai" } };
      assert.equal(render('{{ date(ctx.now) }} {{ date(ctx.now, "YYYY-MM-DD HH:mm") }}', scope), "2026-12-26 2026-12-26 08:30");
      assert.equal(render("{{ date(ctx.now) }}", { ctx: { now: "2026-12-26T00:30:45.000Z", tz: "UTC" } }), "2026-12-26");
      assert.equal(render("{{ date(none) }}"), "");
    });

    test("json：十进制数输出成 number 或字符串", () => {
      assert.equal(render('{{ json({ a: 1 + 1, b: "x" }) }}'), '{"a":2,"b":"x"}');
      assert.equal(render("{{ json({ a: 0.1 + 0.2 }) }}"), '{"a":0.3}');
      assert.equal(render("{{ json(v) }}", { v: Decimal.from("123456789012345678") }), '"123456789012345678"');
      assert.equal(render("{{ json(v, 2) }}", { v: { a: [1] } }), '{\n  "a": [\n    1\n  ]\n}');
      assert.equal(render("{{ json(null) }}"), "null");
    });

    test("table：列声明与数字格式，按目标各有形态", () => {
      const rows = [{ region_code: "华东", amount: Decimal.from("1234.5") }, { region_code: "<华北>", amount: null }];
      const spec = '"region_code:大区,amount:销售额:#,##0"';
      assert.equal(
        render(`{{ table(rows, ${spec}) }}`, { rows }, "html"),
        [
          "<table>",
          "  <thead>",
          '    <tr><th>大区</th><th class="num">销售额</th></tr>',
          "  </thead>",
          "  <tbody>",
          '    <tr><td>华东</td><td class="num">1,234</td></tr>',
          '    <tr><td>&lt;华北&gt;</td><td class="num"></td></tr>',
          "  </tbody>",
          "</table>",
        ].join("\n"),
      );
      assert.equal(render(`{{ table(rows, ${spec}) }}`, { rows }, "md"), "| 大区 | 销售额 |\n| --- | ---: |\n| 华东 | 1,234 |\n| &lt;华北&gt; |  |");
      assert.equal(render('{{ table(rows, "region_code:大区") }}', { rows }, "txt"), "大区\n华东\n<华北>");
    });

    test("table：省略列声明时取第一行的键；一列都没有时什么都不输出；数值列靠右", () => {
      assert.equal(render("{{ table(rows) }}", { rows: [] }, "md"), "");
      assert.equal(render("{{ table(rows) }}", { rows: null }, "html"), "");
      assert.equal(render("{{ table(rows) }}", { rows: [{ a: 1 }] }, "md"), "| a |\n| ---: |\n| 1 |");
      assert.equal(render('{{ table(rows, ["a", "b"]) }}', { rows: [{ a: 1 }] }, "md"), "| a | b |\n| ---: | --- |\n| 1 |  |");
    });

    test("column 与 seriesBy：整理数据", () => {
      const rows = [
        { month: "1月", region: "华东", sales: Decimal.from(10) },
        { month: "1月", region: "华北", sales: Decimal.from(5) },
        { month: "2月", region: "华东", sales: Decimal.from(20) },
      ];
      assert.equal(render('{{ json(column(rows, "sales")) }}', { rows }), "[10,5,20]");
      assert.equal(render('{{ sum(column(rows, "sales")) }}', { rows }), "35");
      assert.equal(
        render('{{ json(seriesBy(rows, "month", "sales", "region")) }}', { rows }),
        '{"categories":["1月","2月"],"series":[{"name":"华东","type":"line","data":[10,20]},{"name":"华北","type":"line","data":[5,null]}]}',
      );
      // 不分系列时，同一个类目出现多行取最后一行。
      assert.equal(render('{{ json(seriesBy(rows, "month", "sales").series) }}', { rows }), '[{"type":"line","data":[5,20]}]');
    });

    test("image：文件引用转成地址；只给一个参数时只输出地址；装配时可以换地址的拼法", () => {
      assert.equal(render("![走势]({{ image(f) }})", { f: trend }, "md"), "![走势](/dsp/files/f-1)");
      assert.equal(render('<img src="{{ image(f) }}" alt="走势">', { f: trend }, "html"), '<img src="/dsp/files/f-1" alt="走势">');
      assert.equal(render("{{ image(f) }}", { f: trend }, "txt"), "/dsp/files/f-1");
      assert.equal(render("{{ image(none) }}"), "");
      const custom = compileTemplate("{{ image(f) }}", { target: "md", fileUrl: (ref) => `/api/dsp/files/${ref.handle}?name=${ref.name}` });
      assert.equal(custom({ f: trend }), "/api/dsp/files/f-1?name=trend.png");
    });

    test("image：给了说明文字时输出当前目标的图片写法", () => {
      assert.equal(render('{{ image(f, "走势") }}', { f: trend }, "md"), "![走势](/dsp/files/f-1)");
      assert.equal(render('{{ image(f, "走势") }}', { f: trend }, "html"), '<img src="/dsp/files/f-1" alt="走势">');
      assert.equal(render('{{ image(f, "[a]") }}', { f: trend }, "md"), "![a](/dsp/files/f-1)");
      assert.equal(render('{{ image("https://x/a.png", "图") }}', {}, "html"), '<img src="https://x/a.png" alt="图">');
    });

    test("image：不安全的地址报错；html 目标更早一步在脚本检查里拦下 javascript 地址", () => {
      assert.match(errorOf(() => render('{{ image("javascript:alert(1)") }}', {}, "md")).message, /图片地址只支持/);
      assert.match(errorOf(() => render('{{ image("javascript:alert(1)") }}', {}, "html")).message, /不能有脚本/);
      assert.equal(render('{{ image("data:image/png;base64,iVBORw0KGgo=", "图") }}', {}, "html"), '<img src="data:image/png;base64,iVBORw0KGgo=" alt="图">');
    });

    test("md：html 目标里转成 HTML 片段且不再转义；md 目标里原样输出", () => {
      const doc = "# 标题\n\n- 甲 <b>";
      assert.equal(render("{{ md(doc) }}", { doc }, "html"), "<h1>标题</h1>\n<ul>\n<li>甲 &lt;b&gt;</li>\n</ul>");
      assert.equal(render("{{ md(doc) }}", { doc }, "md"), doc);
      assert.equal(render("{{ md(doc) }}", { doc: null }, "md"), "");
    });
  });

  describe("分片", () => {
    test("版式分片包住其余内容，参数在调用处求值", () => {
      const html = render('{{> layout title="各大区 报告" }}\n<h1>正文</h1>\n', {}, "html");
      assert.ok(html.startsWith("<!doctype html>"), html.slice(0, 40));
      assert.ok(html.includes("<title>各大区 报告</title>"), "标题应来自参数");
      assert.ok(html.includes("<main>\n<h1>正文</h1>\n\n</main>"), html.slice(html.indexOf("<main>"), html.indexOf("</main>")));
      assert.ok(html.includes("default-src 'none'"), "内容安全策略应禁止脚本");
    });

    test("版式的参数来自数据时照样转义", () => {
      const html = render("{{> layout title=title }}\nx", { title: "<script>x</script>" }, "html");
      assert.ok(html.includes("<title>&lt;script&gt;x&lt;/script&gt;</title>"));
      assert.ok(!html.includes("<script>"));
    });

    test("登记的分片：参数按表达式求值，分片里能用调用处的名字，也能用别的分片", () => {
      const partials = { card: "## {{ title }}\n{{> footer note=note }}", footer: "> {{ note }} / {{ upper(ctx.mark) }}" };
      const out = compileTemplate("{{> card title=report.name }}\n", { partials })({ report: { name: "季报" }, note: "草稿", ctx: { mark: "draft" } });
      assert.equal(out, "## 季报\n> 草稿 / DRAFT");
    });

    test("没有登记的分片在编译时报错，并列出可用的", () => {
      const error = errorOf(() => compileTemplate("{{> card }}"));
      assert.match(error.message, /没有登记名叫"card"的分片/);
      assert.match(error.hint ?? "", /layout/);
    });

    test("版式分片只能有一个，且只能写在最外层", () => {
      assert.match(errorOf(() => compileTemplate("{{> layout }}\n{{> layout }}", { target: "html" })).message, /只能写一个/);
      assert.match(errorOf(() => compileTemplate("{{#if a}}\n{{> layout }}\nx\n{{/if}}", { target: "html" })).message, /最外层/);
    });

    test("分片互相引用成环时在编译时报错，不死循环", () => {
      const partials = { a: "A{{> b }}", b: "B{{> a }}" };
      const error = errorOf(() => compileTemplate("{{> a }}", { partials }));
      assert.match(error.message, /成环：a → b → a/);
    });
  });

  describe("html 目标的脚本检查", () => {
    test("script 标签、事件属性、javascript 地址在编译时报错", () => {
      for (const source of ["<script>alert(1)</script>", '<div onclick="go()">x</div>', '<a href="javascript:void(0)">x</a>', "< IMG SRC=javaScript:x >"]) {
        const error = errorOf(() => compileTemplate(source, { target: "html" }));
        assert.match(error.message, /不能有脚本/, source);
      }
    });

    test("正文里的普通 on 单词不误报；md 目标与 txt 目标不做这项检查", () => {
      assert.doesNotThrow(() => compileTemplate("<p>comparison = 1，按钮 on</p>", { target: "html" }));
      assert.doesNotThrow(() => compileTemplate("onclick=1", { target: "md" }));
    });
  });

  describe("样例 03 的模板", () => {
    const xml = readFileSync(join(import.meta.dirname, "fixtures", "protocols", "03-report-md-html-pdf.dsp.xml"), "utf8");

    /** 取某个步骤里 template 的正文。 */
    function templateOf(stepId: string): string {
      const start = xml.indexOf(`<step id="${stepId}"`);
      assert.ok(start >= 0, `样例里应有步骤 ${stepId}`);
      const openTag = "<template><![CDATA[";
      const open = xml.indexOf(openTag, start) + openTag.length;
      return xml.slice(open, xml.indexOf("]]></template>", open));
    }

    const scope: Scope = {
      inputs: { months: 12 },
      ctx: { now: "2026-12-26T01:00:00.000Z", tz: "Asia/Shanghai" },
      base: regions,
      trend,
    };

    test("Markdown 报告", () => {
      const md = compileTemplate(templateOf("report"), { target: "md" })(scope);
      assert.ok(md.includes("# 各大区销售汇总（近 12 个月）"), md);
      assert.ok(md.includes("生成时间：2026-12-26 09:00"), md);
      assert.ok(md.includes("| 大区 | 销售额 | 目标 | 达成率 | 同比 |"), md);
      assert.ok(md.includes("\n| 华东 | 1,234,568 | 1,300,000 | 95.0% | 12.3% |"), md);
      assert.ok(md.includes("\n| 华北 | 987,654 | 1,000,000 | 98.8% | -2.0% |"), md);
      assert.ok(md.trimEnd().endsWith("![各大区销售额走势](/dsp/files/f-1)"), md.slice(-60));
      // 表格的行之间没有空行，整张表才是一张表。
      assert.ok(!md.includes("|\n\n|"), md);
    });

    test("Markdown 报告能转成 HTML 表格", () => {
      const html = markdownToHtml(compileTemplate(templateOf("report"), { target: "md" })(scope));
      assert.ok(html.includes("<td>华东</td><td style=\"text-align:right\">1,234,568</td>"), html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>")));
      assert.ok(html.includes("<td>华东</td>"), html);
      assert.ok(html.includes('<img src="/dsp/files/f-1" alt="各大区销售额走势">'), html);
    });

    test("网页：套版式，Markdown 正文转成片段", () => {
      const md = compileTemplate(templateOf("report"), { target: "md" })(scope);
      const html = compileTemplate(templateOf("page"), { target: "html" })({ ...scope, doc: md });
      assert.ok(html.startsWith("<!doctype html>"));
      assert.ok(html.includes("<title>各大区销售汇总报告</title>"));
      assert.ok(html.includes('<article class="report">\n  <h1>各大区销售汇总报告</h1>\n  <h1>各大区销售汇总（近 12 个月）</h1>'), html.slice(html.indexOf("<article"), html.indexOf("<article") + 200));
      assert.ok(html.includes("<table>"), "表格应已转成 HTML");
      assert.ok(!html.includes("{{"), "不应残留模板标签");
    });
  });
});
