// 样例回归：协议设计/examples 的 12 个样例（夹具目录里是副本）全部通过加载、结构检查、引用解析、依赖图与语义规则。
// 例外按实际结果断言：10 号样例含 effect="write"，语义规则必须报错。
// 表达式与 SQL 渲染的检查不在本任务里（任务 1.5、1.6），08 号样例里 formula 关联两侧同源的告警也不在。

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  allSteps, BUILTIN_TOOLS, buildGraph, checkRules, checkStructure, computeFacts, detailOf, loadProtocol, resolveRefs, ruleOf, validateProtocol,
} from "../src/protocol/index.ts";
import type { CheckEnv, ProtocolDoc } from "../src/protocol/index.ts";
import type { Issue } from "../src/core/errors.ts";

const FIXTURES = new URL("./fixtures/protocols/", import.meta.url);
const files: string[] = readdirSync(FIXTURES).filter((name) => name.endsWith(".dsp.xml")).sort();
const sample = (file: string): string => readFileSync(new URL(file, FIXTURES), "utf8");

/** 样例里出站请求与定时推送用到的 4 个主机。 */
const HOSTS: ReadonlySet<string> = new Set([
  "crm.internal.example.com", "wiki.internal.example.com", "erp.internal.example.com", "im.example.com",
]);
/** 样例里引用的凭据。 */
const CREDS: readonly string[] = ["caller:cookie", "secret:WIKI_TOKEN", "secret:ERP_API_KEY", "secret:SALES_REPORT_BOT"];

/** 把 12 个样例用到的数据源、表、工具、渲染目标、凭据、主机都登记了的环境；各用例按需覆盖。 */
function sampleEnv(over: Partial<CheckEnv> = {}): CheckEnv {
  return {
    datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "internal" }]]),
    registeredTables: new Map<string, string[]>([
      ["dws_sales_region_monthly", ["region_code", "month", "sales_amt"]],
      ["dim_sales_target", ["region_code", "target_amt", "year"]],
      ["dwd_sales_di", ["region_code", "channel_code", "sale_date", "sales_amt", "customer_id"]],
    ]),
    tools: new Set(BUILTIN_TOOLS),
    renderTargets: new Set(["md", "html", "txt", "csv", "xlsx", "png", "pdf"]),
    credentialSources: new Set(CREDS),
    // 白名单只看主机：写操作请求本身在白名单内，由 HTTP_WRITE 另行拦下
    outboundAllow: (url) => HOSTS.has(url.host),
    sandboxVerified: true,
    llmAvailable: true,
    anonymousAllowed: false,
    ...over,
  };
}

function load(file: string): ProtocolDoc {
  const result = loadProtocol(sample(file));
  assert.deepEqual(result.errors, [], `${file}：${JSON.stringify(result.errors, null, 2)}`);
  return result.doc ?? assert.fail(`${file}：应有 doc`);
}

/** 每条问题都带路径与修复提示。 */
function wellFormed(issues: readonly Issue[], file: string): void {
  for (const issue of issues) {
    assert.ok((issue.path ?? "") !== "" && (issue.hint ?? "") !== "" && typeof issue.line === "number", `${file}：${JSON.stringify(issue)}`);
  }
}

describe("样例回归", () => {
  it("夹具目录里是 12 个样例", () => {
    assert.deepEqual(files, [
      "01-json-api.dsp.xml", "02-excel-export.dsp.xml", "03-report-md-html-pdf.dsp.xml", "04-chart-png.dsp.xml",
      "05-api-call-cookie-passthrough.dsp.xml", "06-analysis-insight.dsp.xml", "07-schedule-push.dsp.xml",
      "08-control-flow.dsp.xml", "09-file-input-match.dsp.xml", "10-paged-pull-and-writeback.dsp.xml", "11-script-format.dsp.xml",
      "12-declarative-query.dsp.xml",
    ]);
  });

  for (const file of files) {
    it(`${file}：加载、结构、引用、依赖图都没有问题；语义规则没有问题`, () => {
      const doc = load(file);
      wellFormed(checkStructure(doc), file);
      assert.deepEqual(checkStructure(doc), [], `${file}：结构`);
      const { issues } = resolveRefs(doc);
      wellFormed(issues, file);
      assert.deepEqual(issues, [], `${file}：引用`);
      const graph = buildGraph(doc);
      wellFormed(graph.issues, file);
      assert.deepEqual(graph.issues, [], `${file}：依赖图`);
      // 样例都是按被依赖的步骤在前写的：拓扑序就是声明顺序
      assert.deepEqual(graph.order, [...new Set(allSteps(doc).map((step) => step.id))], `${file}：拓扑序`);
      assert.ok(allSteps(doc).length >= 1, `${file}：至少有一步`);
      const { errors, warnings } = checkRules(doc, sampleEnv());
      wellFormed(errors, file);
      assert.deepEqual(errors, [], `${file}：语义规则`);
      // 12 号样例特意保留 formula 的同源关联（教 <query> + 关联的写法），D02 的告警正是它该有的一条
      if (file === "12-declarative-query.dsp.xml") {
        assert.deepEqual(warnings.map((warning) => ruleOf(warning)), ["SAME_SOURCE_JOIN"], `${file}：只应有同源关联告警`);
      } else {
        assert.deepEqual(warnings, [], `${file}：告警`);
      }
    });
  }

  it("10 号样例：回写外部系统，编译通过；事实标 hasWrite、须第二人激活、不能注册 MCP", () => {
    const doc = load("10-paged-pull-and-writeback.dsp.xml");
    const { errors, warnings } = checkRules(doc, sampleEnv());
    assert.deepEqual(warnings, []);
    assert.deepEqual(errors, [], JSON.stringify(errors, null, 2));
    const facts = computeFacts(doc, sampleEnv());
    assert.equal(facts.hasWrite, true);
    assert.equal(facts.activation, "second-person");
    assert.match(facts.activationReasons.join(), /写操作/);
    assert.equal(facts.mcpEligible, false);
    assert.equal(validateProtocol(doc, sampleEnv()).ok, true, "写操作不再编译报错（决策 D132）");
  });

  it("08 号样例：formula 关联两侧同源的告警不在本任务里，这里没有告警", () => {
    const doc = load("08-control-flow.dsp.xml");
    assert.deepEqual(checkRules(doc, sampleEnv()).warnings, []);
  });
});

describe("换一个环境", () => {
  const withRule = (file: string, rule: string, over: Partial<CheckEnv>): Issue[] =>
    checkRules(load(file), sampleEnv(over)).errors.filter((issue) => ruleOf(issue) === rule);

  it("沙箱未通过隔离验证：只有含脚本的 11 号样例不能激活，每个脚本步骤各报一条", () => {
    const over: Partial<CheckEnv> = { sandboxVerified: false };
    for (const file of files) {
      const found = withRule(file, "SCRIPT_SANDBOX", over);
      const scripts = allSteps(load(file)).filter((step) => step.body.kind === "script").map((step) => step.id);
      assert.deepEqual(found.map((issue) => issue.stepId), scripts, `${file}：${JSON.stringify(found)}`);
    }
    assert.ok(withRule("11-script-format.dsp.xml", "SCRIPT_SANDBOX", over).length >= 1);
  });

  it("平台未启用大模型：只有含大模型步骤的 06 号样例报 LLM_AVAILABLE", () => {
    const over: Partial<CheckEnv> = { llmAvailable: false };
    for (const file of files) {
      const found = withRule(file, "LLM_AVAILABLE", over);
      assert.equal(found.length, file.startsWith("06-") ? 1 : 0, `${file}：${JSON.stringify(found)}`);
    }
  });

  it("表没有登记时会报出来：规则确实看到了样例里的 SQL", () => {
    const over: Partial<CheckEnv> = {
      registeredTables: new Map<string, string[]>([["dws_sales_region_monthly", ["region_code", "month", "sales_amt"]], ["dwd_sales_di", ["region_code", "channel_code", "sale_date", "sales_amt", "customer_id"]]]),
    };
    const users = files.filter((file) => withRule(file, "SQL_TABLE_REGISTERED", over).length > 0);
    assert.deepEqual(users, ["01-json-api.dsp.xml", "05-api-call-cookie-passthrough.dsp.xml", "12-declarative-query.dsp.xml"], "用到了 dim_sales_target 的样例（手写 SQL 与 <query> 都能看到）");
    assert.ok(withRule("01-json-api.dsp.xml", "SQL_TABLE_REGISTERED", over).every((issue) => detailOf(issue).table === "dim_sales_target"));
    assert.ok(withRule("12-declarative-query.dsp.xml", "SQL_TABLE_REGISTERED", over).every((issue) => detailOf(issue).table === "dim_sales_target"));
  });

  it("数据源没有登记时，每个 sql 步骤各报一条", () => {
    const over: Partial<CheckEnv> = { datasources: new Map() };
    const found = withRule("01-json-api.dsp.xml", "DATASOURCE_REGISTERED", over);
    assert.equal(found.length, allSteps(load("01-json-api.dsp.xml")).filter((step) => step.tool === "sql").length);
  });

  it("05 号样例把接口改成匿名：使用调用者凭据的协议只能通过单点登录的接口触发", () => {
    const text = sample("05-api-call-cookie-passthrough.dsp.xml");
    const broken = text.replace('path="/v1/crm/region-tickets"', 'path="/v1/crm/region-tickets" auth="none"');
    assert.notEqual(broken, text);
    const result = loadProtocol(broken);
    const doc = result.doc ?? assert.fail("应有 doc");
    assert.deepEqual(result.errors, [], "形状仍然合法");
    const listed = (over: Partial<CheckEnv>): string[] => checkRules(doc, sampleEnv(over)).errors.map((issue) => ruleOf(issue) ?? "");
    assert.deepEqual(listed({}), ["CALLER_SSO", "ANONYMOUS"], "匿名访问默认关闭");
    // 数据源的默认密级是 internal，所以打开匿名访问后还有一条“匿名接口只允许低敏服务”
    assert.deepEqual(listed({ anonymousAllowed: true }), ["CALLER_SSO", "ANONYMOUS_RISK", "ANONYMOUS_CALLER"]);
  });
});

describe("改坏样例时检查要能发现", () => {
  it("关联的一侧改成不存在的步骤名：引用解析报 REF_DANGLING，语义规则把它并入", () => {
    const text = sample("12-declarative-query.dsp.xml");
    const broken = text.replace('left="monthly"', 'left="nope"');
    assert.notEqual(broken, text, '样例里应有 left="monthly"');
    const result = loadProtocol(broken);
    assert.ok(result.doc !== undefined);
    assert.deepEqual(result.errors, [], "形状仍然合法");
    const dangling = resolveRefs(result.doc).issues.filter((issue) => ruleOf(issue) === "REF_DANGLING");
    assert.equal(dangling.length, 1, JSON.stringify(dangling));
    assert.ok(dangling[0]?.message.startsWith("join 引用了不存在的步骤") && dangling[0]?.message.includes('"nope"'), dangling[0]?.message);
    assert.equal(dangling[0]?.path, "flow/step[@id='summary']/join[1]");
    assert.equal(checkRules(result.doc, sampleEnv()).errors.some((issue) => ruleOf(issue) === "REF_DANGLING"), true);
  });

  it("去掉 sql 步骤的 datasource：结构检查报 SQL_DATASOURCE_MISSING", () => {
    const text = sample("01-json-api.dsp.xml");
    const broken = text.replace(' datasource="dw_sales"', "");
    assert.notEqual(broken, text);
    const result = loadProtocol(broken);
    assert.ok(result.doc !== undefined);
    assert.deepEqual(result.errors, [], "形状仍然合法");
    const issues = checkStructure(result.doc);
    assert.deepEqual(issues.map((issue) => [issue.code, ruleOf(issue)]), [["SCHEMA", "SQL_DATASOURCE_MISSING"]]);
    assert.equal(validateProtocol(result.doc, sampleEnv()).ok, false);
  });
});
