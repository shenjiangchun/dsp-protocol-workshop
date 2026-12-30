// 结构检查测试：8 个内置工具与每一种正文元素的搭配（不归属的正文元素两个方向都覆盖）、
// 重复与并存的正文、必写的正文与属性、script 的能力声明、call 的版本与别名、工具专属属性。

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkStructure, loadProtocol, ruleOf } from "../src/protocol/index.ts";
import type { ProtocolDoc } from "../src/protocol/index.ts";
import type { Issue } from "../src/core/errors.ts";

/** 加载一份协议，flow 放进 <flow>；断言 XML 形状合法，返回模型。flow 在第 4 行。 */
function load(xml: string): ProtocolDoc {
  const source = [
    `<protocol xmlns="urn:dsp:protocol:2" id="a.b">`,
    `  <meta name="t"/>`,
    `  <inputs/>`,
    `  <flow>${xml}</flow>`,
    `  <outputs><output name="out" from="a"/></outputs>`,
    `</protocol>`,
  ].join("\n");
  const result = loadProtocol(source);
  assert.deepEqual(result.errors, [], `XML 形状应合法：${JSON.stringify(result.errors.map((issue) => issue.message))}`);
  return result.doc ?? assert.fail("应有 doc");
}

const ruleList = (issues: Issue[]): string[] => issues.map((issue) => ruleOf(issue) ?? "");

/** 结构检查恰好报一条问题：错误码、规则、路径、步骤 id 都符合预期；返回这条问题。 */
function one(flow: string, rule: string, path: string, stepId: string): Issue {
  const issues = checkStructure(load(flow));
  assert.equal(issues.length, 1, JSON.stringify(issues, null, 2));
  const issue = issues[0];
  assert.ok(issue !== undefined);
  assert.equal(issue.code, "SCHEMA");
  assert.equal(ruleOf(issue), rule);
  assert.equal(issue.path, path);
  assert.equal(issue.stepId, stepId);
  assert.equal(typeof issue.line, "number", "应有行号");
  assert.ok((issue.hint ?? "").length > 0, "应有修复提示");
  return issue;
}

function clean(flow: string): void {
  assert.deepEqual(checkStructure(load(flow)), []);
}

/** 每个内置工具的一份合法步骤。 */
const GOOD: Readonly<Record<string, string>> = {
  sql: `<step id="x" tool="sql" datasource="dw" maxRows="10" onTruncate="allow"><sql>SELECT 1</sql></step>`,
  // 11 个算子可以出现在同一个步骤里
  formula: `<step id="x" tool="formula"><select><col name="a" as="b"/></select><filter>a &gt; 1</filter><derive name="d" func="lag" offset="1"/><join left="l" right="r" on="id" type="left"/><aggregate by="a"><column func="sum" field="m" as="total"/></aggregate><sort by="a desc"/><pivot rows="a" columns="b" value="v" agg="avg"/><unpivot columns="a,b" name="n" value="v"/><limit count="5" offset="1"/><union with="l,r"/><unnest field="out.data"/></step>`,
  expr: `<step id="x" tool="expr"><expr>1</expr></step>`,
  script: `<step id="x" tool="script"><out name="o" type="json"/><code lang="javascript" capabilities="compute" libs="lodash" memory="256MB">return 1</code></step>`,
  http: `<step id="x" tool="http"><request method="POST" url="https://h.example.com/x"><param name="p">1</param><header name="h">v</header></request><auth cred="none"/><body media="application/json">{}</body></step>`,
  "render 模板": `<step id="x" tool="render" to="md"><opt name="w" value="1"/><template>x</template></step>`,
  "render 工作簿": `<step id="x" tool="render" to="xlsx"><sheets><sheet name="S" from="s"/></sheets></step>`,
  llm: `<step id="x" tool="llm"><prompt model="m" maxTokens="100">hi</prompt></step>`,
  protocol: `<step id="x" tool="protocol"><call id="x.y" alias="v"/><arg name="k">1</arg></step>`,
};

/** 每一种正文元素的一份样例。 */
const BODY: Readonly<Record<string, string>> = {
  sql: `<sql>SELECT 1</sql>`,
  filter: `<filter>a &gt; 1</filter>`,
  expr: `<expr>1</expr>`,
  code: `<code lang="javascript">1</code>`,
  request: `<request url="https://h.example.com/x"/>`,
  auth: `<auth cred="none"/>`,
  body: `<body media="application/json">{}</body>`,
  template: `<template>x</template>`,
  sheets: `<sheets><sheet name="S" from="s"/></sheets>`,
  opt: `<opt name="w" value="1"/>`,
  prompt: `<prompt>hi</prompt>`,
  call: `<call id="x.y" alias="v"/>`,
  arg: `<arg name="k">1</arg>`,
};

/** 每个内置工具允许出现的正文元素（in、out 通用，不在此列）。 */
const OWN: Readonly<Record<string, readonly string[]>> = {
  sql: ["sql"], formula: ["filter"], expr: ["expr"], script: ["code"], http: ["request", "auth", "body"],
  render: ["template", "sheets", "opt"], llm: ["prompt"], protocol: ["call", "arg"],
};

/** 每个工具的专属属性与必写正文：除被测元素外不产生别的问题。 */
const BASE: Readonly<Record<string, [string, string]>> = {
  sql: [`datasource="dw"`, `<sql>SELECT 1</sql>`],
  formula: ["", `<filter>a &gt; 1</filter>`],
  expr: ["", `<expr>1</expr>`],
  script: ["", `<out name="o"/><code lang="javascript">1</code>`],
  http: ["", `<request url="https://h.example.com/x"/>`],
  render: [`to="md"`, `<template>x</template>`],
  llm: ["", `<prompt>hi</prompt>`],
  protocol: ["", `<call id="x.y" alias="v"/>`],
};

/** 没有必写正文的步骤：每个工具一条。 */
const MISSING: Readonly<Record<string, string>> = {
  sql: `<step id="x" tool="sql" datasource="dw"/>`,
  formula: `<step id="x" tool="formula"><out name="o"/></step>`,
  expr: `<step id="x" tool="expr"/>`,
  script: `<step id="x" tool="script"><out name="o"/></step>`,
  http: `<step id="x" tool="http"><auth cred="none"/></step>`,
  llm: `<step id="x" tool="llm"/>`,
  protocol: `<step id="x" tool="protocol"><arg name="k">1</arg></step>`,
};

describe("内置工具的合法正文", () => {
  it("8 个内置工具（render 两种正文）都没有问题", () => {
    assert.deepEqual(Object.keys(GOOD).sort(), ["expr", "formula", "http", "llm", "protocol", "render 工作簿", "render 模板", "script", "sql"]);
    for (const [name, xml] of Object.entries(GOOD)) clean(xml);
  });

  it("in、out 对所有工具通用", () => {
    for (const [tool, [attrs, body]] of Object.entries(BASE)) {
      clean(`<step id="x" tool="${tool}" ${attrs} from="s"><in name="i" from="s"/><out name="extra" type="json"/>${body}</step>`);
    }
  });

  it("工具名缺失或不是内置工具时不检查正文", () => {
    const result = loadProtocol(
      `<protocol xmlns="urn:dsp:protocol:2" id="a.b"><meta name="t"/><inputs/><flow><step id="x"><sql>SELECT 1</sql></step></flow>` +
        `<outputs><output name="out" from="a"/></outputs></protocol>`,
    );
    assert.ok(result.errors.length > 0, "形状检查应报缺少 tool");
    assert.ok(result.doc !== undefined, "形状有问题时仍应有模型");
    assert.deepEqual(checkStructure(result.doc), []);
    clean(`<step id="x" tool="net.fetch"><sql>SELECT 1</sql><prompt>hi</prompt><x:option a="1"/></step>`);
  });
});

describe("工具与正文元素的搭配", () => {
  it("每一种搭配：不归属的正文元素报 BODY_FOREIGN，指向这个元素", () => {
    // 至多一次的正文元素路径不带序号；算子、opt、arg 可以重复，第一个也带 [1]
    const SINGLE: readonly string[] = ["sql", "expr", "code", "request", "auth", "body", "template", "sheets", "prompt", "call"];
    let checked = 0;
    for (const [tool, [attrs, body]] of Object.entries(BASE)) {
      for (const [kind, xml] of Object.entries(BODY)) {
        checked++;
        const issues = checkStructure(load(`<step id="x" tool="${tool}" ${attrs}>${body}${xml}</step>`)).filter((issue) => ruleOf(issue) === "BODY_FOREIGN");
        if ((OWN[tool] ?? []).includes(kind)) {
          assert.deepEqual(issues, [], `${tool} + ${kind} 是合法搭配`);
        } else {
          assert.equal(issues.length, 1, `${tool} + ${kind} 应报 BODY_FOREIGN`);
          assert.equal(issues[0]?.path, `flow/step[@id='x']/${kind}${SINGLE.includes(kind) ? "" : "[1]"}`, `${tool} + ${kind}`);
          assert.equal(issues[0]?.stepId, "x");
          assert.ok((issues[0]?.hint ?? "").includes(tool), "提示里写明工具名");
        }
      }
    }
    assert.equal(checked, 8 * Object.keys(BODY).length);
  });

  it("换一个方向：同一种正文元素只属于它的工具", () => {
    for (const [kind, xml] of Object.entries(BODY)) {
      const owners = Object.keys(OWN).filter((tool) => OWN[tool]?.includes(kind));
      assert.equal(owners.length, 1, `${kind} 应恰有一个归属工具`);
      const issues = checkStructure(load(`<step id="x" tool="expr">${xml}</step>`));
      assert.equal(issues.some((issue) => ruleOf(issue) === "BODY_FOREIGN"), !owners.includes("expr"), kind);
    }
  });

  it("缺少必写的正文元素报 BODY_MISSING，指向步骤", () => {
    for (const [tool, xml] of Object.entries(MISSING)) {
      const issue = one(xml, "BODY_MISSING", "flow/step[@id='x']", "x");
      assert.ok(issue.message.includes(tool), issue.message);
    }
    const formula = one(MISSING.formula ?? "", "BODY_MISSING", "flow/step[@id='x']", "x");
    assert.ok(formula.message.includes("算子") && (formula.hint ?? "").includes("<select>"), formula.hint);
  });

  it("render 可以没有正文：序列化器目标只要 from", () => {
    clean(`<step id="x" tool="render" to="csv"/>`);
    clean(`<step id="x" tool="render" to="html"><opt name="w" value="1"/></step>`);
  });
});

describe("正文元素的次数与并存", () => {
  it("至多出现一次的正文元素重复时报 BODY_DUPLICATE，指向第二个及其行号", () => {
    /** 正文元素 → [工具, 专属属性, 前置正文, 这一类正文]；前置正文保证除被测元素外没有别的问题。 */
    const cases: Readonly<Record<string, [string, string, string, string]>> = {
      sql: ["sql", `datasource="dw"`, "", `<sql>SELECT 1</sql>`],
      expr: ["expr", "", "", `<expr>1</expr>`],
      code: ["script", "", `<out name="o"/>`, `<code lang="javascript">1</code>`],
      request: ["http", "", "", `<request url="https://h.example.com/x"/>`],
      auth: ["http", "", `<request url="https://h.example.com/x"/>`, `<auth cred="none"/>`],
      body: ["http", "", `<request url="https://h.example.com/x"/>`, `<body media="application/json">{}</body>`],
      prompt: ["llm", "", "", `<prompt>hi</prompt>`],
      call: ["protocol", "", "", `<call id="x.y" alias="v"/>`],
      template: ["render", `to="md"`, "", `<template>x</template>`],
      sheets: ["render", `to="xlsx"`, "", `<sheets><sheet name="S" from="s"/></sheets>`],
    };
    for (const [kind, [tool, attrs, before, xml]] of Object.entries(cases)) {
      // 步骤在第 4 行；前置正文、第一个、第二个各占一行：第 5、6、7 行
      const flow = `<step id="x" tool="${tool}" ${attrs}>\n${before}\n${xml}\n${xml}\n</step>`;
      const issue = one(flow, "BODY_DUPLICATE", `flow/step[@id='x']/${kind}[2]`, "x");
      assert.equal(issue.line, 7, kind);
    }
  });

  it("算子可以出现多次", () => {
    clean(`<step id="x" tool="formula"><filter>a &gt; 1</filter><filter>b &lt; 2</filter><sort by="a"/><sort by="b"/></step>`);
  });

  it("render 的 template 与 sheets 不能并存：BODY_RENDER_MIX 指向 sheets", () => {
    one(`<step id="x" tool="render" to="xlsx"><template>x</template><sheets><sheet name="S" from="s"/></sheets></step>`, "BODY_RENDER_MIX", "flow/step[@id='x']/sheets", "x");
    one(`<step id="x" tool="render" to="xlsx"><sheets><sheet name="S" from="s"/></sheets><template>x</template></step>`, "BODY_RENDER_MIX", "flow/step[@id='x']/sheets", "x");
    // 只有一种正文没有问题
    clean(`<step id="x" tool="render" to="md"><template>x</template><opt name="w" value="1"/></step>`);
  });
});

describe("必写的属性与声明", () => {
  it("sql 必须有 datasource", () => {
    const issue = one(`<step id="x" tool="sql"><sql>SELECT 1</sql></step>`, "SQL_DATASOURCE_MISSING", "flow/step[@id='x']", "x");
    assert.ok(issue.message.includes("datasource") && (issue.hint ?? "").includes('datasource="'));
  });

  it("render 必须有 to", () => {
    const issue = one(`<step id="x" tool="render"><template>x</template></step>`, "RENDER_TARGET_MISSING", "flow/step[@id='x']", "x");
    assert.ok((issue.hint ?? "").includes("md"));
    one(`<step id="x" tool="render"><sheets><sheet name="S" from="s"/></sheets></step>`, "RENDER_TARGET_MISSING", "flow/step[@id='x']", "x");
  });

  it("script 至少声明一个 out", () => {
    const issue = one(`<step id="x" tool="script"><code lang="javascript">1</code></step>`, "SCRIPT_OUT_MISSING", "flow/step[@id='x']", "x");
    assert.ok((issue.hint ?? "").includes("<out"));
    clean(`<step id="x" tool="script"><code lang="javascript">1</code><out name="o" type="json"/></step>`);
  });

  it("script 的 capabilities 只能为空或 compute", () => {
    const issue = one(`<step id="x" tool="script"><out name="o"/><code lang="javascript" capabilities="network">1</code></step>`, "SCRIPT_CAPABILITY", "flow/step[@id='x']/code", "x");
    assert.ok(issue.message.includes("network"));
    one(`<step id="x" tool="script"><out name="o"/><code lang="javascript" capabilities="compute,network" libs="lodash">1</code></step>`, "SCRIPT_CAPABILITY", "flow/step[@id='x']/code", "x");
    clean(`<step id="x" tool="script"><out name="o"/><code lang="javascript" capabilities="compute">1</code></step>`);
    clean(`<step id="x" tool="script"><out name="o"/><code lang="javascript">1</code></step>`);
  });

  it("一步里的几个问题一次报全", () => {
    const issues = checkStructure(load(`<step id="x" tool="script"><code lang="javascript" capabilities="network">1</code></step>`));
    assert.deepEqual(ruleList(issues).sort(), ["SCRIPT_CAPABILITY", "SCRIPT_OUT_MISSING"]);
    const many = checkStructure(load(`<step id="x" tool="sql"><prompt>hi</prompt><prompt>hi</prompt></step>`));
    assert.deepEqual(ruleList(many).sort(), ["BODY_DUPLICATE", "BODY_FOREIGN", "BODY_FOREIGN", "BODY_MISSING", "SQL_DATASOURCE_MISSING"]);
  });

  it("call 必须在 version 与 alias 里选一个", () => {
    const neither = one(`<step id="x" tool="protocol"><call id="x.y"/></step>`, "CALL_TARGET", "flow/step[@id='x']/call", "x");
    assert.ok((neither.hint ?? "").includes('alias="stable"'));
    assert.ok((neither.hint ?? "").includes('version="1"'));
    const both = one(`<step id="x" tool="protocol"><call id="x.y" version="1" alias="v"/></step>`, "CALL_TARGET", "flow/step[@id='x']/call", "x");
    assert.ok((both.hint ?? "").includes("删掉"));
    assert.ok((both.hint ?? "").includes('alias="stable"') && (both.hint ?? "").includes('version="1"'));
    clean(`<step id="x" tool="protocol"><call id="x.y" version="3"/><arg name="k">1</arg></step>`);
    clean(`<step id="x" tool="protocol"><call id="x.y" alias="v"/><arg name="k">1</arg></step>`);
  });
});

describe("工具专属的属性", () => {
  /** 属性 → [样例值, 归属工具]。 */
  const OWNER: Readonly<Record<string, [string, string]>> = {
    datasource: ["dw", "sql"], maxRows: ["10", "sql"], onTruncate: ["allow", "sql"], to: ["md", "render"],
  };

  it("写在别的工具上报 ATTR_TOOL_MISMATCH，指向步骤", () => {
    for (const [attr, [value, owner]] of Object.entries(OWNER)) {
      const issue = one(`<step id="x" tool="expr" ${attr}="${value}"><expr>1</expr></step>`, "ATTR_TOOL_MISMATCH", "flow/step[@id='x']", "x");
      assert.ok(issue.message.includes(`"${attr}"`) && issue.message.includes(owner), issue.message);
    }
    const issues = checkStructure(load(`<step id="x" tool="expr" datasource="dw" maxRows="10" onTruncate="allow" to="md"><expr>1</expr></step>`));
    assert.deepEqual(ruleList(issues), ["ATTR_TOOL_MISMATCH", "ATTR_TOOL_MISMATCH", "ATTR_TOOL_MISMATCH", "ATTR_TOOL_MISMATCH"]);
  });

  it("写在归属工具上没问题；onTruncate 的默认值 error 不算用了", () => {
    clean(`<step id="x" tool="sql" datasource="dw" maxRows="10" onTruncate="allow"><sql>SELECT 1</sql></step>`);
    clean(`<step id="x" tool="render" to="md"><template>x</template></step>`);
    clean(`<step id="x" tool="expr" onTruncate="error"><expr>1</expr></step>`);
  });
});

describe("位置", () => {
  it("控制结构里的步骤也检查，路径是完整路径", () => {
    one(`<choose><when><test>1</test><step id="n" tool="sql"><sql>SELECT 1</sql></step></when></choose>`, "SQL_DATASOURCE_MISSING", "flow/choose/when[1]/step[@id='n']", "n");
    one(`<parallel><branch name="b"><step id="n" tool="expr"/></branch></parallel>`, "BODY_MISSING", "flow/parallel/branch[@name='b']/step[@id='n']", "n");
    one(`<forEach over="a" maxIterations="3" concurrency="1"><step id="n" tool="llm"/></forEach>`, "BODY_MISSING", "flow/forEach/step[@id='n']", "n");
  });

  it("表达式写进了属性：提示把它挪到子元素正文里", () => {
    const result = loadProtocol(
      `<protocol xmlns="urn:dsp:protocol:2" id="a.b"><meta name="t"/><inputs/>` +
        `<flow><choose><when test="a &gt; 12"><step id="b" tool="expr"><expr>1</expr></step></when></choose></flow>` +
        `<outputs><output name="out" from="a"/></outputs></protocol>`,
    );
    const issue = result.errors.find((item) => ruleOf(item) === "ATTR_EXPRESSION");
    assert.ok(issue !== undefined, JSON.stringify(result.errors));
    assert.equal(issue.path, "flow/choose/when[1]");
    assert.equal(issue.line, 1);
    assert.ok((issue.hint ?? "").includes("子元素"), issue.hint);
  });
});
