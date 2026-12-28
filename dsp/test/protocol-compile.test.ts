// 编译测试：11 个样例的编译结果、计划的结构、SQL 与各处模板编译出的函数、协议事实、编译失败时的错误。
// 计划能不能被执行在 test/e2e-json-api.test.ts 里配合引擎验证。

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Decimal } from "../src/expr/decimal.ts";
import { DspError, detailOf } from "../src/core/errors.ts";
import {
  compileProtocol, computeFacts, credentialRefs, expressionSources, indexSteps, loadProtocol, protocolErrors, resolvePolicies, ruleOf, validateAll,
} from "../src/protocol/index.ts";
import type { CheckEnv, FlowNode, HttpRendered, Plan, PlanNode, ProtocolDoc, ProtocolFacts, StepNode } from "../src/protocol/index.ts";
import { FILES, loadSample, sample, sampleEnv } from "./protocol-fixtures.ts";
import { compileXml } from "../src/adapters/compiler.ts";

type Env = Partial<CheckEnv>;
const compile = (file: string, over: Env = {}): Plan => compileProtocol(loadSample(file), sampleEnv(over));
const step = (plan: Plan, id: string) => plan.stepIndex[id] ?? assert.fail(`计划里应有步骤 ${id}`);
const render = (plan: Plan, id: string, scope: Record<string, unknown>): HttpRendered =>
  (step(plan, id).body as { render: (scope: Record<string, unknown>) => HttpRendered }).render(scope);
/** 取出错误里带的全部问题：编译器把全部问题放进 detail.issues。 */
const issuesOf = (error: unknown): Array<{ code: string; rule?: string; path?: string; message: string }> => {
  assert.ok(error instanceof DspError, `应抛出 DspError，实际为 ${String(error)}`);
  return (detailOf(error).issues as Array<{ code: string; detail?: { rule?: string }; path?: string; message: string }>).map((issue) => ({
    code: issue.code, rule: issue.detail?.rule, path: issue.path, message: issue.message,
  }));
};
function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("期望抛出错误，但代码正常返回了");
}
/** 全部步骤（含控制结构里的与互斥分支里同名的）。 */
function stepsOf(doc: ProtocolDoc): StepNode[] {
  const out: StepNode[] = [];
  const visit = (nodes: FlowNode[]): void => {
    for (const node of nodes) {
      if (node.kind === "step") out.push(node);
      else if (node.kind === "choose") {
        for (const branch of node.branches) visit(branch.body);
        if (node.otherwise) visit(node.otherwise);
      } else if (node.kind === "parallel") for (const branch of node.branches) visit(branch.body);
      else visit(node.body);
    }
  };
  visit(doc.flow);
  return out;
}
function* walk(nodes: PlanNode[]): Generator<PlanNode> {
  for (const node of nodes) {
    yield node;
    if (node.kind === "parallel" || node.kind === "choose") {
      for (const branch of node.branches) yield* walk(branch.body);
      if (node.kind === "choose" && node.otherwise) yield* walk(node.otherwise);
    } else if (node.kind !== "step") yield* walk(node.body);
  }
}
const serialize = (plan: Plan): string => JSON.stringify(plan, (_key, value: unknown) => (typeof value === "function" ? "[fn]" : value));

describe("编译：11 个样例", () => {
  for (const file of FILES.filter((name) => !name.startsWith("10-"))) {
    it(`${file}：编译出计划，步骤与正文一一对应`, () => {
      const doc = loadSample(file);
      const plan = compileProtocol(doc, sampleEnv());
      assert.equal(plan.protocolId, doc.id);
      assert.equal(plan.nodes.length, doc.flow.length);
      assert.equal(Object.keys(plan.stepIndex).length, new Set(stepsOf(doc).map((node) => node.id)).size);
      const sources = stepsOf(doc);
      const compiled = [...walk(plan.nodes)].filter((node) => node.kind === "step");
      assert.equal(compiled.length, sources.length);
      for (const node of compiled) {
        if (node.kind !== "step") continue;
        // 互斥分支里的同名步骤取不到是哪一个：按工具与正文类型对得上即可
        const candidates = sources.filter((source) => source.id === node.id);
        assert.ok(candidates.some((source) => source.tool === node.tool && source.body.kind === node.body.kind), `${node.id} 的工具或正文对不上`);
      }
      assert.doesNotThrow(() => serialize(plan));
    });
  }

  it("10 号样例含写操作：照常编译，事实里 hasWrite、须第二人激活、不能注册 MCP（决策 D132）", () => {
    const plan = compile("10-paged-pull-and-writeback.dsp.xml");
    assert.equal(plan.facts.hasWrite, true);
    assert.equal(plan.facts.activation, "second-person");
    assert.match(plan.facts.activationReasons.join(), /写操作/);
    assert.equal(plan.facts.mcpEligible, false);
    assert.match(plan.facts.mcpIneligibleReasons.join(), /write/);
  });

  it("环境不满足时同样拒绝：沙箱未验证的脚本、未启用的大模型", () => {
    assert.deepEqual(issuesOf(catchError(() => compile("11-script-format.dsp.xml", { sandboxVerified: false }))).map((issue) => issue.rule), ["SCRIPT_SANDBOX"]);
    assert.deepEqual(issuesOf(catchError(() => compile("06-analysis-insight.dsp.xml", { llmAvailable: false }))).map((issue) => issue.rule), ["LLM_AVAILABLE"]);
  });

  it("多条问题时：错误指向第一处，提示里再带三条，detail.issues 带全部", () => {
    const error = protocolErrors([
      { code: "SEMANTIC", message: "问题一", hint: "改法一", path: "a" },
      { code: "SQL", message: "问题二", path: "b" },
      { code: "EXPR", message: "问题三", path: "c" },
      { code: "EXPR", message: "问题四", path: "d" },
      { code: "EXPR", message: "问题五", path: "e" },
    ]);
    assert.equal(error.message, "协议有 5 处问题，第一处：问题一");
    assert.equal(error.hint, "改法一；另有：b：问题二；c：问题三；d：问题四");
    assert.equal(error.path, "a");
    assert.equal((detailOf(error).issues as unknown[]).length, 5);
  });
});

describe("编译：样例 01 的计划", () => {
  const plan = compile("01-json-api.dsp.xml");

  it("入参、输出、触发方式、运行策略与验收用例", () => {
    assert.deepEqual(plan.inputs, [
      { name: "months", type: "integer", required: false, multiple: false, label: "统计月数", defaultValue: "12", range: "1,24" },
      { name: "region", type: "enum", required: false, multiple: false, label: "大区", source: "d.region.code" },
    ]);
    assert.deepEqual(plan.outputs, [{ name: "items", from: "summary", as: "inline" }]);
    assert.deepEqual(plan.expose, [
      { kind: "api", method: "GET", path: "/v1/sales/region-summary", auth: "sso", rate: { count: 120, windowMs: 60_000 } },
      { kind: "mcp", tool: "sales_region_summary", description: "各大区销售汇总、同比与目标达成率" },
    ]);
    assert.deepEqual(plan.policies, {
      timeoutMs: 60_000, maxRows: 10_000, maxDbCalls: 8, maxHttpCalls: 16, maxNodes: 40, maxConcurrency: 8,
      masking: "inherit", onSemanticChange: "flag", tz: "Asia/Shanghai",
    });
    assert.deepEqual(plan.tests.map((testCase) => [testCase.name, testCase.label, testCase.with, testCase.expects]), [
      ["default-inputs", "默认入参：每个大区一行，达成率在 0 到 10 之间", [], [
        { from: "summary", rowsMin: 1, rowsMax: 20 },
        { from: "summary", field: "attainment", between: [0, 10] },
      ]],
      ["east-6-months", "只看一个大区、近 6 个月：只有一行", [{ name: "region", value: "east" }, { name: "months", value: "6" }], [
        { from: "summary", rowsMin: 1, rowsMax: 1 },
        { from: "summary", field: "region_code", equals: "east" },
      ]],
    ]);
    assert.deepEqual(plan.facts, {
      risk: "internal", usesScript: false, usesSecretCred: false, usesCallerCred: false, usesLlm: false, hasWrite: false, anonymous: false,
      dependsOnCaller: false, nondeterministic: false, mcpEligible: true, mcpIneligibleReasons: [], activation: "self", activationReasons: [], warnings: [],
    });
  });

  it("sql 步骤：方言、数据源、行数上限、引用的表与列，以及渲染函数", () => {
    const monthly = step(plan, "monthly");
    assert.deepEqual([monthly.tool, monthly.from, monthly.timeoutMs, monthly.retry, monthly.retryOn, monthly.onError, monthly.fallback], ["sql", [], 30_000, 0, [], "abort", undefined]);
    const body = monthly.body;
    assert.equal(body.kind, "sql");
    if (body.kind !== "sql") return;
    assert.equal(body.dialect, "hive");
    assert.equal(body.datasource, "dw_sales");
    assert.equal(body.maxRows, 10_000);
    assert.equal(body.onTruncate, "error");
    // 同一数据源的两张表关联并成一条 SQL（决策 D02）：一张表变成两张
    assert.deepEqual(body.tables, ["dws_sales_region_monthly", "dim_sales_target"]);
    assert.deepEqual(body.columns, { dws_sales_region_monthly: ["region_code", "month", "sales_amt"], dim_sales_target: ["target_amt", "region_code", "year"] });

    const scope = (inputs: Record<string, unknown>): Record<string, unknown> => ({ inputs, ctx: { tz: "Asia/Shanghai" } });
    const plain = String(body.renderSql(scope({ months: 12 })));
    assert.ok(!plain.includes("{{"), "渲染后不留模板标记");
    assert.match(plain, /current_date,\s*-12\)/, "整数入参渲染成数字");
    assert.ok(!plain.includes("region_code = '"), "没给大区时条件块不出现");
    assert.match(String(body.renderSql(scope({ months: 12, region: "east" }))), /AND m\.region_code = 'east'/, "字符串入参渲染成加引号的字面量");
    assert.match(String(body.renderSql(scope({ months: 12, region: "e'ast OR 1=1 --" }))), /region_code = 'e''ast OR 1=1 --'/, "单引号写成两个，不会被拼开");
    // 入参的值写不成字面量时，渲染函数抛 SQL 错误，带步骤与位置
    for (const [inputs, pattern] of [
      [{ months: "12; DROP TABLE x" }, /不是整数/],
      [{ months: 12.5 }, /不是整数/],
      [{ region: "a\\b" }, /控制字符或反斜杠/],
      [{ region: "x".repeat(2001) }, /过长/],
    ] as const) {
      const error = catchError(() => body.renderSql(scope(inputs)));
      assert.ok(error instanceof DspError, "应是 DspError");
      assert.equal(error.code, "SQL");
      assert.equal(error.stepId, "monthly");
      assert.match(error.message, pattern);
      assert.equal(error.path, "flow/step[@id='monthly']/sql");
    }
  });

  it("formula 步骤：算子保留声明形式，行内表达式是编译好的函数", () => {
    const body = step(plan, "summary").body;
    assert.equal(body.kind, "formula");
    if (body.kind !== "formula") return;
    // 同源关联并进 SQL 之后（决策 D02），formula 里没有 join，直接聚合
    assert.deepEqual(body.ops[0], {
      op: "aggregate", by: ["region_code"], columns: [
        { func: "sum", field: "sales_amt", as: "amount" },
        { func: "max", field: "target_amt", as: "target" },
        { func: "last", field: "yoy", as: "yoy", orderBy: [{ field: "month", desc: false }] },
      ],
    });
    const derive = body.ops[1];
    assert.equal(derive?.op, "derive");
    if (derive?.op !== "derive" || derive.expr === undefined) return;
    assert.equal(derive.name, "attainment");
    // 达成率 = 销售额 ÷（年度目标 × 月数 ÷ 12）：看 6 个月时目标折半，达成率翻倍
    assert.deepEqual(derive.expr({ amount: Decimal.from(100), target: Decimal.from(50), inputs: { months: 12 } }), Decimal.from(2));
    assert.deepEqual(derive.expr({ amount: Decimal.from(100), target: Decimal.from(50), inputs: { months: Decimal.from(6) } }), Decimal.from(4));
    assert.deepEqual(body.ops[2], { op: "sort", by: [{ field: "amount", desc: true, direction: "desc" }] });
  });

  it("计划序列化后结构不变（函数写成占位）", () => {
    const serialized = JSON.parse(serialize(plan)) as { nodes: unknown[]; stepIndex: Record<string, unknown> };
    assert.equal(serialized.nodes.length, 2);
    assert.equal(Object.keys(serialized.stepIndex).length, 2);
  });
});

describe("编译：各工具的正文", () => {
  it("http：地址、请求参数、请求头都是模板，运行时拼成请求；地址里的取值做 URL 编码", () => {
    const crm = compile("05-api-call-cookie-passthrough.dsp.xml");
    const tickets = step(crm, "tickets");
    assert.equal(tickets.timeoutMs, 8_000);
    assert.equal(tickets.retry, 2);
    assert.deepEqual(tickets.retryOn, ["timeout", "5xx"]);
    const body = tickets.body;
    assert.equal(body.kind, "http");
    if (body.kind !== "http") return;
    assert.deepEqual(body.auth, { cred: "caller:cookie" });
    assert.equal(body.effect, "read");
    assert.deepEqual(tickets.outs, [{ name: "out", type: "json", fields: "data:array" }]);
    assert.deepEqual(render(crm, "tickets", { inputs: { region: "east" }, ctx: { requestId: "req-1" } }), {
      method: "GET",
      url: "https://crm.internal.example.com/api/v1/tickets?region=east",
      headers: { "X-Request-Id": "req-1" },
      effect: "read",
    });
    // 没给值（空串）的请求参数不带
    assert.ok(!render(crm, "tickets", { inputs: { region: "" }, ctx: { requestId: "r" } }).url.includes("region="));
    // 循环里的请求：当前项的字段做 URL 编码
    const flow = compile("08-control-flow.dsp.xml");
    assert.equal(render(flow, "note", { item: { region_code: "a b&c" } }).url, "https://wiki.internal.example.com/api/notes?region=a+b%26c");
    const note = step(flow, "note").body;
    assert.ok(note.kind === "http" && note.auth?.cred === "secret:WIKI_TOKEN");
    assert.equal(step(flow, "note").onError, "skip");
    // 分页：页码是表达式算出来的整数，请求体是模板
    const req = render(compile("08-control-flow.dsp.xml"), "note", { item: { region_code: "华 东" } });
    assert.ok(req.url.endsWith("?region=%E5%8D%8E+%E4%B8%9C"), req.url);
  });

  it("render：文本目标只带模板原文，图表的模板编译成文本", () => {
    const report = compile("03-report-md-html-pdf.dsp.xml");
    const md = step(report, "report").body;
    assert.equal(md.kind, "render");
    if (md.kind !== "render") return;
    assert.equal(md.to, "md");
    assert.ok(md.template?.includes("# 各大区销售汇总"));
    assert.equal(md.renderTemplate, undefined, "文本目标交给文本渲染工具按装配时的版式编译");
    assert.deepEqual(step(report, "report").outs, [{ name: "out", type: "text", media: "text/markdown" }]);
    assert.deepEqual(step(report, "page").ins, [{ name: "doc", from: "report" }]);
    const html = step(report, "page").body;
    assert.ok(html.kind === "render" && html.renderTemplate === undefined && html.template?.includes("layout") === true);
    const chart = compile("04-chart-png.dsp.xml");
    const trend = step(chart, "chart").body;
    assert.equal(trend.kind, "render");
    if (trend.kind !== "render" || trend.renderTemplate === undefined) return;
    assert.deepEqual(trend.options, { width: "1280", height: "640" });
    const rows = [
      { region_code: "east", month: "2026-11", sales_amt: Decimal.from(10) },
      { region_code: "east", month: "2026-12", sales_amt: Decimal.from(20) },
      { region_code: "west", month: "2026-11", sales_amt: Decimal.from(5) },
    ];
    const option = JSON.parse(String(trend.renderTemplate({ monthly: rows }))) as { xAxis: { data: string[] }; series: Array<{ name: string; data: Array<number | null> }> };
    assert.deepEqual(option.xAxis.data, ["2026-11", "2026-12"]);
    assert.deepEqual(option.series, [{ name: "east", type: "line", data: [10, 20] }, { name: "west", type: "line", data: [5, null] }]);
  });

  it("protocol：调用标识原样保留；整段是一个 {{ }} 的实参取表达式的值（数字还是数字）", () => {
    const base = step(compile("03-report-md-html-pdf.dsp.xml"), "base");
    const body = base.body;
    assert.equal(body.kind, "protocol");
    if (body.kind !== "protocol") return;
    assert.deepEqual(body.call, { id: "sales.region.summary", alias: "stable" });
    assert.deepEqual(base.outs, [{ name: "items" }]);
    assert.deepEqual(body.renderArgs({ inputs: { months: 6 } }), { months: 6 });
    assert.deepEqual(body.renderArgs({ inputs: { months: Decimal.from(6) } }), { months: Decimal.from(6) });
    assert.deepEqual(base.timeoutMs, 40_000);
  });

  it("llm：提示词是编译好的模板，表格以行数组出现", () => {
    const insight = step(compile("06-analysis-insight.dsp.xml"), "insight").body;
    assert.equal(insight.kind, "llm");
    if (insight.kind !== "llm") return;
    assert.equal(insight.model, "sonnet");
    assert.equal(insight.maxTokens, 600);
    const rows = [{ region_code: "east", month: "2026-11", sales_amt: Decimal.from(10), z: Decimal.from("3.5") }];
    const prompt = String(insight.renderPrompt({ anomalies: rows, inputs: { months: 6 } }));
    assert.match(prompt, /近 6 个月/);
    assert.match(prompt, /east/);
  });

  it("expr：表达式编译成函数；script：代码与能力原样保留", () => {
    const doc = loadSample("01-json-api.dsp.xml", `<?xml version="1.0" encoding="UTF-8"?>
<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs><param name="n" type="integer" default="2"/></inputs>
  <flow>
    <step id="s" tool="sql" datasource="dw_sales"><sql>SELECT region_code FROM dws_sales_region_monthly</sql></step>
    <step id="x" tool="expr" from="s"><expr><![CDATA[ { n: inputs.n, rows: len(s), first: s[0].region_code } ]]></expr></step>
  </flow>
  <outputs><output name="out" from="x"/></outputs>
</protocol>
`);
    const body = step(compileProtocol(doc, sampleEnv()), "x").body;
    assert.equal(body.kind, "expr");
    if (body.kind !== "expr") return;
    assert.deepEqual(body.expr({ inputs: { n: 2 }, s: [{ region_code: "east" }, { region_code: "west" }] }), { n: 2, rows: Decimal.from(2), first: "east" });
    const script = step(compile("11-script-format.dsp.xml"), "index").body;
    assert.ok(script.kind === "script" && script.lang === "javascript" && script.code.includes("export default") && script.capabilities.join(",") === "compute");
  });
});

describe("编译：编排", () => {
  const flow = compile("08-control-flow.dsp.xml");

  it("choose、parallel、forEach 编译成带函数的节点", () => {
    assert.deepEqual(flow.nodes.map((node) => node.kind), ["choose", "parallel", "forEach", "step"]);
    const choose = flow.nodes[0];
    if (choose?.kind !== "choose") return assert.fail("第一个节点应是 choose");
    assert.equal(choose.branches.length, 1);
    assert.equal(choose.branches[0]?.body[0]?.kind, "step");
    assert.equal(choose.branches[0]?.test({ inputs: { months: 18 } }), true);
    assert.equal(choose.branches[0]?.test({ inputs: { months: 12 } }), false);
    assert.equal(choose.otherwise?.length, 1);
    const parallel = flow.nodes[1];
    if (parallel?.kind !== "parallel") return assert.fail("第二个节点应是 parallel");
    assert.deepEqual(parallel.branches.map((branch) => branch.name), ["byRegion", "byChannel"]);
    const forEach = flow.nodes[2];
    if (forEach?.kind !== "forEach") return assert.fail("第三个节点应是 forEach");
    assert.equal(forEach.maxIterations, 50);
    assert.equal(forEach.concurrency, 4);
    const rows = [{ region_code: "east" }, { region_code: "west" }];
    assert.deepEqual(forEach.over({ byRegion: rows }), rows);
    // 互斥分支里的同名步骤只留第一个；全部步骤都在索引里
    assert.deepEqual(Object.keys(flow.stepIndex), ["series", "byRegion", "byChannel", "note", "notes"]);
    assert.deepEqual(Object.keys(indexSteps(flow.nodes)), Object.keys(flow.stepIndex));
  });

  it("repeat：until 在循环体之后求值，能看到循环体内的步骤与 i", () => {
    const doc = loadSample("01-json-api.dsp.xml", `<?xml version="1.0" encoding="UTF-8"?>
<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs/>
  <flow>
    <repeat maxIterations="5">
      <until><![CDATA[ page.hasMore == false ]]></until>
      <step id="page" tool="expr"><expr><![CDATA[ { hasMore: i < 2 } ]]></expr></step>
    </repeat>
  </flow>
  <outputs><output name="out" from="page"/></outputs>
</protocol>
`);
    const plan = compileProtocol(doc, sampleEnv());
    const repeat = plan.nodes[0];
    if (repeat?.kind !== "repeat") return assert.fail("第一个节点应是 repeat");
    assert.equal(repeat.maxIterations, 5);
    assert.equal(repeat.until({ page: { hasMore: false }, i: 2 }), true);
    assert.equal(repeat.until({ page: { hasMore: true }, i: 0 }), false);
    assert.equal(repeat.body[0]?.kind, "step");
  });
});

describe("协议事实", () => {
  const facts = (file: string, over: Env = {}) => computeFacts(loadSample(file), sampleEnv(over));

  it("图表作为响应体原样返回：不能注册为 MCP 工具", () => {
    const chart = facts("04-chart-png.dsp.xml");
    assert.equal(chart.mcpEligible, false);
    assert.deepEqual(chart.mcpIneligibleReasons, ['输出 "chart" 是 content（作为响应体原样返回），MCP 只接收 inline 与 download']);
    assert.equal(chart.activation, "self");
  });

  it("透传调用者凭据：须第二人激活，结果依赖调用者身份，不缓存", () => {
    const crm = facts("05-api-call-cookie-passthrough.dsp.xml");
    assert.equal(crm.usesCallerCred, true);
    assert.equal(crm.dependsOnCaller, true);
    assert.equal(crm.activation, "second-person");
    assert.deepEqual(crm.activationReasons, ["含调用者凭据（Cookie 透传）"]);
    assert.equal(crm.mcpEligible, false);
  });

  it("匿名接口、含大模型、含密钥凭据、含脚本各须第二人激活", () => {
    const anonymous = loadSample("05-api-call-cookie-passthrough.dsp.xml", sample("05-api-call-cookie-passthrough.dsp.xml").replace('path="/v1/crm/region-tickets"', 'path="/v1/crm/region-tickets" auth="none"'));
    const low: Env = { datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "low" }]]), anonymousAllowed: true };
    const anon = computeFacts(anonymous, sampleEnv(low));
    assert.equal(anon.anonymous, true);
    assert.ok(anon.activationReasons.includes("含匿名接口"));
    assert.deepEqual(facts("06-analysis-insight.dsp.xml").activationReasons, ["含大模型"]);
    assert.ok(facts("08-control-flow.dsp.xml").activationReasons.includes("含密钥凭据"));
    assert.deepEqual(facts("11-script-format.dsp.xml").activationReasons, ["含脚本"]);
    assert.deepEqual(facts("07-schedule-push.dsp.xml").activationReasons, ["含密钥凭据"]);
    assert.deepEqual(facts("01-json-api.dsp.xml").activationReasons, []);
  });

  it("数据源被标记为强制评审：须第二人激活", () => {
    const forced = facts("01-json-api.dsp.xml", { datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "internal", forceReview: true }]]) });
    assert.equal(forced.activation, "second-person");
    assert.deepEqual(forced.activationReasons, ['数据源 "dw_sales" 被标记为强制评审']);
  });

  it("密级：取数据源默认密级与 meta.risk 里更高的；秘密级不影响谁能激活", () => {
    const secret = facts("01-json-api.dsp.xml", { datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "secret" }]]) });
    assert.equal(secret.risk, "secret");
    assert.equal(secret.activation, "self");
    const confidential = facts("01-json-api.dsp.xml", { datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "confidential" }]]) });
    assert.equal(confidential.risk, "confidential");
    assert.equal(confidential.activation, "second-person");
  });

  it("引用了 ctx.caller、ctx.now、ctx.requestId 的协议：依赖调用者身份，或者结果不确定", () => {
    const doc = (expr: string): ProtocolDoc => loadSample("01-json-api.dsp.xml", `<?xml version="1.0" encoding="UTF-8"?>
<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs/>
  <flow>
    <step id="x" tool="expr"><expr><![CDATA[ ${expr} ]]></expr></step>
  </flow>
  <outputs><output name="out" from="x"/></outputs>
</protocol>
`);
    const plain = computeFacts(doc("{ a: 1 }"), sampleEnv());
    assert.equal(plain.dependsOnCaller, false);
    assert.equal(plain.nondeterministic, false);
    const caller = computeFacts(doc("{ who: ctx.caller.id }"), sampleEnv());
    assert.equal(caller.dependsOnCaller, true);
    assert.equal(caller.nondeterministic, false);
    assert.equal(computeFacts(doc("{ at: ctx.now }"), sampleEnv()).nondeterministic, true);
    assert.equal(computeFacts(doc("{ id: ctx.requestId }"), sampleEnv()).nondeterministic, true);
    // 相对时间（periodStart、periodEnd）只在跨期时才变：可以缓存，由网关把当天放进缓存键；直接引用 ctx.now 仍然不缓存
    assert.equal(plain.relativePeriod, undefined);
    assert.equal(computeFacts(doc('{ from: dateFormat(periodStart("month", 6), "YYYY-MM") }'), sampleEnv()).relativePeriod, true);
    assert.equal(computeFacts(doc('{ at: dateFormat(ctx.now, "YYYY-MM-DD") }'), sampleEnv()).relativePeriod, undefined);
    const query = loadProtocol(`<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs><param name="months" type="integer" default="12"/></inputs>
  <flow>
    <step id="s" tool="sql" datasource="dw_sales" maxRows="1000">
      <query>
        <from table="dws_sales_region_monthly"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
      </query>
    </step>
  </flow>
  <outputs><output name="items" from="s"/></outputs>
</protocol>
`).doc;
    assert.ok(query !== undefined);
    assert.equal(computeFacts(query, sampleEnv()).relativePeriod, true, "<query> 的 <range> 转写后也是 periodStart、periodEnd");
    assert.deepEqual(expressionSources(doc("{ at: ctx.now }")), ["{ at: ctx.now }"]);
    assert.deepEqual(credentialRefs(loadSample("07-schedule-push.dsp.xml")), ["secret:SALES_REPORT_BOT"]);
  });

  it("配了缓存时长却缓存不了的：告警说出来，判断与网关算缓存键的一致", () => {
    const xmlOf = (flow: string, outputs: string, policies: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs/>
  <flow>
${flow}
  </flow>
  <outputs>${outputs}</outputs>
${policies}
</protocol>
`;
    const step = (expr: string): string => `    <step id="x" tool="expr"><expr><![CDATA[ ${expr} ]]></expr></step>`;
    const plain = '<output name="out" from="x"/>';
    const cache = '  <policies cacheTtl="5m"/>';
    const factsOf = (flow: string, outputs: string, policies: string): ProtocolFacts => {
      const doc = loadProtocol(xmlOf(flow, outputs, policies)).doc;
      assert.ok(doc !== undefined);
      return computeFacts(doc, sampleEnv());
    };
    assert.deepEqual(factsOf(step("{ a: 1 }"), plain, "").warnings, [], "没配缓存：没有告警");
    const clock = factsOf(step("{ at: ctx.now }"), plain, cache);
    assert.deepEqual(clock.warnings.map((item) => [item.code, ruleOf(item), item.path]), [["SEMANTIC", "CACHE_INEFFECTIVE", "policies"]]);
    assert.match(clock.warnings[0]?.message ?? "", /ctx.now/);
    assert.match(clock.warnings[0]?.hint ?? "", /periodStart/);
    assert.match(factsOf(step("{ id: ctx.requestId }"), plain, cache).warnings[0]?.message ?? "", /ctx.requestId/);
    // 相对时间只在跨期时才变：可以缓存（网关把当天放进缓存键），不告警
    const relative = factsOf(step('{ from: dateFormat(periodStart("year", 1, 0, false), "YYYY") }'), plain, cache);
    assert.deepEqual(relative.warnings, []);
    assert.equal(relative.nondeterministic, false);
    assert.equal(relative.relativePeriod, true);
    assert.match(factsOf(step("{ who: ctx.caller.id }"), plain, cache).warnings[0]?.message ?? "", /依赖调用者身份/);
    assert.match(factsOf(step("{ a: 1 }"), '<output name="out" from="x" as="download"/>', cache).warnings[0]?.message ?? "", /下载类输出/);
    // 告警随计划交给控制台：compileXml 给出的告警以计划里的事实为准
    return compileXml(xmlOf(step("{ at: ctx.now }"), plain, cache), sampleEnv()).then((result) => {
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.warnings.map((item) => ruleOf(item)), ["CACHE_INEFFECTIVE"]);
    });
  });

  it("运行策略：协议声明的原样带上，没声明的取默认值", () => {
    assert.deepEqual(resolvePolicies(loadSample("01-json-api.dsp.xml")), {
      timeoutMs: 60_000, maxRows: 10_000, maxDbCalls: 8, maxHttpCalls: 16, maxNodes: 40, maxConcurrency: 8,
      masking: "inherit", onSemanticChange: "flag", tz: "Asia/Shanghai",
    });
    const tight = loadSample("01-json-api.dsp.xml", sample("01-json-api.dsp.xml").replace("  <expose>", '  <policies timeout="20s" maxRows="500" tz="Asia/Chongqing" cacheTtl="5m"/>\n\n  <expose>'));
    const resolved = resolvePolicies(tight);
    assert.equal(resolved.timeoutMs, 20_000);
    assert.equal(resolved.maxRows, 500);
    assert.equal(resolved.tz, "Asia/Chongqing");
    assert.equal(resolved.cacheTtlMs, 300_000);
  });
});

/** 一份只有 flow 片段的小协议：入参 months 与 step 同名，数据源 dw_sales。 */
const tiny = (flow: string): ProtocolDoc => loadSample("01-json-api.dsp.xml", `<?xml version="1.0" encoding="UTF-8"?>
<protocol xmlns="urn:dsp:protocol:2" id="a.b">
  <meta name="t"/>
  <inputs><param name="months" type="integer" default="12"/></inputs>
  <flow>
${flow}
  </flow>
  <outputs><output name="out" from="x"/></outputs>
</protocol>
`);

describe("编译失败时的错误", () => {
  const broken = (from: string, to: string): unknown => catchError(() => compileProtocol(loadSample("01-json-api.dsp.xml", sample("01-json-api.dsp.xml").replace(from, to)), sampleEnv()));

  it("表达式引用了作用域外的名字：EXPR，位置指向那个算子，提示把步骤写进 from", () => {
    const doc = (expr: string): ProtocolDoc => tiny(`<step id="x" tool="expr"><expr><![CDATA[ ${expr} ]]></expr></step>`);
    const error = catchError(() => compileProtocol(doc("{ a: nope }"), sampleEnv()));
    const issues = issuesOf(error);
    assert.deepEqual(issues.map((issue) => [issue.code, issue.rule, issue.path]), [["EXPR", "EXPR_COMPILE", "flow/step[@id='x']/expr"]]);
    assert.match(issues[0]?.message ?? "", /出错/);
    assert.ok(String((error as DspError).hint).includes("from"));
    // formula 的行内表达式能引用当前行的列名，列名要到运行时才知道，所以不核对名字
    assert.ok(compileProtocol(loadSample("01-json-api.dsp.xml", sample("01-json-api.dsp.xml").replace("amount / target * 12 / inputs.months", "amount / total / 12")), sampleEnv()));
  });

  it("引用了没声明的入参：SEMANTIC，INPUT_REF，SQL、表达式、模板里都查", () => {
    assert.deepEqual(issuesOf(broken("amount / target * 12 / inputs.months", "amount / target * inputs.month / 12")).map((issue) => [issue.code, issue.rule, issue.path, issue.message]), [
      ["SEMANTIC", "INPUT_REF", "flow/step[@id='summary']/derive[1]", '引用了不存在的入参 "month"（inputs.month）'],
    ]);
    assert.deepEqual(issuesOf(broken("{{ inputs.months }}", "{{ inputs.years }}")).map((issue) => [issue.code, issue.rule, issue.path]), [["SEMANTIC", "INPUT_REF", "flow/step[@id='monthly']/sql"]]);
    const rendered = tiny('<step id="x" tool="render" to="md"><template><![CDATA[ 近 {{ inputs.month }} 个月 ]]></template></step>');
    assert.deepEqual(issuesOf(catchError(() => compileProtocol(rendered, sampleEnv()))).map((issue) => [issue.code, issue.rule, issue.path]), [["SEMANTIC", "INPUT_REF", "flow/step[@id='x']"]]);
  });

  it("SQL 里用了 :参数 或写成多条语句：SQL，位置指向 sql 元素", () => {
    assert.deepEqual(issuesOf(broken("-{{ inputs.months }})", "-:months")).map((issue) => [issue.code, issue.rule, issue.path]), [["SQL", "SQL_TEMPLATE", "flow/step[@id='monthly']/sql"]]);
    assert.deepEqual(issuesOf(broken("GROUP  BY m.region_code, m.month", "GROUP BY m.region_code, m.month; SELECT 1")).map((issue) => [issue.code, issue.rule]), [["SQL", "SQL_TEMPLATE"]]);
    // SQL 里引用了没写进 from 的步骤
    assert.deepEqual(issuesOf(broken("{{ inputs.months }}", "{{ summary }}")).map((issue) => [issue.code, issue.rule]), [["EXPR", "EXPR_COMPILE"]]);
  });

  it("引用问题照旧先报：from 指向不存在的步骤", () => {
    const issues = issuesOf(broken('<step id="summary" tool="formula" from="monthly"', '<step id="summary" tool="formula" from="nope"'));
    assert.ok(issues.some((issue) => issue.rule === "REF_DANGLING"), JSON.stringify(issues));
  });

  it("validateAll 与编译看到的是同一批问题", () => {
    // 含写操作的 10 号样例现在编译通过（决策 D132）；用一个真的坏协议对照
    const doc = loadSample("10-paged-pull-and-writeback.dsp.xml");
    assert.equal(validateAll(doc, sampleEnv()).ok, true, "写操作不再编译报错");
    const broken = loadProtocol(sample("10-paged-pull-and-writeback.dsp.xml").replace('method="POST" url="https://erp.internal.example.com/api/reports" effect="write"', 'method="POST" url="https://erp.internal.example.com/api/reports"')).doc;
    assert.ok(broken !== undefined);
    const report = validateAll(broken, sampleEnv());
    assert.equal(report.ok, false);
    assert.deepEqual(report.errors.map((issue) => detailOf(issue).rule), ["HTTP_EFFECT"]);
    assert.equal(catchError(() => compileProtocol(broken, sampleEnv())) instanceof DspError, true);
    assert.equal(validateAll(loadSample("01-json-api.dsp.xml"), sampleEnv()).ok, true);
  });
});

describe("编译：formula 的窗口函数", () => {
  const withOps = (ops: string): Plan => {
    const xml = sample("01-json-api.dsp.xml").replace(/<step id="summary"[\s\S]*?<\/step>/, `<step id="summary" tool="formula" from="monthly">${ops}</step>`);
    return compileProtocol(loadSample("01-json-api.dsp.xml", xml), sampleEnv());
  };
  const deriveOps = (plan: Plan): Array<[string, string | undefined, boolean]> => {
    const body = step(plan, "summary").body as { kind: "formula"; ops: Array<{ op: string; name: string; func?: string; expr?: unknown }> };
    return body.ops.filter((op) => op.op === "derive").map((op) => [op.name, op.func, op.expr === undefined]);
  };

  it("rank、denseRank、rowNumber 不写表达式也能编译；lag、share 留空时编译通过，缺表达式由工具层在运行期报", () => {
    const plan = withOps('<derive name="rnk" func="rank" orderBy="sales_amt desc"/><derive name="dr" func="denseRank" orderBy="sales_amt"/><derive name="n" func="rowNumber"/><derive name="prev" func="lag" orderBy="month" offset="1"/><derive name="sh" func="share"/>');
    assert.deepEqual(deriveOps(plan), [["rnk", "rank", true], ["dr", "denseRank", true], ["n", "rowNumber", true], ["prev", "lag", true], ["sh", "share", true]]);
  });

  it("普通派生列仍然必须给表达式", () => {
    const error = catchError(() => withOps('<derive name="x"></derive>'));
    assert.match(issuesOf(error).map((issue) => issue.message).join("\n"), /空表达式/);
  });
});
