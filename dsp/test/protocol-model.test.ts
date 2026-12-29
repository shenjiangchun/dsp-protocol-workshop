// 模型测试：值词法（时长、限流、列表、排序键、字段声明）、路径约定、问题构造，
// 以及 XML 到模型的映射——每种节点、每种正文、每个控制结构的字段与位置。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  BUILTIN_TOOLS,
  DSP_NAMESPACE,
  SCHEMA_VERSION,
  allSteps,
  isBuiltinTool,
  loadProtocol,
  makeIssue,
  parseDuration,
  parseFields,
  parseMemoryMb,
  parseRate,
  parseSortKeys,
  pathOf,
  ruleOf,
  splitList,
} from "../src/protocol/index.ts";
import type { HttpMethod, ProtocolDoc, StepBody, StepNode } from "../src/protocol/index.ts";

/** 加载一份合法的协议；有问题时让测试失败并打印问题。 */
function mustLoad(xml: string): ProtocolDoc {
  const result = loadProtocol(xml);
  assert.deepEqual(result.errors, [], JSON.stringify(result.errors, null, 2));
  assert.ok(result.doc !== undefined, "应有 doc");
  return result.doc;
}

/** 只有一个 expr 步骤的最小协议；flow 与 outputs 之后的各段可以替换。 */
function proto(flow: string, sections = ""): string {
  return `<protocol xmlns="urn:dsp:protocol:2" id="x.y"><meta name="m"/><inputs/><flow>${flow}</flow><outputs><output name="o" from="a"/></outputs>${sections}</protocol>`;
}

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/protocols/${name}`, import.meta.url), "utf8");
}

/** 源文本里某个标记第一次出现的行号，从 1 开始。 */
function lineOfIn(source: string, marker: string): number {
  const at = source.indexOf(marker);
  assert.ok(at >= 0, `源文本里应有 ${marker}`);
  return source.slice(0, at).split("\n").length;
}

/** 收集模型里全部带 path 的节点。 */
function nodes(value: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    for (const item of value) nodes(item, out);
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (typeof record.path === "string") out.push(record);
    for (const child of Object.values(record)) nodes(child, out);
  }
  return out;
}

/** 一份用到全部节点与正文类型的协议。 */
const KITCHEN_SINK = `<protocol xmlns="urn:dsp:protocol:2" id="a.b.c" version="3">
  <meta name="n" tags="x,y" risk="low"/>
  <intent scope="s"><question>q</question><paraphrase>p1</paraphrase><paraphrase>p2</paraphrase></intent>
  <inputs>
    <param name="months" type="integer" label="月数" default="12" range="1,24"/>
    <param name="roster" type="file" required="true" accept="a/b,text/csv" fields="id:string,amt"/>
  </inputs>
  <semantics><binding kind="metric" ref="m.sales" alias="s" version="2"/></semantics>
  <flow>
    <step id="s1" tool="sql" datasource="dw" maxRows="100" timeout="30s" retry="2" retryOn="timeout,5xx" onTruncate="allow" from="inputs.roster">
      <in name="r" from="inputs.roster"/>
      <sql><![CDATA[
        SELECT 1 FROM t
      ]]></sql>
    </step>
    <step id="s2" tool="formula" from="s1,inputs.roster">
      <join left="s1" right="inputs.roster" on="id" type="left"/>
      <aggregate by="id">
        <column func="last" field="amt" as="amt" orderBy="m desc, d"/>
        <column func="count" as="n"/>
      </aggregate>
      <derive name="x" func="lag" partitionBy="id" orderBy="m" offset="1"><![CDATA[ amt * 2 ]]></derive>
      <derive name="y"><![CDATA[ amt + 1 ]]></derive>
      <filter>amt &gt; 0</filter>
      <sort by="amount desc"/>
      <limit count="5" offset="1"/>
      <union with="s1"/>
      <unnest field="out.data"/>
      <unnest/>
      <pivot rows="id" columns="m" value="amt" agg="avg"/>
      <unpivot columns="a,b" name="k" value="v"/>
      <select><col name="a"/><col name="b" as="c"/></select>
    </step>
    <step id="s3" tool="expr" from="s2"><expr><![CDATA[ { a: 1 } ]]></expr></step>
    <step id="s4" tool="http">
      <request method="POST" url="https://h.example.com/x/{{ inputs.months }}" effect="read">
        <param name="p">v</param>
        <header name="X-A">h</header>
      </request>
      <auth cred="secret:K" header="X-K"/>
      <body media="application/json">{{ json(s3) }}</body>
    </step>
    <step id="s5" tool="render" to="md" from="s3">
      <opt name="w" value="1"/>
      <template><![CDATA[ hi ]]></template>
    </step>
    <step id="s6" tool="render" to="xlsx" from="s1">
      <sheets><sheet name="S" from="s1" columns="a:b" formats="a:#"/></sheets>
    </step>
    <step id="s7" tool="llm" from="s3"><prompt model="m" maxTokens="600"><![CDATA[ p ]]></prompt></step>
    <step id="s8" tool="protocol">
      <call id="x.y.z" alias="stable"/>
      <arg name="months">{{ inputs.months }}</arg>
      <out name="items"/>
    </step>
    <step id="s9" tool="script" from="s1" timeout="5s">
      <in name="items" from="s1"/>
      <out name="out" type="json" fields="value:number" source="o"/>
      <code lang="javascript" capabilities="compute" libs="a,b" memory="512MB"><![CDATA[ return 1; ]]></code>
    </step>
    <choose>
      <when><test><![CDATA[ inputs.months > 12 ]]></test><step id="c1" tool="sql" datasource="dw"><sql>SELECT 1</sql></step></when>
      <otherwise><step id="c1" tool="sql" datasource="dw"><sql>SELECT 2</sql></step></otherwise>
    </choose>
    <forEach over="s2" maxIterations="50" concurrency="4"><step id="f1" tool="expr"><expr>1</expr></step></forEach>
    <repeat maxIterations="5"><until><![CDATA[ i > 2 ]]></until><step id="r1" tool="expr"><expr>1</expr></step></repeat>
    <parallel><branch name="b1"><step id="p1" tool="expr"><expr>1</expr></step></branch></parallel>
    <step id="s10" tool="render" to="csv" from="s1"/>
    <step id="s11" tool="net.fetch"><out name="o"/><x:option flag="1"/></step>
  </flow>
  <outputs>
    <output name="items" from="s2"/>
    <output name="file" from="s6.out" as="download" filename="a.xlsx" ttl="7d"/>
    <output name="md" from="s5.out" as="content"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/x/{months}" rate="120/min" returns="md" scopes="a,b"/>
    <api method="POST" path="/v1/y"/>
    <mcp tool="t" description="d"/>
    <schedule cron="0 7 * * 1" tz="Asia/Shanghai">
      <arg name="months">12</arg>
      <deliver url="https://im.example.com/h" cred="none" with="items" body="md"/>
    </schedule>
  </expose>
  <policies timeout="60s" maxRows="1000" maxDbCalls="3" maxHttpCalls="4" maxNodes="40" maxConcurrency="8" mode="sync" cacheTtl="1h"
            masking="mask" onSemanticChange="revalidate" tz="Asia/Shanghai" llmCallsPerDay="5" llmTokensPerDay="100"/>
  <tests>
    <case name="happy-path">
      <with><param name="months">6</param></with>
      <expect from="s2" rowsMin="1" rowsMax="10" field="amt" between="-1,10.5" equals="x" hash="h"/>
    </case>
  </tests>
  <provenance source="agent" model="gpt" promptHash="ph" skillRefs="s" toolFingerprint="tf" generatedAt="2026-01-01T00:00:00Z" approvedBy="u"/>
</protocol>`;

const doc = mustLoad(KITCHEN_SINK);
const lineOf = (marker: string): number => lineOfIn(KITCHEN_SINK, marker);

function stepOf(target: ProtocolDoc, id: string): StepNode {
  const found = allSteps(target).find((node) => node.id === id);
  assert.ok(found !== undefined, `应有步骤 ${id}`);
  return found;
}

/** 取出步骤的正文并确认类型，使后面的断言有精确的类型。 */
function bodyOf<K extends StepBody["kind"]>(id: string, kind: K): Extract<StepBody, { kind: K }> {
  const body = stepOf(doc, id).body;
  assert.equal(body.kind, kind, `步骤 ${id} 的正文类型`);
  return body as Extract<StepBody, { kind: K }>;
}

describe("值词法", () => {
  it("时长解析成毫秒", () => {
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration("30s"), 30_000);
    assert.equal(parseDuration("10m"), 600_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("7d"), 604_800_000);
    for (const bad of ["", "30", "30s ", "1w", "s", "1.5s", "-3s", "30S"]) assert.equal(parseDuration(bad), undefined, bad);
  });

  it("限流解析成次数与窗口毫秒", () => {
    assert.deepEqual(parseRate("120/min"), { count: 120, windowMs: 60_000 });
    assert.deepEqual(parseRate("5/s"), { count: 5, windowMs: 1_000 });
    assert.deepEqual(parseRate("3/h"), { count: 3, windowMs: 3_600_000 });
    for (const bad of ["", "120", "/min", "120/minute", "120/MIN", "a/min"]) assert.equal(parseRate(bad), undefined, bad);
  });

  it("内存上限解析成 MB", () => {
    assert.equal(parseMemoryMb("512MB"), 512);
    assert.equal(parseMemoryMb("128"), 128);
    assert.equal(parseMemoryMb("1GiB"), 1073.741824);
    assert.ok(Math.abs((parseMemoryMb("2048mib") ?? 0) - 2048 * 1.048576) < 1e-9);
    for (const bad of ["", "abc", "1TB", "MB"]) assert.equal(parseMemoryMb(bad), undefined, bad);
  });

  it("逗号列表：去空白、丢空项", () => {
    assert.deepEqual(splitList(undefined), []);
    assert.deepEqual(splitList(""), []);
    assert.deepEqual(splitList("a,b"), ["a", "b"]);
    assert.deepEqual(splitList(" a , b , ,"), ["a", "b"]);
  });

  it("排序键：列名后可跟 asc 或 desc", () => {
    assert.deepEqual(parseSortKeys(["amount desc", "yoy", "m asc"]), [
      { field: "amount", desc: true, direction: "desc" },
      { field: "yoy", desc: false },
      { field: "m", desc: false, direction: "asc" },
    ]);
  });

  it("字段声明：列名:类型，没写类型的按字符串", () => {
    assert.deepEqual(parseFields("id:string,amt"), { id: "string", amt: "string" });
    assert.deepEqual(parseFields("a:number, b:integer"), { a: "number", b: "integer" });
    assert.equal(parseFields(undefined), undefined);
    assert.equal(parseFields(""), undefined);
    assert.equal(parseFields(",,,"), undefined);
  });
});

describe("路径约定", () => {
  it("设计稿里的五个例子", () => {
    assert.equal(pathOf("flow", "step", 1, { attr: "id", value: "summary" }), "flow/step[@id='summary']");
    assert.equal(pathOf("flow/step[@id='summary']", "derive", 2), "flow/step[@id='summary']/derive[2]");
    assert.equal(pathOf("inputs", "param", 1, { attr: "name", value: "months" }), "inputs/param[@name='months']");
    assert.equal(pathOf("expose", "api", 1), "expose/api[1]");
    assert.equal(pathOf("flow/choose", "when", 1), "flow/choose/when[1]");
    assert.equal(pathOf("flow/choose/when[1]", "step", 1, { attr: "id", value: "series" }), "flow/choose/when[1]/step[@id='series']");
    assert.equal(pathOf("flow/forEach", "step", 1, { attr: "id", value: "note" }), "flow/forEach/step[@id='note']");
  });

  it("只能出现一次的元素：唯一时不带序号，重复时第二个起带序号；根元素是隐含的", () => {
    assert.equal(pathOf("flow/step[@id='monthly']", "sql", 1), "flow/step[@id='monthly']/sql");
    assert.equal(pathOf("flow/step[@id='monthly']", "sql", 2), "flow/step[@id='monthly']/sql[2]");
    assert.equal(pathOf("protocol", "flow", 1), "flow");
    assert.equal(pathOf("protocol", "flow", 2), "flow[2]");
    assert.equal(pathOf("flow", "step", 3), "flow/step[3]");
  });

  it("模型里的路径与上述约定一致", () => {
    assert.equal(doc.path, "protocol");
    assert.equal(doc.meta.path, "meta");
    assert.equal(doc.inputs[0]?.path, "inputs/param[@name='months']");
    assert.equal(stepOf(doc, "s1").path, "flow/step[@id='s1']");
    assert.equal(bodyOf("s1", "sql").path, "flow/step[@id='s1']/sql");
    assert.equal(bodyOf("s2", "formula").ops[1]?.path, "flow/step[@id='s2']/aggregate[1]");
    assert.equal(bodyOf("s2", "formula").ops[12]?.path, "flow/step[@id='s2']/select[1]");
    assert.equal(stepOf(doc, "c1").path, "flow/choose/when[1]/step[@id='c1']");
    assert.equal(stepOf(doc, "f1").path, "flow/forEach/step[@id='f1']");
    assert.equal(stepOf(doc, "r1").path, "flow/repeat/step[@id='r1']");
    assert.equal(stepOf(doc, "p1").path, "flow/parallel/branch[@name='b1']/step[@id='p1']");
    assert.equal(doc.outputs[0]?.path, "outputs/output[@name='items']");
    assert.deepEqual(doc.expose.map((trigger) => trigger.path), ["expose/api[1]", "expose/api[2]", "expose/mcp[1]", "expose/schedule[1]"]);
    assert.equal(doc.tests[0]?.path, "tests/case[@name='happy-path']");
    assert.equal(doc.tests[0]?.expects[0]?.path, "tests/case[@name='happy-path']/expect[1]");
    assert.equal(doc.tests[0]?.with[0]?.path, "tests/case[@name='happy-path']/with/param[1]");
    assert.equal(doc.policies.path, "policies");
  });

  it("每个带 path 的节点都带行号，行号是起始标签所在的行", () => {
    const all = nodes(doc);
    assert.ok(all.length > 100, `节点数 ${all.length}`);
    for (const node of all) {
      assert.ok(typeof node.path === "string" && node.path !== "", JSON.stringify(node));
      assert.ok(typeof node.line === "number" && (node.line as number) >= 1, `${String(node.path)} 的行号`);
    }
    assert.equal(doc.meta.line, lineOf('<meta name="n"'));
    assert.equal(doc.inputs[1]?.line, lineOf('<param name="roster"'));
    assert.equal(stepOf(doc, "s1").line, lineOf('<step id="s1"'));
    assert.equal(bodyOf("s1", "sql").line, lineOf("<sql>"));
    assert.equal(bodyOf("s4", "http").request.line, lineOf("<request method="));
    assert.equal(bodyOf("s4", "http").request.headers[0]?.line, lineOf('<header name="X-A">'));
    assert.equal(bodyOf("s4", "http").auth?.line, lineOf("<auth cred="));
    assert.equal(bodyOf("s7", "llm").line, lineOf("<prompt model="));
    assert.equal(stepOf(doc, "p1").line, lineOf('<step id="p1"'));
    assert.equal(doc.expose[3]?.line, lineOf("<schedule cron="));
    assert.equal(doc.tests[0]?.expects[0]?.line, lineOf('<expect from="s2"'));
  });
});

describe("问题", () => {
  it("每条问题都有 hint 与 detail.rule，没给的位置不占键", () => {
    const issue = makeIssue("SEMANTIC", "R1", "说明", "提示");
    assert.deepEqual(issue, { code: "SEMANTIC", message: "说明", hint: "提示", detail: { rule: "R1" } });
    assert.equal(ruleOf(issue), "R1");
    assert.deepEqual(Object.keys(issue).sort(), ["code", "detail", "hint", "message"]);
  });

  it("位置与附带数据", () => {
    const issue = makeIssue("SCHEMA", "R2", "说明", "提示", { path: "flow", line: 3, column: 5, stepId: "s", detail: { table: "t" } });
    assert.equal(issue.path, "flow");
    assert.equal(issue.line, 3);
    assert.equal(issue.column, 5);
    assert.equal(issue.stepId, "s");
    assert.deepEqual(issue.detail, { rule: "R2", table: "t" });
    assert.equal(ruleOf({ code: "SQL", message: "x" }), undefined);
    assert.equal(ruleOf({ code: "SQL", message: "x", detail: [1, 2] }), undefined);
  });

  it("常量", () => {
    assert.equal(DSP_NAMESPACE, "urn:dsp:protocol:2");
    assert.equal(SCHEMA_VERSION, "2.0");
    assert.equal(BUILTIN_TOOLS.length, 8);
    assert.ok(isBuiltinTool("sql") && isBuiltinTool("protocol"));
    assert.ok(!isBuiltinTool("net.fetch") && !isBuiltinTool(""));
  });
});

describe("XML 到模型的映射", () => {
  it("根、meta、intent、semantics", () => {
    assert.equal(doc.id, "a.b.c");
    assert.equal(doc.version, 3);
    assert.equal(doc.schemaVersion, "2.0");
    assert.deepEqual(doc.meta, { name: "n", tags: ["x", "y"], path: "meta", line: lineOf('<meta name="n"'), risk: "low" });
    assert.deepEqual(doc.intent, { question: "q", paraphrases: ["p1", "p2"], path: "intent", line: lineOf("<intent"), scope: "s" });
    assert.deepEqual(doc.semantics, [{ kind: "metric", ref: "m.sales", path: "semantics/binding[1]", line: lineOf("<semantics>"), alias: "s", version: "2" }]);
  });

  it("入参：类型、必填、默认值、范围、可接受的媒体类型、字段声明", () => {
    assert.deepEqual(doc.inputs[0], {
      name: "months", type: "integer", required: false, multiple: false, path: "inputs/param[@name='months']", line: lineOf('<param name="months"'),
      label: "月数", default: "12", range: "1,24",
    });
    assert.deepEqual(doc.inputs[1], {
      name: "roster", type: "file", required: true, multiple: false, path: "inputs/param[@name='roster']", line: lineOf('<param name="roster"'),
      accept: ["a/b", "text/csv"], fields: { id: "string", amt: "string" },
    });
  });

  it("步骤的编排属性、守卫属性、in 与 out", () => {
    const s1 = stepOf(doc, "s1");
    assert.equal(s1.kind, "step");
    assert.equal(s1.tool, "sql");
    assert.deepEqual(s1.from, ["inputs.roster"]);
    assert.equal(s1.timeoutMs, 30_000);
    assert.equal(s1.retry, 2);
    assert.deepEqual(s1.retryOn, ["timeout", "5xx"]);
    assert.equal(s1.onError, "abort");
    assert.equal(s1.datasource, "dw");
    assert.equal(s1.maxRows, 100);
    assert.equal(s1.onTruncate, "allow");
    assert.deepEqual(s1.ins, [{ name: "r", from: "inputs.roster", path: "flow/step[@id='s1']/in[1]", line: lineOf('<in name="r"') }]);
    assert.equal(s1.fallback, undefined);
    assert.equal(s1.to, undefined);
    assert.deepEqual(s1.outs, []);

    const s9 = stepOf(doc, "s9");
    assert.deepEqual(s9.outs, [{ name: "out", path: "flow/step[@id='s9']/out[1]", line: lineOf('<out name="out"'), type: "json", fields: "value:number", source: "o" }]);
    assert.deepEqual(s9.ins.map((input) => [input.name, input.from, input.path]), [["items", "s1", "flow/step[@id='s9']/in[1]"]]);

    const withFallback = mustLoad(proto(`<step id="a" tool="expr" onError="fallback" fallback="b" from="b"><expr>1</expr></step><step id="b" tool="expr"><expr>2</expr></step>`));
    const a = stepOf(withFallback, "a");
    assert.equal(a.onError, "fallback");
    assert.equal(a.fallback, "b");
    assert.deepEqual(a.from, ["b"]);
  });

  it("默认值：省略的属性取协议约定的默认值", () => {
    const s3 = stepOf(doc, "s3");
    assert.deepEqual(s3.from, ["s2"]);
    assert.equal(s3.retry, 0);
    assert.deepEqual(s3.retryOn, []);
    assert.equal(s3.onError, "abort");
    assert.equal(s3.onTruncate, "error");
    assert.equal(s3.timeoutMs, undefined);
    assert.equal(s3.datasource, undefined);
    const bare = mustLoad(proto('<step id="a" tool="expr"><expr>1</expr></step>'));
    assert.equal(bare.schemaVersion, "2.0");
    assert.equal(bare.version, undefined);
    assert.equal(bare.intent, undefined);
    assert.equal(bare.provenance, undefined);
    assert.deepEqual(bare.policies, { mode: "sync", masking: "inherit", onSemanticChange: "flag", path: "policies", line: 1 });
    assert.deepEqual(bare.expose, []);
    assert.deepEqual(bare.tests, []);
    assert.deepEqual(bare.semantics, []);
  });

  it("正文：CDATA 与文本都去掉首尾空白，实体已解码", () => {
    assert.equal(bodyOf("s1", "sql").sql, "SELECT 1 FROM t");
    assert.equal(bodyOf("s3", "expr").expr, "{ a: 1 }");
    assert.equal(bodyOf("s5", "render").template, "hi");
    assert.equal(bodyOf("s9", "script").code, "return 1;");
    const choose = doc.flow.find((node) => node.kind === "choose");
    if (choose?.kind !== "choose") assert.fail("应有 choose");
    assert.equal(choose.branches[0]?.test, "inputs.months > 12");
    const repeat = doc.flow.find((node) => node.kind === "repeat");
    if (repeat?.kind !== "repeat") assert.fail("应有 repeat");
    assert.equal(repeat.until, "i > 2");
    const filter = bodyOf("s2", "formula").ops.find((op) => op.op === "filter");
    if (filter?.op !== "filter") assert.fail("应有 filter 算子");
    assert.equal(filter.where, "amt > 0");
  });

  it("没有正文的步骤：body 为 none，bodyElements 为空", () => {
    const none = mustLoad(proto('<step id="a" tool="sql" datasource="d"/>'));
    const step = stepOf(none, "a");
    assert.deepEqual(step.body, { kind: "none", path: "flow/step[@id='a']", line: 1 });
    assert.deepEqual(step.bodyElements, []);
    assert.deepEqual(stepOf(doc, "s1").bodyElements, [{ kind: "sql", path: "flow/step[@id='s1']/sql", line: lineOf("<sql>") }]);
    assert.deepEqual(stepOf(doc, "s4").bodyElements.map((element) => [element.kind, element.path, element.line]), [
      ["request", "flow/step[@id='s4']/request", lineOf("<request method=")],
      ["auth", "flow/step[@id='s4']/auth", lineOf("<auth cred=")],
      ["body", "flow/step[@id='s4']/body", lineOf("<body media=")],
    ]);
  });

  it("formula：全部十一个算子，按书写顺序", () => {
    const body = bodyOf("s2", "formula");
    assert.equal(body.path, "flow/step[@id='s2']");
    assert.equal(body.line, lineOf('<step id="s2"'));
    const ops = body.ops;
    assert.deepEqual(ops.map((op) => op.op), ["join", "aggregate", "derive", "derive", "filter", "sort", "limit", "union", "unnest", "unnest", "pivot", "unpivot", "select"]);
    assert.deepEqual(ops[0], { op: "join", left: "s1", right: "inputs.roster", on: ["id"], type: "left", cardinality: undefined, path: "flow/step[@id='s2']/join[1]", line: lineOf("<join left=") });
    assert.deepEqual(ops[1], {
      op: "aggregate", by: ["id"], path: "flow/step[@id='s2']/aggregate[1]", line: lineOf("<aggregate by="),
      columns: [
        { func: "last", field: "amt", as: "amt", orderBy: [{ field: "m", desc: true, direction: "desc" }, { field: "d", desc: false }] },
        { func: "count", as: "n" },
      ],
    });
    assert.deepEqual(ops[2], {
      op: "derive", name: "x", expr: "amt * 2", func: "lag", partitionBy: ["id"], orderBy: [{ field: "m", desc: false }], offset: 1,
      path: "flow/step[@id='s2']/derive[1]", line: lineOf('<derive name="x"'),
    });
    assert.deepEqual(ops[3], { op: "derive", name: "y", expr: "amt + 1", path: "flow/step[@id='s2']/derive[2]", line: lineOf('<derive name="y"') });
    assert.deepEqual(ops[4], { op: "filter", where: "amt > 0", path: "flow/step[@id='s2']/filter[1]", line: lineOf("<filter>") });
    assert.deepEqual(ops[5], { op: "sort", by: [{ field: "amount", desc: true, direction: "desc" }], path: "flow/step[@id='s2']/sort[1]", line: lineOf('<sort by="amount') });
    assert.deepEqual(ops[6], { op: "limit", count: 5, offset: 1, path: "flow/step[@id='s2']/limit[1]", line: lineOf('<limit count="5"') });
    assert.deepEqual(ops[7], { op: "union", with: ["s1"], path: "flow/step[@id='s2']/union[1]", line: lineOf('<union with="s1"') });
    assert.deepEqual(ops[8], { op: "unnest", field: "out.data", path: "flow/step[@id='s2']/unnest[1]", line: lineOf('<unnest field="out.data"') });
    assert.deepEqual(ops[9], { op: "unnest", path: "flow/step[@id='s2']/unnest[2]", line: lineOf("<unnest/>") });
    assert.deepEqual(ops[10], { op: "pivot", rows: ["id"], columns: "m", value: "amt", agg: "avg", path: "flow/step[@id='s2']/pivot[1]", line: lineOf("<pivot rows=") });
    assert.deepEqual(ops[11], { op: "unpivot", columns: ["a", "b"], name: "k", value: "v", path: "flow/step[@id='s2']/unpivot[1]", line: lineOf("<unpivot columns=") });
    assert.deepEqual(ops[12], { op: "select", cols: [{ name: "a" }, { name: "b", as: "c" }], path: "flow/step[@id='s2']/select[1]", line: lineOf("<select><col") });
  });

  it("http：请求、参数、请求头、凭据、请求体", () => {
    const body = bodyOf("s4", "http");
    assert.equal(body.path, "flow/step[@id='s4']/request");
    assert.equal(body.line, lineOf("<request method="));
    assert.deepEqual(body.request, {
      method: "POST", url: "https://h.example.com/x/{{ inputs.months }}", effect: "read", path: "flow/step[@id='s4']/request", line: lineOf("<request method="),
      params: [{ name: "p", value: "v", path: "flow/step[@id='s4']/request/param[1]", line: lineOf('<param name="p">') }],
      headers: [{ name: "X-A", value: "h", path: "flow/step[@id='s4']/request/header[1]", line: lineOf('<header name="X-A">') }],
    });
    assert.deepEqual(body.auth, { cred: "secret:K", path: "flow/step[@id='s4']/auth", line: lineOf("<auth cred="), header: "X-K" });
    assert.deepEqual(body.body, { media: "application/json", text: "{{ json(s3) }}", path: "flow/step[@id='s4']/body", line: lineOf("<body media=") });
  });

  it("http：省略的 method 与 media 取默认值，没有凭据与请求体时不占键", () => {
    const minimal = mustLoad(proto('<step id="a" tool="http"><request url="https://h/x"/></step>'));
    const body = stepOf(minimal, "a").body;
    if (body.kind !== "http") assert.fail("应为 http");
    assert.deepEqual(body, { kind: "http", request: { method: "GET", url: "https://h/x", params: [], headers: [], path: "flow/step[@id='a']/request", line: 1 }, path: "flow/step[@id='a']/request", line: 1 });
    assert.equal(body.auth, undefined);
    assert.equal(body.body, undefined);
    const withBody = mustLoad(proto('<step id="a" tool="http"><request url="https://h/x"/><body>{{ x }}</body></step>'));
    const second = stepOf(withBody, "a").body;
    if (second.kind !== "http" || second.body === undefined) assert.fail("应有请求体");
    assert.deepEqual(second.body, { media: "application/json", text: "{{ x }}", path: "flow/step[@id='a']/body", line: 1 });
  });

  it("render：模板、渲染器参数、工作表、没有正文的序列化器", () => {
    assert.deepEqual(bodyOf("s5", "render"), { kind: "render", options: { w: "1" }, path: "flow/step[@id='s5']", line: lineOf('<step id="s5"'), template: "hi" });
    assert.deepEqual(bodyOf("s6", "render"), {
      kind: "render", options: {}, path: "flow/step[@id='s6']", line: lineOf('<step id="s6"'),
      sheets: [{ name: "S", from: "s1", columns: "a:b", formats: "a:#", path: "flow/step[@id='s6']/sheets/sheet[1]", line: lineOf('<sheet name="S"') }],
    });
    assert.deepEqual(bodyOf("s10", "render"), { kind: "render", options: {}, path: "flow/step[@id='s10']", line: lineOf('<step id="s10"') });
  });

  it("llm 与 protocol", () => {
    assert.deepEqual(bodyOf("s7", "llm"), { kind: "llm", prompt: "p", path: "flow/step[@id='s7']/prompt", line: lineOf("<prompt model="), model: "m", maxTokens: 600 });
    assert.deepEqual(bodyOf("s8", "protocol"), {
      kind: "protocol", path: "flow/step[@id='s8']/call", line: lineOf("<call id="),
      call: { id: "x.y.z", path: "flow/step[@id='s8']/call", line: lineOf("<call id="), alias: "stable" },
      args: [{ name: "months", value: "{{ inputs.months }}", path: "flow/step[@id='s8']/arg[1]", line: lineOf('<arg name="months">') }],
    });
    const fixed = mustLoad(proto('<step id="a" tool="protocol"><call id="p.q" version="4"/></step>'));
    const body = stepOf(fixed, "a").body;
    if (body.kind !== "protocol") assert.fail("应为 protocol");
    assert.deepEqual(body.call, { id: "p.q", path: "flow/step[@id='a']/call", line: 1, version: 4 });
    assert.deepEqual(body.args, []);
  });

  it("script", () => {
    assert.deepEqual(bodyOf("s9", "script"), {
      kind: "script", lang: "javascript", code: "return 1;", capabilities: ["compute"], libs: ["a", "b"], memoryMb: 512,
      path: "flow/step[@id='s9']/code", line: lineOf("<code lang="),
    });
  });

  it("控制结构：条件、遍历、重复、并发", () => {
    const choose = doc.flow.find((node) => node.kind === "choose");
    if (choose?.kind !== "choose") assert.fail("应有 choose");
    assert.equal(choose.path, "flow/choose");
    assert.equal(choose.line, lineOf("<choose>"));
    assert.equal(choose.branches.length, 1);
    assert.equal(choose.branches[0]?.path, "flow/choose/when[1]");
    assert.deepEqual(choose.branches[0]?.body.map((node) => node.kind), ["step"]);
    assert.deepEqual(choose.otherwise?.map((node) => node.kind), ["step"]);

    const forEach = doc.flow.find((node) => node.kind === "forEach");
    if (forEach?.kind !== "forEach") assert.fail("应有 forEach");
    assert.deepEqual([forEach.over, forEach.maxIterations, forEach.concurrency, forEach.path, forEach.body.length], ["s2", 50, 4, "flow/forEach", 1]);

    const repeat = doc.flow.find((node) => node.kind === "repeat");
    if (repeat?.kind !== "repeat") assert.fail("应有 repeat");
    assert.deepEqual([repeat.until, repeat.maxIterations, repeat.path, repeat.body.length], ["i > 2", 5, "flow/repeat", 1]);

    const parallel = doc.flow.find((node) => node.kind === "parallel");
    if (parallel?.kind !== "parallel") assert.fail("应有 parallel");
    assert.equal(parallel.path, "flow/parallel");
    assert.deepEqual(parallel.branches.map((branch) => [branch.name, branch.path, branch.body.length]), [["b1", "flow/parallel/branch[@name='b1']", 1]]);
  });

  it("插件工具与插件元素：元素跳过，in、out 照常", () => {
    const plugin = stepOf(doc, "s11");
    assert.equal(plugin.tool, "net.fetch");
    assert.deepEqual(plugin.outs.map((out) => out.name), ["o"]);
    assert.equal(plugin.body.kind, "none");
    assert.deepEqual(plugin.bodyElements, []);
  });

  it("输出、触发方式、策略、测试、来源", () => {
    assert.deepEqual(doc.outputs, [
      { name: "items", from: "s2", as: "inline", path: "outputs/output[@name='items']", line: lineOf('<output name="items"') },
      { name: "file", from: "s6.out", as: "download", filename: "a.xlsx", ttlMs: 604_800_000, path: "outputs/output[@name='file']", line: lineOf('<output name="file"') },
      { name: "md", from: "s5.out", as: "content", path: "outputs/output[@name='md']", line: lineOf('<output name="md"') },
    ]);
    assert.deepEqual(doc.expose, [
      { kind: "api", method: "GET", urlPath: "/v1/x/{months}", auth: "sso", rate: { count: 120, windowMs: 60_000 }, returns: "md", scopes: ["a", "b"], path: "expose/api[1]", line: lineOf('<api method="GET"') },
      { kind: "api", method: "POST", urlPath: "/v1/y", auth: "sso", path: "expose/api[2]", line: lineOf('<api method="POST"') },
      { kind: "mcp", tool: "t", path: "expose/mcp[1]", line: lineOf("<mcp tool="), description: "d" },
      {
        kind: "schedule", cron: "0 7 * * 1", args: [{ name: "months", value: "12", path: "expose/schedule[1]/arg[1]", line: lineOf('<arg name="months">12') }],
        path: "expose/schedule[1]", line: lineOf("<schedule cron="), tz: "Asia/Shanghai",
        deliver: { url: "https://im.example.com/h", method: "POST", cred: "none", with: ["items"], body: "md", path: "expose/schedule[1]/deliver", line: lineOf("<deliver url=") },
      },
    ]);
    assert.deepEqual(doc.policies, {
      mode: "sync", masking: "mask", onSemanticChange: "revalidate", path: "policies", line: lineOf("<policies timeout="),
      timeoutMs: 60_000, maxRows: 1000, maxDbCalls: 3, maxHttpCalls: 4, maxNodes: 40, maxConcurrency: 8, cacheTtlMs: 3_600_000,
      tz: "Asia/Shanghai", llmCallsPerDay: 5, llmTokensPerDay: 100,
    });
    assert.deepEqual(doc.tests, [{
      name: "happy-path", path: "tests/case[@name='happy-path']", line: lineOf('<case name="happy-path"'),
      with: [{ name: "months", value: "6", path: "tests/case[@name='happy-path']/with/param[1]", line: lineOf('<param name="months">6') }],
      expects: [{ from: "s2", rowsMin: 1, rowsMax: 10, field: "amt", between: [-1, 10.5], equals: "x", hash: "h", path: "tests/case[@name='happy-path']/expect[1]", line: lineOf('<expect from="s2"') }],
    }]);
    assert.deepEqual(doc.provenance, {
      source: "agent", model: "gpt", promptHash: "ph", skillRefs: "s", toolFingerprint: "tf", generatedAt: "2026-01-01T00:00:00Z",
      approvedBy: "u", path: "provenance", line: lineOf("<provenance source="),
    });
  });

  it("判别字段能收窄联合类型", () => {
    const body = bodyOf("s4", "http");
    const method: HttpMethod = body.request.method;
    assert.equal(method, "POST");
    const ops = bodyOf("s2", "formula").ops;
    const union = ops.find((op) => op.op === "union");
    if (union?.op !== "union") assert.fail("应有 union 算子");
    const withRefs: string[] = union.with;
    assert.deepEqual(withRefs, ["s1"]);
    const kinds: string[] = ops.map((op) => op.op);
    assert.equal(kinds.length, 13);
  });

  it("样例 01 的模型与原文件对应", () => {
    const text = fixture("01-json-api.dsp.xml");
    const sample = mustLoad(text);
    const at = (marker: string): number => lineOfIn(text, marker);
    assert.equal(sample.id, "sales.region.summary");
    assert.equal(sample.meta.name, "各大区销售汇总");
    assert.deepEqual(sample.meta.tags, ["销售", "大区"]);
    assert.equal(sample.meta.line, at('<meta name='));
    assert.equal(sample.intent?.question, "各大区近 12 个月的销售汇总和目标达成率是多少？");
    assert.deepEqual(sample.intent?.paraphrases, ["大区销售达成情况"]);
    assert.deepEqual(sample.inputs.map((param) => [param.name, param.type, param.default ?? null, param.path]), [
      ["months", "integer", "12", "inputs/param[@name='months']"],
      ["region", "enum", null, "inputs/param[@name='region']"],
    ]);
    assert.equal(sample.inputs[1]?.source, "d.region.code");

    const steps = allSteps(sample);
    assert.deepEqual(steps.map((node) => [node.id, node.tool, node.line]), [["monthly", "sql", at('<step id="monthly"')], ["summary", "formula", at('<step id="summary"')]]);
    const monthly = steps[0];
    if (monthly?.body.kind !== "sql") assert.fail("monthly 应为 sql");
    assert.equal(monthly.datasource, "dw_sales");
    assert.equal(monthly.maxRows, 10_000);
    assert.equal(monthly.timeoutMs, 30_000);
    assert.ok(monthly.body.sql.startsWith("SELECT m.region_code, m.month"));
    assert.ok(monthly.body.sql.includes("{{#if inputs.region}}"));
    assert.equal(monthly.body.path, "flow/step[@id='monthly']/sql");
    const summary = steps[1];
    if (summary?.body.kind !== "formula") assert.fail("summary 应为 formula");
    // 同源关联并成一条 SQL（决策 D02）：formula 里不再有 join
    assert.deepEqual(summary.from, ["monthly"]);
    assert.deepEqual(summary.body.ops.map((op) => op.op), ["aggregate", "derive", "sort"]);
    const derive = summary.body.ops[1];
    if (derive?.op !== "derive") assert.fail("应有 derive");
    assert.equal(derive.path, "flow/step[@id='summary']/derive[1]");
    assert.equal(derive.expr, "round(amount / target * 12 / inputs.months, 4)");

    assert.deepEqual(sample.outputs.map((output) => [output.name, output.from, output.as]), [["items", "summary", "inline"]]);
    assert.deepEqual(sample.expose, [
      { kind: "api", method: "GET", urlPath: "/v1/sales/region-summary", auth: "sso", rate: { count: 120, windowMs: 60_000 }, path: "expose/api[1]", line: at("<api method=") },
      { kind: "mcp", tool: "sales_region_summary", path: "expose/mcp[1]", line: at("<mcp tool="), description: "各大区销售汇总、同比与目标达成率" },
    ]);
    assert.deepEqual(sample.tests.map((testCase) => [testCase.name, testCase.label, testCase.with.length, testCase.expects.length]), [
      ["default-inputs", "默认入参：每个大区一行，达成率在 0 到 10 之间", 0, 2],
      ["east-6-months", "只看一个大区、近 6 个月：只有一行", 2, 2],
    ]);
    assert.deepEqual(sample.tests[0]?.expects.map((expect) => [expect.from, expect.rowsMin, expect.rowsMax, expect.field, expect.between]), [
      ["summary", 1, 20, undefined, undefined],
      ["summary", undefined, undefined, "attainment", [0, 10]],
    ]);
    assert.deepEqual(sample.tests[1]?.with.map((param) => [param.name, param.value]), [["region", "east"], ["months", "6"]]);
    assert.equal(sample.provenance, undefined);
  });

  it("用命名空间前缀写的协议与默认命名空间的结果相同", () => {
    const prefixed = `<dsp:protocol xmlns:dsp="urn:dsp:protocol:2" id="x.y"><dsp:meta name="m"/><dsp:inputs><dsp:param name="a" type="integer"/></dsp:inputs><dsp:flow><dsp:step id="s" tool="expr"><dsp:expr>1</dsp:expr></dsp:step></dsp:flow><dsp:outputs><dsp:output name="o" from="s"/></dsp:outputs></dsp:protocol>`;
    const plain = mustLoad(prefixed.replace(/dsp:/g, "").replace("<protocol ", '<protocol xmlns="urn:dsp:protocol:2" '));
    assert.deepEqual(mustLoad(prefixed), plain);
    assert.equal(mustLoad(prefixed).inputs[0]?.path, "inputs/param[@name='a']");
  });
});
