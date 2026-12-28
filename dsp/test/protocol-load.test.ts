// 加载测试：12 个样例零错误；每一类形状错误至少一个负例，断言错误码、规则标识、路径与行号。

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { allSteps, loadProtocol, ruleOf } from "../src/protocol/index.ts";
import type { LoadResult } from "../src/protocol/index.ts";
import type { Issue } from "../src/core/errors.ts";

const FIXTURES = new URL("./fixtures/protocols/", import.meta.url);

type Parts = Partial<Record<"xmlns" | "attrs" | "meta" | "inputs" | "flow" | "outputs" | "tail", string>>;

/** 一份合法的最小协议。各段可以替换，传空串得到空元素；omit 里列出的段落整段去掉。 */
function doc(parts: Parts = {}, omit: readonly string[] = []): string {
  const {
    xmlns = "urn:dsp:protocol:2",
    attrs = 'id="a.b"',
    meta = `<meta name="t"/>`,
    inputs = `<inputs/>`,
    flow = `<step id="a" tool="expr"><expr>1</expr></step>`,
    outputs = `<outputs><output name="out" from="a"/></outputs>`,
    tail = "",
  } = parts;
  const keep = (name: "meta" | "inputs" | "outputs" | "tail", xml: string): string => (omit.includes(name) ? "" : xml);
  const ns = xmlns === "" ? "" : ` xmlns="${xmlns}"`;
  const body = omit.includes("flow") ? "" : `<flow>${flow}</flow>`;
  return `<protocol${ns} ${attrs}>${keep("meta", meta)}${keep("inputs", inputs)}${body}${keep("outputs", outputs)}${keep("tail", tail)}</protocol>`;
}

const SQL = `<step id="s" tool="sql" datasource="dw"><sql>SELECT 1</sql></step>`;
const HTTP = `<step id="h" tool="http"><request url="https://h.example.com/x"><param name="p">1</param></request><auth cred="none"/></step>`;
const FORMULA = `<step id="f" tool="formula" from="s"><sort by="a"/><join left="s" right="s" on="id"/><limit count="1"/><unnest field="out.data"/></step>`;
const RENDER = `<step id="r" tool="render" to="md"><opt name="w" value="1"/><template>x</template></step>`;
const RENDER_XLSX = `<step id="r" tool="render" to="xlsx"><sheets><sheet name="S" from="s"/></sheets></step>`;
const TESTS = `<tests><case name="c"><with><param name="months">6</param></with><expect from="s" between="-1,10"/></case></tests>`;
const EXPOSE = `<expose><api path="/v1/x" rate="120/min"/><schedule cron="0 7 * * 1"><deliver url="https://h.example.com/h" cred="none"/></schedule></expose>`;
const PARAM = (name = "x", attrs = `type="string"`): string => `<inputs><param name="${name}" ${attrs}/></inputs>`;
const FLOW_WITH = (...steps: string[]): string => steps.join("");

/** 加载并断言恰好一条问题，且规则标识与路径符合预期；返回这条问题。 */
function one(xml: string, rule: string, path: string): Issue {
  const result = loadProtocol(xml);
  assert.equal(result.errors.length, 1, JSON.stringify(result.errors, null, 2));
  const issue = result.errors[0];
  assert.ok(issue !== undefined);
  assert.equal(issue.code, "SCHEMA", issue.message);
  assert.equal(ruleOf(issue), rule, issue.message);
  assert.equal(issue.path, path, issue.message);
  assert.equal(typeof issue.hint, "string");
  assert.ok((issue.hint ?? "").length > 0, "应有修复提示");
  assert.equal(typeof issue.line, "number", "应有行号");
  return issue;
}

/** 只看规则标识为 rule 的问题。 */
function only(xml: string, rule: string): Issue[] {
  return loadProtocol(xml).errors.filter((issue) => ruleOf(issue) === rule);
}

describe("样例", () => {
  const files = readdirSync(FIXTURES).filter((name) => name.endsWith(".dsp.xml")).sort();
  /** 每个样例的协议 id 与用到的内置工具（已排序；控制结构里的步骤也算）。 */
  const expected: Record<string, [string, string[]]> = {
    "01-json-api.dsp.xml": ["sales.region.summary", ["formula", "sql"]],
    "02-excel-export.dsp.xml": ["sales.region.summary.export", ["protocol", "render", "sql"]],
    "03-report-md-html-pdf.dsp.xml": ["sales.region.summary.report", ["protocol", "render", "sql"]],
    "04-chart-png.dsp.xml": ["sales.region.summary.chart", ["render", "sql"]],
    "05-api-call-cookie-passthrough.dsp.xml": ["crm.region.tickets", ["formula", "http", "sql"]],
    "06-analysis-insight.dsp.xml": ["sales.region.anomaly", ["llm", "sql"]],
    "07-schedule-push.dsp.xml": ["sales.region.summary.weekly", ["protocol", "render"]],
    "08-control-flow.dsp.xml": ["sales.region.breakdown", ["formula", "http", "sql"]],
    "09-file-input-match.dsp.xml": ["sales.customer.match", ["formula", "sql"]],
    "10-paged-pull-and-writeback.dsp.xml": ["erp.orders.daily", ["expr", "formula", "http"]],
    "11-script-format.dsp.xml": ["sales.region.prosperity", ["script", "sql"]],
    "12-declarative-query.dsp.xml": ["sales.region.summary", ["formula", "sql"]],
  };

  it("夹具目录里是 12 个样例，与设计稿的样例清单一致", () => {
    assert.deepEqual(files, Object.keys(expected).sort());
  });

  for (const file of files) {
    it(`${file} 加载零错误`, () => {
      const result: LoadResult = loadProtocol(readFileSync(new URL(file, FIXTURES), "utf8"));
      assert.deepEqual(result.errors, [], JSON.stringify(result.errors, null, 2));
      assert.ok(result.doc !== undefined, "应有 doc");
      const [id, tools] = expected[file] ?? assert.fail(`清单里没有 ${file}`);
      assert.equal(result.doc.id, id);
      assert.deepEqual([...new Set(allSteps(result.doc).map((step) => step.tool))].sort(), tools, `${file} 里用到的工具`);
      assert.equal(result.doc.schemaVersion, "2.0");
      assert.notEqual(result.doc.meta.name, "");
      assert.ok(result.doc.outputs.length >= 1);
    });
  }

  it("每条问题的路径都按约定定位，行号指向出问题的元素", () => {
    const xml = [
      `<protocol xmlns="urn:dsp:protocol:2" id="a.b">`,
      `  <meta name="t"/>`,
      `  <inputs>`,
      `    <param name="months" type="jso"/>`,
      `  </inputs>`,
      `  <flow>`,
      `    <step id="a" tool="expr" retry="x">`,
      `      <expr>1</expr>`,
      `      <foo/>`,
      `    </step>`,
      `    <step id="b" tool="formula">`,
      `      <sort by="a >>"/>`,
      `    </step>`,
      `  </flow>`,
      `  <outputs><output name="out" from="a"/></outputs>`,
      `  <expose><api path="x"/></expose>`,
      `</protocol>`,
    ].join("\n");
    const result = loadProtocol(xml);
    const sorted = [...result.errors].sort((x, y) => (x.line ?? 0) - (y.line ?? 0));
    assert.deepEqual(
      sorted.map((issue) => [ruleOf(issue), issue.path, issue.line]),
      [
        ["ATTR_VALUE", "inputs/param[@name='months']", 4],
        ["ATTR_VALUE", "flow/step[@id='a']", 7],
        ["ELEMENT_UNKNOWN", "flow/step[@id='a']/foo[1]", 9],
        ["ATTR_VALUE", "flow/step[@id='b']/sort[1]", 12],
        ["ATTR_VALUE", "expose/api[1]", 16],
      ],
    );
    for (const issue of sorted) {
      assert.equal(issue.code, "SCHEMA");
      assert.equal(issue.column, undefined);
      assert.ok(issue.message.length > 0 && (issue.hint ?? "").length > 0);
    }
  });
});

describe("XML 语法错误", () => {
  it("标签不匹配：XML_PARSE，带行列，没有 doc", () => {
    const result = loadProtocol(`<protocol>\n  <a></b>\n</protocol>`);
    assert.equal(result.doc, undefined);
    assert.equal(result.errors.length, 1);
    const issue = result.errors[0];
    assert.ok(issue !== undefined);
    assert.equal(issue.code, "XML_PARSE");
    assert.equal(ruleOf(issue), "XML_PARSE");
    assert.equal(issue.line, 2);
    assert.equal(issue.column, 6);
    assert.equal(issue.path, undefined);
    assert.ok(issue.message.includes("</b>"));
    assert.ok((issue.hint ?? "").includes("XML"));
  });

  it("裸露的 & 与空输入", () => {
    const amp = loadProtocol(doc({ meta: `<meta name="a & b"/>` })).errors[0];
    assert.equal(amp?.code, "XML_PARSE");
    assert.equal(amp?.line, 1);
    const empty = loadProtocol("");
    assert.equal(empty.doc, undefined);
    assert.equal(empty.errors[0]?.code, "XML_PARSE");
  });

  it("非字符串输入是程序错误，直接抛出", () => {
    assert.throws(() => loadProtocol(42 as unknown as string), TypeError);
  });
});

describe("根元素", () => {
  it("根元素必须是 <protocol>", () => {
    const result = loadProtocol(`<foo><bar/></foo>`);
    assert.equal(result.doc, undefined);
    const issue = result.errors[0];
    assert.ok(issue !== undefined);
    assert.equal(ruleOf(issue), "ROOT");
    assert.equal(issue.path, "protocol");
  });

  it("必须声明协议命名空间", () => {
    one(doc({ xmlns: "" }), "NAMESPACE", "protocol");
    one(doc({ xmlns: "urn:other" }), "NAMESPACE", "protocol");
  });

  it("id 必填，且是点分的小写标识", () => {
    one(doc({ attrs: "" }), "ATTR_MISSING", "protocol");
    one(doc({ attrs: 'id="Abc"' }), "ATTR_VALUE", "protocol");
    one(doc({ attrs: 'id="abc"' }), "ATTR_VALUE", "protocol");
    assert.equal(loadProtocol(doc({ attrs: 'id="a.b_c.d1"' })).errors.length, 0);
  });

  it("version 是正整数；schemaVersion 只支持 2.0", () => {
    one(doc({ attrs: 'id="a.b" version="0"' }), "ATTR_VALUE", "protocol");
    one(doc({ attrs: 'id="a.b" version="1.5"' }), "ATTR_VALUE", "protocol");
    one(doc({ attrs: 'id="a.b" schemaVersion="1.0"' }), "SCHEMA_VERSION", "protocol");
    assert.equal(loadProtocol(doc({ attrs: 'id="a.b" version="7" schemaVersion="2.0"' })).errors.length, 0);
  });
});

describe("段落", () => {
  it("meta、inputs、flow、outputs 必须各有一个（路径不带隐含的根）", () => {
    one(doc({}, ["meta"]), "ELEMENT_MISSING", "meta");
    one(doc({}, ["inputs"]), "ELEMENT_MISSING", "inputs");
    one(doc({}, ["flow"]), "ELEMENT_MISSING", "flow");
    one(doc({}, ["outputs"]), "ELEMENT_MISSING", "outputs");
  });

  it("只能出现一次的段落重复时，问题指向第二个", () => {
    one(doc({ tail: `<meta name="t2"/>` }), "ELEMENT_TOO_MANY", "meta[2]");
    one(doc({ tail: `<flow><step id="z" tool="expr"><expr>1</expr></step></flow>` }), "ELEMENT_TOO_MANY", "flow[2]");
    one(doc({ tail: `<policies/><policies/>` }), "ELEMENT_TOO_MANY", "policies[2]");
  });

  it("容器里至少要有一个编排节点", () => {
    const body = `<step id="b" tool="expr"><expr>1</expr></step>`;
    one(doc({ flow: "" }), "BODY_EMPTY", "flow");
    one(doc({ flow: `<choose><when><test>1</test>${body}</when><otherwise/></choose>` }), "BODY_EMPTY", "flow/choose/otherwise");
    one(doc({ flow: `<forEach over="a" maxIterations="3" concurrency="2"/>${SQL}` }), "BODY_EMPTY", "flow/forEach");
  });

  it("outputs 至少有一个 output；intent 要有 question", () => {
    one(doc({ outputs: `<outputs/>` }), "ELEMENT_MISSING", "outputs/output");
    one(doc({ tail: `<intent><paraphrase>p</paraphrase></intent>` }), "ELEMENT_MISSING", "intent/question");
    one(doc({ tail: `<tests/>` }), "ELEMENT_MISSING", "tests/case");
    one(doc({ tail: `<tests><case name="c"/></tests>` }), "ELEMENT_MISSING", "tests/case[@name='c']/expect");
    one(doc({ tail: `<tests><case name="c"><with/><expect from="a"/></case></tests>` }), "ELEMENT_MISSING", "tests/case[@name='c']/with/param");
  });
});

describe("属性", () => {
  it("必填属性缺失", () => {
    one(doc({ flow: `<step tool="expr"><expr>1</expr></step>` }), "ATTR_MISSING", "flow/step[1]");
    one(doc({ flow: `<step id="a"><expr>1</expr></step>` }), "ATTR_MISSING", "flow/step[@id='a']");
    assert.equal(loadProtocol(doc({ flow: `<step id="a" tool="sql" datasource="dw"><sql/></step>` })).errors.length, 0); // sql 的正文是 xs:string，空串合法
  });

  it("枚举取值", () => {
    one(doc({ flow: `<step id="a" tool="expr" onError="stop"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: `<step id="s" tool="sql" datasource="dw" onTruncate="yes"><sql>SELECT 1</sql></step>` }), "ATTR_VALUE", "flow/step[@id='s']");
    one(doc({ inputs: PARAM("x", 'type="jso"') }), "ATTR_VALUE", "inputs/param[@name='x']");
    one(doc({ tail: `<semantics><binding kind="tag" ref="m"/></semantics>` }), "ATTR_VALUE", "semantics/binding[1]");
    const issue = one(doc({ inputs: PARAM("x", 'type="jso"') }), "ATTR_VALUE", "inputs/param[@name='x']");
    assert.ok(issue.message.includes("string、number、integer"));
  });

  it("整数与范围", () => {
    one(doc({ flow: `<step id="a" tool="expr" retry="abc"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    const negative = one(doc({ flow: `<step id="a" tool="expr" retry="-1"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    assert.ok(negative.message.includes("非负整数") && negative.message.includes("retry"), negative.message);
    one(doc({ flow: `<step id="s" tool="sql" datasource="dw" maxRows="1.5"><sql>SELECT 1</sql></step>` }), "ATTR_VALUE", "flow/step[@id='s']");
    one(doc({ flow: `${SQL}<forEach over="s" maxIterations="0" concurrency="4"><step id="e" tool="expr"><expr>1</expr></step></forEach>` }), "ATTR_VALUE", "flow/forEach");
    one(doc({ flow: `${SQL}<forEach over="s" maxIterations="5" concurrency="17"><step id="e" tool="expr"><expr>1</expr></step></forEach>` }), "ATTR_VALUE", "flow/forEach");
    one(doc({ flow: FORMULA.replace('count="1"', 'count="0"') }), "ATTR_VALUE", "flow/step[@id='f']/limit[1]");
    const issue = one(doc({ flow: `${SQL}<forEach over="s" maxIterations="1001" concurrency="4"><step id="e" tool="expr"><expr>1</expr></step></forEach>` }), "ATTR_VALUE", "flow/forEach");
    assert.ok(issue.message.includes("1 到 1000"));
  });

  it("布尔值只认 true、false、1、0", () => {
    one(doc({ inputs: PARAM("x", 'type="string" required="yes"') }), "ATTR_VALUE", "inputs/param[@name='x']");
    assert.equal(loadProtocol(doc({ inputs: PARAM("x", 'type="string" required="1" multiple="0"') })).errors.length, 0);
  });

  it("时长、限流", () => {
    one(doc({ flow: `<step id="a" tool="expr" timeout="30"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: `<step id="a" tool="expr" timeout="1.5s"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ tail: EXPOSE.replace("120/min", "120/minute") }), "ATTR_VALUE", "expose/api[1]");
    one(doc({ outputs: `<outputs><output name="out" from="a" ttl="7"/></outputs>` }), "ATTR_VALUE", "outputs/output[@name='out']");
    assert.equal(loadProtocol(doc({ flow: `<step id="a" tool="expr" timeout="1500ms"><expr>1</expr></step>`, tail: EXPOSE })).errors.length, 0);
  });

  it("接口路径、媒体类型、定时表达式、凭据引用、请求头名称", () => {
    one(doc({ tail: `<expose><api path="x"/></expose>` }), "ATTR_VALUE", "expose/api[1]");
    one(doc({ tail: `<expose><api path="/v1/a b"/></expose>` }), "ATTR_VALUE", "expose/api[1]");
    one(doc({ flow: `<step id="a" tool="expr"><out name="o" media="png"/><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']/out[1]");
    one(doc({ tail: `<expose><schedule cron="bad"/></expose>` }), "ATTR_VALUE", "expose/schedule[1]");
    one(doc({ flow: HTTP.replace('cred="none"', 'cred="secret"') }), "ATTR_VALUE", "flow/step[@id='h']/auth");
    one(doc({ flow: HTTP.replace('name="p"', 'name="X A"') }), "ATTR_VALUE", "flow/step[@id='h']/request/param[1]");
  });

  it("地址：模板里可以有空格，地址本身不行；必填的地址不能为空", () => {
    assert.equal(loadProtocol(doc({ flow: HTTP.replace("https://h.example.com/x", "https://h.example.com/x/{{ inputs.a b }}") })).errors.length, 0);
    one(doc({ flow: HTTP.replace("https://h.example.com/x", "https://h.example.com/a b") }), "ATTR_VALUE", "flow/step[@id='h']/request");
    one(doc({ flow: HTTP.replace('url="https://h.example.com/x"', 'url=""') }), "ATTR_MISSING", "flow/step[@id='h']/request");
  });

  it("列表：引用、列名、排序键", () => {
    one(doc({ flow: `<step id="a" tool="expr" from="a,,b"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: `<step id="a" tool="expr" from=""><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: `<step id="a" tool="expr" from="a-b"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: FORMULA.replace('on="id"', 'on="id-name"') }), "ATTR_VALUE", "flow/step[@id='f']/join[1]");
    one(doc({ flow: FORMULA.replace('by="a"', 'by="a >>"') }), "ATTR_VALUE", "flow/step[@id='f']/sort[1]");
    one(doc({ flow: FORMULA.replace('field="out.data"', 'field="a.b.c.d"') }), "ATTR_VALUE", "flow/step[@id='f']/unnest[1]");
    assert.equal(loadProtocol(doc({ flow: `<step id="a" tool="expr" from="inputs.roster, s"><expr>1</expr></step>${SQL}` })).errors.length, 0);
    assert.equal(loadProtocol(doc({ flow: FORMULA.replace('by="a"', 'by="a desc, b asc, c"') })).errors.length, 0);
  });

  it("其他词法：工具名、协议标识、内存、用例名、区间", () => {
    one(doc({ flow: `<step id="a" tool="SQL"><expr>1</expr></step>` }), "ATTR_VALUE", "flow/step[@id='a']");
    one(doc({ flow: `<step id="p" tool="protocol"><call id="abc" alias="x"/></step>` }), "ATTR_VALUE", "flow/step[@id='p']/call");
    one(doc({ flow: `<step id="c" tool="script"><out name="o"/><code lang="javascript" memory="1TB">1</code></step>` }), "ATTR_VALUE", "flow/step[@id='c']/code");
    one(doc({ tail: `<tests><case name="Happy Path"><expect from="a"/></case></tests>` }), "ATTR_VALUE", "tests/case[@name='Happy Path']");
    one(doc({ tail: TESTS.replace('between="-1,10"', 'between="1"') }), "ATTR_VALUE", "tests/case[@name='c']/expect[1]");
    assert.equal(loadProtocol(doc({ flow: `<step id="p" tool="net.fetch"><call version="1"/></step>` .replace('<call version="1"/>', "") })).errors.length, 0);
  });
});

describe("未知元素与属性", () => {
  it("未知属性", () => {
    one(doc({ flow: `<step id="a" tool="expr" foo="1"><expr>1</expr></step>` }), "ATTR_UNKNOWN", "flow/step[@id='a']");
    one(doc({ meta: `<meta name="t" colour="red"/>` }), "ATTR_UNKNOWN", "meta");
    const issue = one(doc({ flow: `<step id="a" tool="expr" foo="1"><expr>1</expr></step>` }), "ATTR_UNKNOWN", "flow/step[@id='a']");
    assert.ok((issue.hint ?? "").includes("tool"));
  });

  it("属性里写表达式：提示写到子元素正文", () => {
    for (const xml of [
      doc({ flow: `<step id="a" tool="expr" value="x > 1"><expr>1</expr></step>` }),
      doc({ flow: `${SQL}<choose><when test="a &gt; 12"><step id="b" tool="expr"><expr>1</expr></step></when></choose>` }),
      doc({ flow: `<step id="f" tool="formula"><filter where="a &amp;&amp; b"/></step>` }),
      doc({ flow: `${SQL}<repeat maxIterations="3" until="a || b"><step id="e" tool="expr"><expr>1</expr></step></repeat>` }),
    ]) {
      const issue = loadProtocol(xml).errors.find((item) => ruleOf(item) === "ATTR_EXPRESSION");
      assert.ok(issue !== undefined, `应报 ATTR_EXPRESSION：${xml}`);
      assert.equal(issue.code, "SCHEMA");
      assert.ok((issue.hint ?? "").includes("子元素"), issue.hint);
    }
    assert.equal(ruleOf(one(doc({ flow: `<step id="a" tool="expr" value="x > 1"><expr>1</expr></step>` }), "ATTR_EXPRESSION", "flow/step[@id='a']")), "ATTR_EXPRESSION");
    // 字面量属性里的大于号是允许的；小于号按 XML 规则写成 &lt;
    assert.equal(loadProtocol(doc({ meta: `<meta name="a > b" description="x &lt; y"/>` })).errors.length, 0);
  });

  it("未知元素", () => {
    one(doc({ flow: `${SQL}<foo/>` }), "ELEMENT_UNKNOWN", "flow/foo[1]");
    one(doc({ flow: `<step id="a" tool="expr"><expr><b>1</b></expr></step>` }), "ELEMENT_UNKNOWN", "flow/step[@id='a']/expr/b[1]");
    one(doc({ tail: `<expose><webhook url="https://h/x"/></expose>` }), "ELEMENT_UNKNOWN", "expose/webhook[1]");
  });

  it("已知元素出现在不该出现的位置", () => {
    one(doc({ meta: `<meta name="t"><question/></meta>` }), "ELEMENT_UNEXPECTED", "meta/question[1]");
    one(doc({ tail: `<intent><question>q</question></intent>`, inputs: `${PARAM()}<param name="y" type="string"/>` }), "ELEMENT_UNEXPECTED", "param[1]");
    one(doc({ flow: `<step id="a" tool="expr"><when/></step>` }), "ELEMENT_UNEXPECTED", "flow/step[@id='a']/when[1]");
    const issue = one(doc({ meta: `<meta name="t"><question/></meta>` }), "ELEMENT_UNEXPECTED", "meta/question[1]");
    assert.ok((issue.hint ?? "").includes("meta"));
  });

  it("不该有文本的地方出现文本", () => {
    one(doc({ flow: `oops<step id="a" tool="expr"><expr>1</expr></step>` }), "TEXT_UNEXPECTED", "flow");
    one(doc({ flow: `<step id="a" tool="expr">oops<expr>1</expr></step>` }), "TEXT_UNEXPECTED", "flow/step[@id='a']");
    assert.equal(loadProtocol(doc({ flow: `<step id="a" tool="expr">\n  <expr>1</expr>\n</step>` })).errors.length, 0);
  });

  it("命名空间声明不算属性", () => {
    assert.equal(loadProtocol(doc({ attrs: 'id="a.b" xmlns:x="urn:other"' })).errors.length, 0);
  });
});

describe("插件元素", () => {
  it("带命名空间前缀的元素只允许出现在 step 与 expose 里", () => {
    const ok = doc({
      flow: `<step id="a" tool="net.fetch"><out name="o"/><x:option flag="1" mode="fast"/></step>`,
      tail: `<expose><x:webhook url="https://h/x"/></expose>`,
    });
    assert.deepEqual(loadProtocol(ok).errors, []);
    one(doc({ flow: `<x:ext a="1"/>${SQL}` }), "PLUGIN_ELEMENT", "flow/x:ext[1]");
    one(doc({ meta: `<meta name="t"><x:ext/></meta>` }), "PLUGIN_ELEMENT", "meta/x:ext[1]");
  });
});

describe("出现次数与唯一性", () => {
  it("choose 至少一个 when；when 要有 test；otherwise 至多一个且不能为空", () => {
    const body = `<step id="b" tool="expr"><expr>1</expr></step>`;
    one(doc({ flow: `<choose><otherwise>${body}</otherwise></choose>${SQL}` }), "ELEMENT_MISSING", "flow/choose/when");
    one(doc({ flow: `<choose><when>${body}</when></choose>${SQL}` }), "ELEMENT_MISSING", "flow/choose/when[1]/test");
    one(doc({ flow: `<choose><when><test>1</test>${body}</when><otherwise>${body}</otherwise><otherwise>${body}</otherwise></choose>` }), "ELEMENT_TOO_MANY", "flow/choose/otherwise[2]");
    one(doc({ flow: `<choose><when><test>1</test>${body}</when><otherwise/></choose>${SQL}` }), "BODY_EMPTY", "flow/choose/otherwise");
  });

  it("repeat 要有 until；parallel 的 branch 在 1 到 8 个之间", () => {
    one(doc({ flow: `<repeat maxIterations="3"><step id="e" tool="expr"><expr>1</expr></step></repeat>${SQL}` }), "ELEMENT_MISSING", "flow/repeat/until");
    one(doc({ flow: `<parallel/>${SQL}` }), "ELEMENT_MISSING", "flow/parallel/branch");
    one(doc({ flow: `<parallel><branch name="b"/></parallel>${SQL}` }), "BODY_EMPTY", "flow/parallel/branch[@name='b']");
    const nine = Array.from({ length: 9 }, (_, i) => `<branch name="b${i}"><step id="s${i}" tool="expr"><expr>1</expr></step></branch>`).join("");
    one(doc({ flow: `<parallel>${nine}</parallel>` }), "ELEMENT_TOO_MANY", "flow/parallel/branch[@name='b8']");
    const eight = Array.from({ length: 8 }, (_, i) => `<branch name="b${i}"><step id="s${i}" tool="expr"><expr>1</expr></step></branch>`).join("");
    assert.equal(loadProtocol(doc({ flow: `<parallel>${eight}</parallel>` })).errors.length, 0);
  });

  it("算子与工作表至少要有一项", () => {
    one(doc({ flow: `${SQL}<step id="f" tool="formula"><select/></step>` }), "ELEMENT_MISSING", "flow/step[@id='f']/select[1]/col");
    one(doc({ flow: `${SQL}<step id="f" tool="formula"><aggregate by="a"/></step>` }), "ELEMENT_MISSING", "flow/step[@id='f']/aggregate[1]/column");
    one(doc({ flow: `${SQL}<step id="r" tool="render" to="xlsx"><sheets/></step>` }), "ELEMENT_MISSING", "flow/step[@id='r']/sheets/sheet");
    one(doc({ flow: `<step id="p" tool="protocol"><call id="x.y" alias="a"/><arg/></step>` }), "ATTR_MISSING", "flow/step[@id='p']/arg[1]");
  });

  it("键在同一个容器里必须唯一", () => {
    one(doc({ inputs: PARAM("x", 'type="string"') .replace("</inputs>", '<param name="x" type="integer"/></inputs>') }), "KEY_DUPLICATE", "inputs/param[2]");
    one(doc({ outputs: `<outputs><output name="out" from="a"/><output name="out" from="s"/></outputs>` }), "KEY_DUPLICATE", "outputs/output[2]");
    one(doc({ flow: `<step id="a" tool="expr"><out name="o"/><out name="o"/><expr>1</expr></step>` }), "KEY_DUPLICATE", "flow/step[@id='a']/out[2]");
    one(doc({ flow: `<step id="a" tool="expr" from="s"><in name="x" from="s"/><in name="x" from="s"/><expr>1</expr></step>${SQL}` }), "KEY_DUPLICATE", "flow/step[@id='a']/in[2]");
    one(doc({ flow: `${SQL}${RENDER.replace('value="1"', 'value="1"/><opt name="w" value="2"')}` }), "KEY_DUPLICATE", "flow/step[@id='r']/opt[2]");
    one(doc({ flow: `<parallel><branch name="b"><step id="e" tool="expr"><expr>1</expr></step></branch><branch name="b"><step id="g" tool="expr"><expr>1</expr></step></branch></parallel>` }), "KEY_DUPLICATE", "flow/parallel/branch[2]");
    one(doc({ tail: `<tests><case name="c"><expect from="a"/></case><case name="c"><expect from="s"/></case></tests>` }), "KEY_DUPLICATE", "tests/case[2]");
    // 步骤名重复不在形状层报告：全流程唯一、互斥分支里允许同名是语义规则（graph.ts 报 STEP_DUPLICATE）；后一个的路径带序号
    const twice = loadProtocol(doc({ flow: `<step id="a" tool="expr"><expr>1</expr></step><step id="a" tool="expr"><expr>1</expr></step>` }));
    assert.deepEqual(twice.errors, []);
    const second = twice.doc?.flow[1];
    assert.equal(second?.kind === "step" ? second.path : "", "flow/step[2]");
  });
});

describe("其他", () => {
  it("嵌套过深时不递归，直接报错且没有 doc", () => {
    const nest = (levels: number): string => `${"<choose><when><test>1</test>".repeat(levels)}<step id="z" tool="expr"><expr>1</expr></step>${"</when></choose>".repeat(levels)}`;
    const result = loadProtocol(doc({ flow: nest(70) }));
    assert.equal(result.doc, undefined);
    const issue = result.errors[0];
    assert.ok(issue !== undefined);
    assert.equal(ruleOf(issue), "NESTING");
    assert.equal(issue.path, "protocol");
    // 每层 choose/when 占两层；25 层在 64 层上限之内，应正常加载
    assert.equal(loadProtocol(doc({ flow: nest(25) })).errors.length, 0);
  });

  it("形状有问题时仍然给出尽力映射的 doc", () => {
    const result = loadProtocol(doc({ flow: `<step id="a" tool="expr" retry="x"><expr>1</expr></step>` }));
    assert.ok(result.doc !== undefined, "形状错误时仍应有 doc");
    assert.equal(result.doc.id, "a.b");
    assert.equal(result.doc.flow.length, 1);
    assert.equal(result.doc.outputs[0]?.name, "out");
  });

  it("没有正文元素的序列化器目标、空字符串入参都是合法的", () => {
    assert.deepEqual(loadProtocol(doc({ flow: `${SQL}<step id="r" tool="render" to="csv" from="s"/>` })).errors, []);
    assert.deepEqual(loadProtocol(doc({ inputs: `<inputs><param name="x" type="string" label=""/></inputs>` })).errors, []);
    assert.deepEqual(loadProtocol(doc({ tail: `<policies/><provenance source="human"/>` })).errors, []);
  });

  it("只带 scope 的 intent、省略 expose 的内部件都合法", () => {
    assert.deepEqual(loadProtocol(doc({ tail: `<intent scope="s"><question>q</question></intent>` })).errors, []);
    assert.deepEqual(loadProtocol(doc({ tail: `<semantics><binding kind="term" ref="t"/></semantics>` })).errors, []);
  });
});
