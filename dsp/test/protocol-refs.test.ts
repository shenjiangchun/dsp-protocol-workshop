// 引用解析与依赖图测试：每个引用位置上的悬空引用、产物名、文件入参、可见性（先后、互斥、并发、自引用）、
// 依赖只在 from 一处声明、步骤名唯一性（互斥分支里同名的一致与不一致）、成环与拓扑序。

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  allSteps, buildGraph, checkRef, detailOf, flowEntries, loadProtocol, relate, resolveRefs, ruleOf, stepDeps, visibleFrom,
} from "../src/protocol/index.ts";
import type { GraphResult, ProtocolDoc, RefResult, RefSite, StepEntry } from "../src/protocol/index.ts";
import type { Issue } from "../src/core/errors.ts";

interface Parts { inputs?: string; flow: string; outputs?: string; extra?: string }

/**
 * 一份协议：默认带一个 file 入参 roster，默认输出它，所以不写 outputs 时也是合法的。extra 是追加在 outputs 之后的段落（tests、expose）。
 * inputs 是追加的入参声明。meta、inputs、flow 各占一行（flow 在第 4 行）。
 */
function source({ inputs = "", flow, outputs = `<output name="out" from="inputs.roster"/>`, extra = "" }: Parts): string {
  return (
    `<protocol xmlns="urn:dsp:protocol:2" id="a.b">\n  <meta name="t"/>\n  <inputs><param name="roster" type="file"/>${inputs}</inputs>\n` +
    `  <flow>${flow}</flow>\n  <outputs>${outputs}</outputs>\n${extra}</protocol>\n`
  );
}

function load(xml: string): ProtocolDoc {
  const result = loadProtocol(xml);
  assert.deepEqual(result.errors, [], `XML 形状应合法：${JSON.stringify(result.errors.map((issue) => issue.message))}`);
  return result.doc ?? assert.fail("应有 doc");
}

const resolve = (parts: Parts): RefResult => resolveRefs(load(source(parts)));
const graph = (flow: string): GraphResult => buildGraph(load(source({ flow })));
const ruleOfOr = (issue: Issue | undefined): string => ruleOf(issue ?? assert.fail("应有问题")) ?? "";
/** 一个 expr 步骤；attrs 是 from、fallback 这类属性。 */
const E = (attrs: string, id = "e"): string => `<step id="${id}" tool="expr" ${attrs}><expr>1</expr></step>`;
/** 没有声明产物的 sql 步骤：产物叫 out。 */
const S = `<step id="s" tool="sql" datasource="dw"><sql>SELECT 1</sql></step>`;
/** 声明了 rows、total 两个产物的 sql 步骤。 */
const T = `<step id="t" tool="sql" datasource="dw"><out name="rows"/><out name="total" type="json"/><sql>SELECT 1</sql></step>`;

function one(issues: Issue[], rule: string, path: string, stepId?: string): Issue {
  assert.equal(issues.length, 1, JSON.stringify(issues, null, 2));
  const issue = issues[0];
  assert.ok(issue !== undefined);
  assert.equal(issue.code, "SEMANTIC");
  assert.equal(ruleOf(issue), rule);
  assert.equal(issue.path, path);
  assert.equal(issue.stepId, stepId);
  assert.equal(typeof issue.line, "number", "应有行号");
  assert.ok((issue.hint ?? "").length > 0, "应有修复提示");
  return issue;
}

function noIssues(issues: Issue[]): void {
  assert.deepEqual(issues, []);
}

describe("引用解析", () => {
  it("解析结果：产物、依赖、文件入参、被谁引用", () => {
    const { refs, issues } = resolve({
      inputs: `<param name="months" type="integer"/>`,
      flow: `${S}${T}<step id="f" tool="formula" from="s, t, inputs.roster"><in name="r" from="t.rows"/><join left="s" right="t" on="id"/><union with="s"/></step>` +
        `<step id="r" tool="render" to="xlsx" from="f"><sheets><sheet name="A" from="f"/></sheets></step>`,
    });
    noIssues(issues);
    assert.deepEqual([...refs.keys()], ["s", "t", "f", "r"]);
    const s = refs.get("s");
    const t = refs.get("t");
    const f = refs.get("f");
    const r = refs.get("r");
    assert.ok(s !== undefined && t !== undefined && f !== undefined && r !== undefined);
    assert.equal(s.name, "s");
    assert.deepEqual([...s.products], ["out"], "没有声明产物时产物叫 out");
    assert.deepEqual(s.usedBy, ["f"]);
    assert.deepEqual([...t.products], ["rows", "total"]);
    assert.deepEqual(t.usedBy, ["f"], "同一步骤的多处引用只算一次");
    assert.deepEqual(f.deps, ["s", "t"], "按首次出现的顺序");
    assert.deepEqual(f.inputs, ["roster"]);
    assert.deepEqual(f.usedBy, ["r"]);
    assert.deepEqual(r.deps, ["f"]);
    assert.deepEqual([...r.products], ["out"]);
  });

  it("悬空引用：from、in、join、union、sheet、fallback", () => {
    const cases: Readonly<Record<string, [string, string, string]>> = {
      from: [E('from="nope"'), "flow/step[@id='e']", "from 引用了不存在的步骤"],
      in: [`${S}<step id="e" tool="expr" from="s"><in name="x" from="nope"/><expr>1</expr></step>`, "flow/step[@id='e']/in[1]", "in 的 from 引用了不存在的步骤"],
      join: [`${S}<step id="e" tool="formula" from="s"><join left="s" right="nope" on="id"/></step>`, "flow/step[@id='e']/join[1]", "join 引用了不存在的步骤"],
      union: [`${S}<step id="e" tool="formula" from="s"><union with="s,nope"/></step>`, "flow/step[@id='e']/union[1]", "union 的 with 引用了不存在的步骤"],
      sheet: [`${S}<step id="e" tool="render" to="xlsx" from="s"><sheets><sheet name="A" from="nope"/></sheets></step>`, "flow/step[@id='e']/sheets/sheet[1]", "sheet 的 from 引用了不存在的步骤"],
      fallback: [E('onError="fallback" fallback="nope"'), "flow/step[@id='e']", "fallback 引用了不存在的步骤"],
    };
    for (const [where, [flow, path, message]] of Object.entries(cases)) {
      const issue = one(resolve({ flow }).issues, "REF_DANGLING", path, "e");
      assert.ok(issue.message.includes(`${message} "nope"`), `${where}：${issue.message}`);
      assert.ok((issue.hint ?? "").includes("步骤"), where);
    }
    // 备用步骤在后面也可以：它不是数据依赖，只要求存在
    noIssues(resolve({ flow: `${E('onError="fallback" fallback="g"', "e")}${E("", "g")}` }).issues);
  });

  it("悬空引用：步骤之外的 outputs 与 expect 只要求存在", () => {
    const out = one(resolve({ flow: S, outputs: `<output name="o" from="nope"/>` }).issues, "REF_DANGLING", "outputs/output[@name='o']");
    assert.equal(out.stepId, undefined);
    assert.ok(out.message.includes("outputs 的 from"), out.message);
    one(resolve({ flow: S, extra: `<tests><case name="c"><expect from="nope"/></case></tests>` }).issues, "REF_DANGLING", "tests/case[@name='c']/expect[1]");
    // 流程跑完后才解析：在互斥分支里、在 forEach 里的步骤都能作为输出
    noIssues(resolve({
      flow: `<choose><when><test>1</test>${E("", "x")}</when><otherwise>${E("", "y")}</otherwise></choose><forEach over="x" maxIterations="3" concurrency="1">${E("", "z")}</forEach>`,
      outputs: `<output name="a" from="x"/><output name="b" from="y"/><output name="c" from="z"/>`,
    }).issues);
    noIssues(resolve({ flow: S, extra: `<tests><case name="c"><expect from="s.out" rowsMin="0"/></case></tests>` }).issues);
  });

  it("定时推送 deliver 的 with 也是引用列表，只要求存在", () => {
    const schedule = (with_: string): string => `<expose><schedule cron="0 7 * * 1"><deliver url="https://api.example.com/h" method="POST" cred="none" with="${with_}"/></schedule></expose>`;
    const issue = one(resolve({ flow: S, extra: schedule("nope") }).issues, "REF_DANGLING", "expose/schedule[1]/deliver");
    assert.ok(issue.message.includes("deliver 的 with") && issue.message.includes("nope"), issue.message);
    // 在后面的步骤、文件入参都可以
    noIssues(resolve({ flow: S, extra: schedule("s, inputs.roster") }).issues);
    noIssues(resolve({ flow: `${S}${E('from="s"', "late")}`, extra: schedule("late") }).issues);
  });

  it("产物名要在该步骤的 <out> 声明里", () => {
    const bare = one(resolve({ flow: `${S}${E('from="s.nope"')}` }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(bare.message.includes('没有名为 "nope"') && bare.message.includes("声明的产物：out"), bare.message);
    assert.ok((bare.hint ?? "").includes('<out name="nope"'), bare.hint);
    const named = one(resolve({ flow: `${T}${E('from="t.out"')}` }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(named.message.includes("声明的产物：rows、total"), named.message);
    noIssues(resolve({ flow: `${S}${T}${E('from="s.out"', "g")}${E('from="t.total, t"', "h")}` }).issues);
  });

  it("inputs.名 只对 file 类型的入参有效", () => {
    noIssues(resolve({ flow: E('from="inputs.roster"') }).issues);
    assert.deepEqual(resolve({ flow: E('from="inputs.roster"') }).refs.get("e")?.inputs, ["roster"]);

    const notFile = one(resolve({ inputs: `<param name="months" type="integer"/>`, flow: E('from="inputs.months"') }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(notFile.message.includes("不是 file 类型") && (notFile.hint ?? "").includes("inputs.months"), notFile.message);
    const missing = one(resolve({ flow: E('from="inputs.nope"') }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(missing.message.includes('入参 "nope" 不存在'), missing.message);
    const bare = one(resolve({ flow: E('from="inputs"') }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(bare.message.includes('"inputs" 不是步骤'), bare.message);
    // 在 in 里引用非 file 入参同样不行
    const viaIn = one(resolve({ inputs: `<param name="months" type="integer"/>`, flow: `${S}<step id="e" tool="expr" from="s"><in name="m" from="inputs.months"/><expr>1</expr></step>` }).issues, "REF_DANGLING", "flow/step[@id='e']/in[1]", "e");
    assert.ok(viaIn.message.includes("不是 file 类型"), viaIn.message);
  });

  it("可见性：被引用的步骤要在前面，且不能引用自己", () => {
    const later = one(resolve({ flow: `${E('from="b"', "a")}${E("", "b")}` }).issues, "REF_DANGLING", "flow/step[@id='a']", "a");
    assert.ok(later.message.includes('步骤 "b" 定义在本步骤之后') && (later.hint ?? "").includes("之前"), later.message);
    const self = one(resolve({ flow: E('from="e"') }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
    assert.ok(self.message.includes("引用了步骤自己") && (self.hint ?? "").includes("repeat"), self.message);
    // 按产物名引用自己也不行
    one(resolve({ flow: E('from="e.out"') }).issues, "REF_DANGLING", "flow/step[@id='e']", "e");
  });

  it("可见性：choose 的分支互斥，parallel 的分支并发", () => {
    const when = one(resolve({ flow: `<choose><when><test>1</test>${E("", "x")}</when><when><test>2</test>${E('from="x"', "y")}</when></choose>` }).issues, "REF_DANGLING", "flow/choose/when[2]/step[@id='y']", "y");
    assert.ok(when.message.includes("choose 的另一个分支里"), when.message);
    assert.ok((when.hint ?? "").includes("同一步骤名"), when.hint);
    const otherwise = one(resolve({ flow: `<choose><when><test>1</test>${E("", "x")}</when><otherwise>${E('from="x"', "y")}</otherwise></choose>` }).issues, "REF_DANGLING", "flow/choose/otherwise/step[@id='y']", "y");
    assert.ok(otherwise.message.includes("choose 的另一个分支里"), otherwise.message);
    const parallel = `<parallel><branch name="p">${E("", "x")}</branch><branch name="q">${E('from="x"', "y")}</branch></parallel>`;
    const issue = one(resolve({ flow: parallel }).issues, "REF_DANGLING", "flow/parallel/branch[@name='q']/step[@id='y']", "y");
    assert.ok(issue.message.includes("parallel 的另一个分支里") && (issue.hint ?? "").includes("之前"), issue.message);
    // 产物名不对时也先报可见性
    one(resolve({ flow: parallel.replace('from="x"', 'from="x.nope"') }).issues, "REF_DANGLING", "flow/parallel/branch[@name='q']/step[@id='y']", "y");
  });

  it("可见性：这些引用是合法的", () => {
    const loop = (body: string): string => `<forEach over="s" maxIterations="3" concurrency="1">${body}</forEach>`;
    const ok: readonly string[] = [
      // choose 跑完后，后面的步骤能看到各个分支里的步骤
      `<choose><when><test>1</test>${E("", "x")}</when><otherwise>${E("", "y")}</otherwise></choose>${E('from="x, y"', "z")}`,
      // 循环体外能看到循环体内步骤的产物（数组）
      `${S}${loop(E('from="s"', "y"))}${E('from="y"', "z")}`,
      // 循环体内：循环体之前的步骤、同一循环体里前面的步骤
      `${S}${loop(`${E('from="s"', "y")}${E('from="y"', "z")}`)}`,
      // 同一个分支里先后执行
      `<parallel><branch name="p">${E("", "x")}${E('from="x"', "y")}</branch></parallel>`,
      // 分支里嵌套的 choose 能看到外面、之前的步骤
      `<choose><when><test>1</test>${E("", "x")}<choose><when><test>2</test>${E('from="x"', "y")}</when></choose></when></choose>`,
      // repeat 的循环体能看到循环体之前的步骤
      `${S}<repeat maxIterations="3"><until>a</until>${E('from="s"', "y")}</repeat>`,
      // 互斥分支里同名时，后面引用哪一个是同一个产物
      `<choose><when><test>1</test>${E("", "x")}</when><otherwise>${E("", "x")}</otherwise></choose>${E('from="x"', "z")}`,
    ];
    for (const flow of ok) noIssues(resolve({ flow }).issues);
  });

  it("依赖只在 from 一处声明：in、join、union、sheet 引用的步骤要写进 from", () => {
    const cases: Readonly<Record<string, [string, string, string]>> = {
      in: [`${S}<step id="e" tool="expr"><in name="x" from="s"/><expr>1</expr></step>`, "flow/step[@id='e']/in[1]", "in 的 from"],
      // left 已在 from 里，只缺 right
      join: [`${S}${T}<step id="e" tool="formula" from="s"><join left="s" right="t" on="id"/></step>`, "flow/step[@id='e']/join[1]", "join"],
      union: [`${S}<step id="e" tool="formula"><union with="s"/></step>`, "flow/step[@id='e']/union[1]", "union 的 with"],
      sheet: [`${S}<step id="e" tool="render" to="xlsx"><sheets><sheet name="A" from="s"/></sheets></step>`, "flow/step[@id='e']/sheets/sheet[1]", "sheet 的 from"],
    };
    for (const [where, [flow, path, label]] of Object.entries(cases)) {
      const issue = one(resolve({ flow }).issues, "REF_NOT_IN_FROM", path, "e");
      const target = where === "join" ? "t" : "s";
      assert.ok(issue.message.startsWith(label) && issue.message.includes(`步骤 "${target}"`), `${where}：${issue.message}`);
      assert.ok((issue.hint ?? "").includes(`id="e"> 的 from 里加上 ${target}`), issue.hint);
      const fixed = where === "join" ? flow.replace('from="s"', 'from="s, t"') : flow.replace(`<step id="e" tool=`, `<step id="e" from="s" tool=`);
      noIssues(resolve({ flow: fixed }).issues);
    }
    // join 的两侧都没写进 from：各报一条
    const both = resolve({ flow: `${S}<step id="e" tool="formula"><join left="s" right="s" on="id"/></step>` }).issues;
    assert.deepEqual(both.map((item) => [ruleOf(item), item.path]), [["REF_NOT_IN_FROM", "flow/step[@id='e']/join[1]"], ["REF_NOT_IN_FROM", "flow/step[@id='e']/join[1]"]]);
    // from 里只写产物名也算声明过
    noIssues(resolve({ flow: `${S}<step id="e" tool="formula" from="s.out"><join left="s" right="s" on="id"/></step>` }).issues);
    // 引用本身不成立时只报一条，不再叠一条“没写进 from”
    one(resolve({ flow: `${S}<step id="e" tool="formula" from="s"><join left="nope" right="s" on="id"/></step>` }).issues, "REF_DANGLING", "flow/step[@id='e']/join[1]", "e");
  });

  it("checkRef：只判断不报错，带引用者位置时按可见性判断", () => {
    const doc = load(source({
      inputs: `<param name="months" type="integer"/>`,
      flow: `${S}<choose><when><test>1</test>${E("", "x")}</when><when><test>2</test>${E("", "y")}</when></choose>${E("", "z")}`,
    }));
    const entries = flowEntries(doc);
    const groups = new Map<string, StepEntry[]>();
    for (const entry of entries) groups.set(entry.step.id, [...(groups.get(entry.step.id) ?? []), entry]);
    const params = new Map(doc.inputs.map((param) => [param.name, { type: param.type }]));
    const inside = (id: string): RefSite => {
      const entry = entries.find((item) => item.step.id === id);
      assert.ok(entry !== undefined, `应有步骤 ${id}`);
      return { path: entry.step.path, line: entry.step.line, stepId: id, entry };
    };
    const outside = (path: string): RefSite => ({ path, line: 1 });
    assert.deepEqual(checkRef("s", groups, params, inside("z")), { ok: true, step: "s" });
    assert.deepEqual(checkRef("s.out", groups, params, inside("z")), { ok: true, step: "s" });
    assert.deepEqual(checkRef("inputs.roster", groups, params, inside("z")), { ok: true, input: "roster" });
    assert.deepEqual(checkRef("nope", groups, params, inside("z")), { ok: false, reason: "missing" });
    assert.deepEqual(checkRef("z", groups, params, inside("z")), { ok: false, reason: "self" });
    assert.deepEqual(checkRef("s.nope", groups, params, inside("z")), { ok: false, reason: "product", products: ["out"] });
    assert.deepEqual(checkRef("z", groups, params, inside("s")), { ok: false, reason: "later" });
    assert.deepEqual(checkRef("x", groups, params, inside("y")), { ok: false, reason: "exclusive" }, "在前、但在另一个分支里");
    assert.deepEqual(checkRef("inputs", groups, params, inside("z")), { ok: false, reason: "inputs-bare" });
    assert.deepEqual(checkRef("inputs.nope", groups, params, inside("z")), { ok: false, reason: "input-missing" });
    assert.deepEqual(checkRef("inputs.months", groups, params, inside("z")), { ok: false, reason: "input-not-file" });
    // 步骤之外：只要求存在——在后面的、在互斥分支里的步骤都可以
    assert.deepEqual(checkRef("z", groups, params, outside("outputs/output[1]")), { ok: true, step: "z" });
    assert.deepEqual(checkRef("y", groups, params, outside("outputs/output[1]")), { ok: true, step: "y" });
    assert.deepEqual(checkRef("y.nope", groups, params, outside("outputs/output[1]")), { ok: false, reason: "product", products: ["out"] });
  });
});

describe("依赖图", () => {
  it("拓扑序：被依赖的步骤在前", () => {
    assert.deepEqual(graph(`${S}${E('from="s"', "f")}${E('from="f"', "r")}`).order, ["s", "f", "r"]);
    // 菱形
    assert.deepEqual(graph(`${E("", "a")}${E('from="a"', "b")}${E('from="a"', "c")}${E('from="b,c"', "d")}`).order, ["a", "b", "c", "d"]);
    // 没有依赖时就是声明顺序；互斥分支里的同名步骤是一个节点
    assert.deepEqual(graph(`${E("", "a")}<choose><when><test>1</test>${E("", "x")}</when><otherwise>${E("", "x")}</otherwise></choose>`).order, ["a", "x"]);
    // in、join、union、sheet 也算依赖；同一步骤的多处引用只算一条
    const through = graph(`${S}${T}<step id="f" tool="formula" from="s"><in name="r" from="t.rows"/><join left="s" right="t" on="id"/><union with="s,t"/></step>${E('from="f, t"', "g")}`);
    noIssues(through.issues);
    assert.deepEqual(through.order, ["s", "t", "f", "g"]);
  });

  it("引用了声明在后面的步骤时，拓扑序仍把被依赖的放前面", () => {
    assert.deepEqual(graph(`${E('from="b"', "a")}${E("", "b")}`).order, ["b", "a"]);
  });

  it("成环：STEP_CYCLE，一个环只报一次，环里的步骤按声明顺序附在最后", () => {
    const two = graph(`${E('from="b"', "a")}${E('from="a"', "b")}`);
    const issue = one(two.issues, "STEP_CYCLE", "flow/step[@id='b']", "b");
    assert.ok(issue.message.includes("a → b → a"), issue.message);
    assert.deepEqual(detailOf(issue).cycle, ["a", "b", "a"]);
    assert.deepEqual(two.order, ["a", "b"]);
    const self = one(graph(E('from="a"', "a")).issues, "STEP_CYCLE", "flow/step[@id='a']", "a");
    assert.ok(self.message.includes("a → a"), self.message);
    const three = graph(`${E('from="b"', "a")}${E('from="c"', "b")}${E('from="a"', "c")}${E('from="c"', "d")}`);
    assert.equal(three.issues.length, 1, JSON.stringify(three.issues));
    assert.ok(three.issues[0]?.message.includes("a → b → c → a"), three.issues[0]?.message);
    assert.deepEqual(three.order, ["a", "b", "c", "d"], "环里的步骤、以及依赖环的步骤，按声明顺序附在最后");
    assert.equal(graph(`${E('from="b"', "a")}${E('from="a"', "b")}${E('from="d"', "c")}${E('from="c"', "d")}`).issues.length, 2, "两个不相干的环各报一次");
    // 没有环：链
    noIssues(graph(`${E("", "a")}${E('from="a"', "b")}${E('from="b"', "c")}`).issues);
  });

  it("步骤名全流程唯一：不是互斥关系的重名都是 STEP_DUPLICATE", () => {
    const xml = source({ flow: `${E("", "a")}\n${E("", "a")}` });
    const issue = one(buildGraph(load(xml)).issues, "STEP_DUPLICATE", "flow/step[2]", "a");
    // flow 在第 4 行，第二个步骤在第 5 行
    assert.ok(issue.message.includes('"a" 重复') && issue.message.includes("第 4 行"), issue.message);
    assert.equal(issue.line, 5);
    assert.ok((issue.hint ?? "").includes("choose"), issue.hint);
    const duplicates: Readonly<Record<string, string>> = {
      "同一个分支里": `<choose><when><test>1</test>${E("", "a")}${E("", "a")}</when></choose>`,
      "并发分支里": `<parallel><branch name="p">${E("", "a")}</branch><branch name="q">${E("", "a")}</branch></parallel>`,
      "循环体内外": `<forEach over="s" maxIterations="3" concurrency="1">${E("", "a")}</forEach>${E("", "a")}`,
      "分支里与 choose 之后": `<choose><when><test>1</test>${E("", "a")}</when></choose>${E("", "a")}`,
      "一个在 forEach 里、一个在后面的 repeat 里": `<forEach over="s" maxIterations="3" concurrency="1">${E("", "a")}</forEach><repeat maxIterations="3"><until>a</until>${E("", "a")}</repeat>`,
    };
    for (const [name, flow] of Object.entries(duplicates)) {
      const issues = graph(flow).issues;
      assert.equal(issues.length, 1, `${name}：${JSON.stringify(issues)}`);
      assert.equal(ruleOfOr(issues[0]), "STEP_DUPLICATE", name);
    }
  });

  it("互斥分支里的同名步骤：产物声明一致就没有问题，合并成一个节点", () => {
    const x = (sql: string, outs = ""): string => `<step id="x" tool="sql" datasource="dw">${outs}<sql>${sql}</sql></step>`;
    const flow = `<choose><when><test>1</test>${x("SELECT 1", `<out name="rows"/>`)}</when><otherwise>${x("SELECT 2", `<out name="rows"/>`)}</otherwise></choose>${E('from="x"', "z")}`;
    const built = graph(flow);
    noIssues(built.issues);
    assert.deepEqual(built.order, ["x", "z"]);
    const { refs, issues } = resolve({ flow });
    noIssues(issues);
    const merged = refs.get("x");
    assert.ok(merged !== undefined);
    assert.equal(merged.variants.length, 2);
    assert.deepEqual([...merged.products], ["rows"]);
    assert.deepEqual(merged.usedBy, ["z"]);
    // when 与 when、三路分支、分支里嵌套的 choose 也一样
    noIssues(graph(`<choose><when><test>1</test>${x("SELECT 1")}</when><when><test>2</test>${x("SELECT 2")}</when></choose>`).issues);;
    const nested = `<choose><when><test>1</test><choose><when><test>2</test>${x("SELECT 1")}</when></choose></when><otherwise>${x("SELECT 2")}</otherwise></choose>`;
    noIssues(graph(nested).issues);
    noIssues(graph(`<choose><when><test>1</test>${x("SELECT 1")}</when><when><test>2</test>${x("SELECT 2")}</when><when><test>3</test>${x("SELECT 3")}</when></choose>`).issues);
  });

  it("互斥分支里的同名步骤：产物声明不一致报 STEP_VARIANT_MISMATCH，指向后一个", () => {
    const x = (outs: string): string => `<step id="x" tool="sql" datasource="dw">${outs}<sql>SELECT 1</sql></step>`;
    const cases: Readonly<Record<string, [string, string]>> = {
      "一个声明了产物、一个没有": [`<choose><when><test>1</test>${x("")}</when><otherwise>${x(`<out name="rows"/>`)}</otherwise></choose>`, "flow/choose/otherwise/step[@id='x']"],
      "产物类型不同": [`<choose><when><test>1</test>${x(`<out name="rows"/>`)}</when><otherwise>${x(`<out name="rows" type="json"/>`)}</otherwise></choose>`, "flow/choose/otherwise/step[@id='x']"],
    };
    for (const [name, [flow, path]] of Object.entries(cases)) {
      const issue = one(graph(flow).issues, "STEP_VARIANT_MISMATCH", path, "x");
      assert.ok(issue.message.includes("产物声明不一致") && (issue.hint ?? "").includes("<out"), `${name}：${issue.message}`);
    }
    // 三路分支：第三个与前两个都不一致，各报一次，都指向第三个
    const three = graph(`<choose><when><test>1</test>${x(`<out name="rows"/>`)}</when><when><test>2</test>${x(`<out name="rows"/>`)}</when><when><test>3</test>${x(`<out name="other"/>`)}</when></choose>`);
    assert.deepEqual(three.issues.map((item) => [ruleOf(item), item.path, item.line]), [
      ["STEP_VARIANT_MISMATCH", "flow/choose/when[3]/step[@id='x']", 4],
      ["STEP_VARIANT_MISMATCH", "flow/choose/when[3]/step[@id='x']", 4],
    ]);
  });

  it("allSteps、flowEntries、relate、visibleFrom、stepDeps", () => {
    const doc = load(source({
      flow: `${E("", "a")}<choose><when><test>1</test>${E("", "b")}</when><otherwise>${E("", "c")}</otherwise></choose>` +
        `<forEach over="a" maxIterations="3" concurrency="1">${E("", "d")}</forEach><repeat maxIterations="3"><until>a</until>${E("", "e")}</repeat>` +
        `<parallel><branch name="p">${E("", "f")}</branch><branch name="q">${E("", "g")}</branch></parallel>${E("", "h")}`,
    }));
    assert.deepEqual(allSteps(doc).map((step) => step.id), ["a", "b", "c", "d", "e", "f", "g", "h"], "按文档顺序的先序遍历");
    const entries = flowEntries(doc);
    assert.deepEqual(entries.map((entry) => entry.index), [0, 1, 2, 3, 4, 5, 6, 7]);
    const at = (id: string): StepEntry => entries.find((entry) => entry.step.id === id) ?? assert.fail(`应有步骤 ${id}`);
    assert.equal(relate(at("a"), at("h")), "same-block");
    assert.equal(relate(at("a"), at("b")), "sequential", "choose 已结束");
    assert.equal(relate(at("b"), at("c")), "exclusive");
    assert.equal(relate(at("f"), at("g")), "concurrent");
    assert.equal(relate(at("d"), at("h")), "sequential");
    assert.equal(visibleFrom(at("h"), at("b")), true);
    assert.equal(visibleFrom(at("c"), at("b")), false, "互斥分支里取不到产物");
    assert.equal(visibleFrom(at("g"), at("f")), false, "并发分支里取不到产物");
    assert.equal(visibleFrom(at("a"), at("h")), false, "后面的步骤还没有产物");

    const steps = allSteps(load(source({
      flow: `${S}${T}<step id="f" tool="formula" from="s, inputs.roster"><in name="r" from="t.rows"/><join left="s" right="t" on="id"/><union with="s,t"/></step>` +
        `<step id="g" tool="render" to="xlsx" from="f"><sheets><sheet name="A" from="f"/></sheets></step>`,
    })));
    const formula = steps.find((step) => step.id === "f");
    const sheet = steps.find((step) => step.id === "g");
    assert.ok(formula !== undefined && sheet !== undefined);
    assert.deepEqual(stepDeps(formula), ["s", "t"], "不含入参，按首次出现的顺序，不重复");
    assert.deepEqual(stepDeps(sheet), ["f"], "sheet 的 from 也算依赖");
  });

  it("没有 id 的步骤由形状检查报告，图与引用解析不去碰它", () => {
    const result = loadProtocol(source({ flow: `<step tool="expr"><expr>1</expr></step>${S}` }));
    assert.ok(result.errors.length > 0, "形状检查应报缺少 id");
    assert.ok(result.doc !== undefined, "形状有问题时仍应有模型");
    assert.deepEqual(buildGraph(result.doc).order, ["s"]);
    assert.deepEqual(resolveRefs(result.doc).issues, []);
  });
});
