// 语义规则测试：每条规则一个正例、一个负例，断言错误码、规则标识、路径与修复提示。
// 表达式与 SQL 渲染的规则不在这里（任务 1.5、1.6）。

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUILTIN_TOOLS, checkRules, detailOf, isRegisteredTable, loadProtocol, makeIssue, protocolRisk, ruleOf, validateProtocol,
} from "../src/protocol/index.ts";
import type { CheckEnv, ProtocolDoc, Rule } from "../src/protocol/index.ts";
import type { Issue } from "../src/core/errors.ts";

interface Parts { meta?: string; inputs?: string; flow?: string; outputs?: string; expose?: string; policies?: string }

/**
 * 一份最小协议：flow 里固定有一个 expr 步骤 base，默认输出它；各段按需替换。
 * 所有的元素都在第 1 行。
 */
function source({ meta = `<meta name="t"/>`, inputs = "", flow = "", outputs = `<output name="out" from="base"/>`, expose = "", policies = "" }: Parts): string {
  return (
    `<protocol xmlns="urn:dsp:protocol:2" id="a.b">${meta}<inputs>${inputs}</inputs>` +
    `<flow><step id="base" tool="expr"><expr>1</expr></step>${flow}</flow><outputs>${outputs}</outputs>${expose}${policies}</protocol>`
  );
}

/** 一份把下面用到的都登记了的环境；各用例按需覆盖。 */
function env(over: Partial<CheckEnv> = {}): CheckEnv {
  return {
    datasources: new Map([
      ["dw", { dialect: "hive", defaultRisk: "internal" }],
      ["vault", { dialect: "postgres", defaultRisk: "confidential" }],
    ]),
    registeredTables: new Map([["sales", ["id", "region_code"]], ["dw.targets", ["region_code", "target"]]]),
    tools: new Set([...BUILTIN_TOOLS, "net.fetch"]),
    renderTargets: new Set(["md", "html", "csv", "xlsx"]),
    credentialSources: new Set(["secret:ERP_API_KEY", "caller:cookie"]),
    // api.example.com 任意路径、任意 effect 都放行；crm.example.com 只放行只读请求的 /v2/ 前缀；其余主机一律拒绝
    outboundAllow: (url, effect) => url.host === "api.example.com" || (effect === "read" && url.host === "crm.example.com" && url.pathname.startsWith("/v2/")),
    sandboxVerified: true,
    llmAvailable: true,
    anonymousAllowed: false,
    ...over,
  };
}

function load(xml: string): ProtocolDoc {
  const result = loadProtocol(xml);
  assert.deepEqual(result.errors, [], `XML 形状应合法：${JSON.stringify(result.errors.map((issue) => issue.message))}`);
  return result.doc ?? assert.fail("应有 doc");
}

const SQL = (datasource = "dw", sql = "SELECT id FROM sales"): string => `<step id="s" tool="sql" datasource="${datasource}"><sql>${sql}</sql></step>`;
const HTTP = (request: string, cred?: string): string => `<step id="h" tool="http"><request ${request}/>${cred === undefined ? "" : `<auth cred="${cred}"/>`}</step>`;
const LLM = `<step id="l" tool="llm"><prompt>hi</prompt></step>`;
const SCRIPT = (lang = "javascript"): string => `<step id="c" tool="script"><out name="o"/><code lang="${lang}">return 1</code></step>`;
const RENDER = (to = "md", from = "base"): string => `<step id="r" tool="render" to="${to}" from="${from}"><template>x</template></step>`;
const API = (attrs: string): string => `<expose><api ${attrs}/></expose>`;
const SSO = API('path="/x" auth="sso"');
const MCP = `<expose><mcp tool="t"/></expose>`;
const CALLER = HTTP('method="GET" url="https://api.example.com/x" effect="read"', "caller:cookie");
// <expose> 里可以有多个触发方式，所以 api、mcp、schedule 都带序号
const REQUEST = "flow/step[@id='h']/request";
const AUTH = "flow/step[@id='h']/auth";
const API_PATH = "expose/api[1]";
const MCP_PATH = "expose/mcp[1]";
const SCHEDULE = "expose/schedule[1]";
const EVENT = "expose/event[1]";
const EVENT_ARG = "expose/event[1]/arg[1]";

function check(parts: Parts, over: Partial<CheckEnv> = {}): { errors: Issue[]; warnings: Issue[] } {
  return checkRules(load(source(parts)), env(over));
}

/** 恰好一条错误：错误码、规则、路径符合预期，且有修复提示；没有告警。 */
function one(parts: Parts, rule: string, path: string, over: Partial<CheckEnv> = {}): Issue {
  const { errors, warnings } = check(parts, over);
  assert.deepEqual(warnings, []);
  assert.equal(errors.length, 1, JSON.stringify(errors, null, 2));
  const issue = errors[0];
  assert.ok(issue !== undefined);
  assert.equal(issue.code, "SEMANTIC");
  assert.equal(ruleOf(issue), rule);
  assert.equal(issue.path, path);
  assert.equal(typeof issue.line, "number", "应有行号");
  assert.ok((issue.hint ?? "").length > 0, "应有修复提示");
  return issue;
}

function clean(parts: Parts, over: Partial<CheckEnv> = {}): void {
  const { errors, warnings } = check(parts, over);
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
}

/** 多条问题时的 [规则, 路径] 列表。 */
const listed = (issues: Issue[]): string[][] => issues.map((issue) => [ruleOf(issue) ?? "", issue.path ?? ""]);

describe("登记项", () => {
  it("TOOL_REGISTERED：内置工具总是已登记，插件工具要先登记", () => {
    clean({ flow: `<step id="p" tool="net.fetch"><out name="o"/></step>` });
    const issue = one({ flow: `<step id="p" tool="net.unknown"/>` }, "TOOL_REGISTERED", "flow/step[@id='p']");
    assert.ok(issue.message.includes("net.unknown") && (issue.hint ?? "").includes("内置工具"), issue.message);
    assert.deepEqual(BUILTIN_TOOLS, ["sql", "formula", "expr", "script", "http", "render", "llm", "protocol"]);
  });

  it("DATASOURCE_REGISTERED", () => {
    clean({ flow: SQL() });
    const issue = one({ flow: SQL("nope") }, "DATASOURCE_REGISTERED", "flow/step[@id='s']");
    assert.ok(issue.message.includes('"nope"'), issue.message);
  });

  it("SQL_TABLE_REGISTERED：SQL 里的表都已登记；CTE 名、子查询不算表", () => {
    clean({ flow: SQL("dw", "WITH t AS (SELECT id FROM sales) SELECT * FROM t JOIN dw.targets ON t.id = targets.region_code") });
    clean({ flow: SQL("dw", "SELECT * FROM SALES WHERE id IN (SELECT id FROM dw.TARGETS)") });
    const issue = one({ flow: SQL("dw", "SELECT * FROM shadow_table") }, "SQL_TABLE_REGISTERED", "flow/step[@id='s']/sql");
    assert.equal(detailOf(issue).table, "shadow_table");
    assert.ok(issue.message.includes('"s"') && (issue.hint ?? "").includes("CTE"), issue.message);
    const two = check({ flow: SQL("dw", "SELECT * FROM a JOIN b ON 1 = 1") }).errors;
    assert.deepEqual(two.map((item) => detailOf(item).table), ["a", "b"], "每张未登记的表各报一条");
  });

  it("RENDER_TARGET_REGISTERED", () => {
    clean({ flow: `${RENDER("md")}<step id="c" tool="render" to="csv" from="base"/>` });
    const issue = one({ flow: RENDER("docx") }, "RENDER_TARGET_REGISTERED", "flow/step[@id='r']");
    assert.ok(issue.message.includes("docx"), issue.message);
  });
});

describe("http", () => {
  it("HTTP_EFFECT：非 GET 请求必须声明 effect", () => {
    clean({ flow: HTTP('method="GET" url="https://api.example.com/x"') });
    clean({ flow: HTTP('method="POST" url="https://api.example.com/x" effect="read"') });
    one({ flow: HTTP('method="DELETE" url="https://api.example.com/x"') }, "HTTP_EFFECT", REQUEST);
  });

  it("effect=write 照常编译（写操作由第二人激活与运行时放行把关，决策 D132）", () => {
    clean({ flow: HTTP('method="POST" url="https://api.example.com/x" effect="write"') });
  });

  it("URL_LITERAL：协议与主机必须是字面量", () => {
    clean({ flow: HTTP('method="GET" url="https://api.example.com/v1/items/{{ inputs.id }}"') });
    one({ flow: HTTP('method="GET" url="{{ inputs.base }}/x"') }, "URL_LITERAL", REQUEST);
    one({ flow: HTTP('method="GET" url="https://{{ host }}/x"') }, "URL_LITERAL", REQUEST);
    one({ flow: HTTP('method="GET" url="api.example.com/x"') }, "URL_LITERAL", REQUEST);
  });

  it("URL_ALLOWED：地址要在出站白名单里；白名单判定出错按拒绝处理", () => {
    clean({ flow: HTTP('method="GET" url="https://api.example.com/v1/x"') });
    clean({ flow: HTTP('method="GET" url="https://crm.example.com/v2/x?q=1"') });
    const issue = one({ flow: HTTP('method="GET" url="https://evil.example.com/x"') }, "URL_ALLOWED", REQUEST);
    assert.equal(detailOf(issue).host, "evil.example.com");
    assert.equal(detailOf(issue).path, "/x");
    one({ flow: HTTP('method="GET" url="https://crm.example.com/v1/x"') }, "URL_ALLOWED", REQUEST);
    const broken: Partial<CheckEnv> = { outboundAllow: () => { throw new Error("目录不可用"); } };
    one({ flow: HTTP('method="GET" url="https://api.example.com/x"') }, "URL_ALLOWED", REQUEST, broken);
  });

  it("CRED_REGISTERED：凭据只写引用，且引用已登记；none 总是可以", () => {
    clean({ flow: HTTP('method="GET" url="https://api.example.com/x"', "secret:ERP_API_KEY") });
    clean({ flow: HTTP('method="GET" url="https://api.example.com/x"', "none") });
    const issue = one({ flow: HTTP('method="GET" url="https://api.example.com/x"', "secret:NOPE") }, "CRED_REGISTERED", AUTH);
    assert.ok(issue.message.includes("secret:NOPE"), issue.message);
    one({ expose: `<expose><schedule cron="0 7 * * 1"><deliver url="https://api.example.com/h" method="POST" cred="secret:NOPE"/></schedule></expose>` }, "CRED_REGISTERED", `${SCHEDULE}/deliver`);
  });
});

describe("定时推送", () => {
  const schedule = `<expose><schedule cron="0 7 * * 1"><arg name="months">3</arg><deliver url="https://api.example.com/h" method="POST" cred="secret:ERP_API_KEY"/></schedule></expose>`;

  it("SCHEDULE_ARG：定时触发的入参要在 <inputs> 里声明", () => {
    clean({ flow: SQL(), inputs: `<param name="months" type="integer"/>`, expose: schedule });
    const issue = one({ flow: SQL(), expose: schedule }, "SCHEDULE_ARG", `${SCHEDULE}/arg[1]`);
    assert.ok(issue.message.includes("months"), issue.message);
  });

  it("定时推送的地址也要在白名单里", () => {
    const bad = `<expose><schedule cron="0 7 * * 1"><deliver url="https://evil.example.com/h" method="POST" cred="none"/></schedule></expose>`;
    one({ expose: bad }, "URL_ALLOWED", `${SCHEDULE}/deliver`);
  });

  it("DELIVER_BODY：deliver 的 body 指向的输出存在", () => {
    const deliver = (body: string): string => `<expose><schedule cron="0 7 * * 1"><deliver url="https://api.example.com/h" method="POST" cred="none"${body === "" ? "" : ` body="${body}"`}/></schedule></expose>`;
    clean({ expose: deliver("") });
    clean({ expose: deliver("out") });
    const issue = one({ expose: deliver("nope") }, "DELIVER_BODY", `${SCHEDULE}/deliver`);
    assert.ok(issue.message.includes("nope") && (issue.hint ?? "").includes("outputs"), issue.message);
  });

  it("SCHEDULE_CRON：定时表达式按 cron 的写法逐段校验，错误信息说清是第几段、取值范围", () => {
    for (const cron of ["*/15 8-18 * * 1-5", "0 7 * * 1", "30 2 1,15 * *", "0 0 29 2 *", "15 30 8 * * *", "0 9 * * mon-fri,sun"]) {
      clean({ expose: `<expose><schedule cron="${cron}"/></expose>` });
    }
    const hour = one({ expose: `<expose><schedule cron="0 25 * * mon"/></expose>` }, "SCHEDULE_CRON", SCHEDULE);
    assert.ok(hour.message.includes("第 2 段") && hour.message.includes("0–23"), hour.message);
    one({ expose: `<expose><schedule cron="0 8 * * 8"/></expose>` }, "SCHEDULE_CRON", SCHEDULE);
    // 段数不对（四段、七段）在更早的词法检查里就报了（SCHEMA / ATTR_VALUE），走不到这条规则
    const shaped = loadProtocol(source({ expose: `<expose><schedule cron="0 8 * * * 1-7 2027"/></expose>` })).errors;
    assert.equal(shaped.length, 1);
    assert.equal(shaped[0]?.code, "SCHEMA");
    assert.equal(shaped[0]?.path, SCHEDULE);
    // 六段时最前面是秒：多写一段会被当成秒位，报出来的就是第 6 段
    assert.ok(one({ expose: `<expose><schedule cron="0 8 * * 1-7 2027"/></expose>` }, "SCHEDULE_CRON", SCHEDULE).message.includes("第 6 段"));
    one({ expose: `<expose><schedule cron="*/0 * * * *"/></expose>` }, "SCHEDULE_CRON", SCHEDULE);
    // 往后五年都没有触发时刻的表达式在调度时才会发现（nextFire 返回空），这里只管写法
    clean({ expose: `<expose><schedule cron="0 0 31 2 *"/></expose>` });
  });

  it("SCHEDULE_TZ / POLICY_TZ：时区要写 IANA 的名字", () => {
    clean({ expose: `<expose><schedule cron="0 8 * * *" tz="America/New_York"/></expose>` });
    const bad = one({ expose: `<expose><schedule cron="0 8 * * *" tz="Mars/Olympus"/></expose>` }, "SCHEDULE_TZ", SCHEDULE);
    assert.ok(bad.message.includes("Mars/Olympus") && (bad.hint ?? "").includes("Asia/Shanghai"), bad.message);
    const policy = one({ policies: `<policies tz="Beijing/Chaoyang"/>` }, "POLICY_TZ", "policies");
    assert.ok(policy.message.includes("Beijing/Chaoyang"), policy.message);
    clean({ policies: `<policies tz="Asia/Shanghai"/>` });
  });
});

describe("调用者凭据", () => {
  it("CALLER_READONLY：调用者凭据只能转发给只读请求", () => {
    clean({ flow: CALLER, expose: SSO });
    const issues = check({ flow: HTTP('method="POST" url="https://api.example.com/x"', "caller:cookie"), expose: SSO }).errors;
    assert.deepEqual(listed(issues), [["HTTP_EFFECT", REQUEST], ["CALLER_READONLY", AUTH]]);
  });

  it("CALLER_SSO：使用调用者凭据的协议只能通过单点登录的接口触发", () => {
    clean({ flow: CALLER, expose: SSO });
    const none = one({ flow: CALLER }, "CALLER_SSO", AUTH);
    assert.ok(none.message.includes("没有接口"), none.message);
    const issues = check({ flow: CALLER, expose: API('path="/x" auth="none"') }, { anonymousAllowed: true }).errors;
    assert.deepEqual(listed(issues), [["CALLER_SSO", API_PATH], ["ANONYMOUS_CALLER", API_PATH]]);
  });

  it("CALLER_SCHEDULE：使用调用者凭据的协议不能有定时触发", () => {
    one({ flow: CALLER, expose: `<expose><api path="/x" auth="sso"/><schedule cron="0 7 * * 1"/></expose>` }, "CALLER_SCHEDULE", SCHEDULE);
  });
});

describe("大模型与脚本", () => {
  it("LLM_RISK：协议密级为机密时不能用大模型", () => {
    clean({ flow: LLM, meta: `<meta name="t" risk="internal"/>` });
    const meta = one({ flow: LLM, meta: `<meta name="t" risk="confidential"/>` }, "LLM_RISK", "flow/step[@id='l']/prompt");
    assert.ok(meta.message.includes("机密"), meta.message);
    // 密级也可以来自数据源的默认密级
    one({ flow: `${SQL("vault")}${LLM}` }, "LLM_RISK", "flow/step[@id='l']/prompt");
  });

  it("LLM_AVAILABLE：平台未启用大模型时大模型步骤无法执行", () => {
    clean({ flow: LLM });
    one({ flow: LLM }, "LLM_AVAILABLE", "flow/step[@id='l']/prompt", { llmAvailable: false });
  });

  it("LLM_FLOW：大模型的输出只能流向 outputs 与 render 的模板", () => {
    const after = (step: string): Parts => ({ flow: `${LLM}${step}` });
    clean(after(RENDER("html", "l")));
    clean(after(`<step id="x" tool="expr"><expr>1</expr></step>`));
    one(after(`<step id="x" tool="expr" from="l"><expr>l</expr></step>`), "LLM_FLOW", "flow/step[@id='x']");
    one(after(`<step id="y" tool="sql" datasource="dw" from="l"><sql>SELECT 1</sql></step>`), "LLM_FLOW", "flow/step[@id='y']");
    const issues = check(after(`<step id="x" tool="formula" from="l"><filter>a &gt; 1</filter></step><step id="y" tool="render" to="md" from="x"/>`)).errors;
    assert.deepEqual(issues.map(ruleOf), ["LLM_FLOW"], "render 可以接在大模型后面；接在 formula 步骤 x 后面的 render 不算");
  });

  it("SCRIPT_LANG：第一版只接受 javascript", () => {
    clean({ flow: SCRIPT() });
    const issue = one({ flow: SCRIPT("python") }, "SCRIPT_LANG", "flow/step[@id='c']/code");
    assert.ok(issue.message.includes("python") && (issue.hint ?? "").includes("javascript"), issue.message);
  });

  it("SCRIPT_SANDBOX：沙箱未通过隔离验证时含脚本的版本不能激活", () => {
    clean({ flow: SCRIPT() });
    const issue = one({ flow: SCRIPT() }, "SCRIPT_SANDBOX", "flow/step[@id='c']/code", { sandboxVerified: false });
    assert.ok(issue.message.includes("不能激活"), issue.message);
    assert.deepEqual(check({ flow: SCRIPT("python") }, { sandboxVerified: false }).errors.map(ruleOf), ["SCRIPT_LANG", "SCRIPT_SANDBOX"], "两个问题一次报全");
  });
});

describe("输出与接口", () => {
  it("API_RETURNS：returns 指向的输出存在", () => {
    clean({ expose: API('path="/x" returns="out"') });
    const issue = one({ expose: API('path="/x" returns="nope"') }, "API_RETURNS", API_PATH);
    assert.ok(issue.message.includes("nope"), issue.message);
  });

  it("每个接口最多一个 content 输出：returns 只能指定一个，不写 returns 的接口只返回 inline 输出", () => {
    const contents = `<output name="a" from="base" as="content"/><output name="b" from="base" as="content"/><output name="c" from="base"/>`;
    // 像 03 号样例那样：两个 content 输出各由一个接口返回，另有一个接口返回 inline 组成的 JSON
    clean({ outputs: contents, expose: `<expose><api path="/a" returns="a"/><api path="/b" returns="b"/><api path="/c"/></expose>` });
    clean({ outputs: `<output name="a" from="base" as="content"/><output name="b" from="base" as="download"/>`, expose: API('path="/x" returns="a"') });
  });

  it("CONTENT_UNRETURNED：content 输出要有接口用 returns 指向它，否则直接调用接口拿不到它", () => {
    const content = `<output name="a" from="base" as="content"/>`;
    const issue = one({ outputs: content, expose: API('path="/x"') }, "CONTENT_UNRETURNED", "outputs/output[@name='a']");
    assert.ok(issue.message.includes('"a"') && (issue.hint ?? "").includes('returns="a"'), issue.message);
    // 多个接口里有一个返回它就行；没有接口的服务（只被嵌套调用、只在控制台里用）不要求
    clean({ outputs: content, expose: `<expose><api path="/x"/><api path="/y" returns="a"/></expose>` });
    assert.deepEqual(listed(check({ outputs: content, expose: MCP }).errors), [["MCP_OUTPUT", MCP_PATH]], "只有 MCP 时由 MCP_OUTPUT 报，这里不重复");
    // 没有接口的服务（只被嵌套调用、只在控制台里用）不要求
    clean({ outputs: content });
    clean({ outputs: `<output name="a" from="base"/><output name="b" from="base" as="download"/>`, expose: API('path="/x"') });
  });

  it("API_PATH_PARAM：路径里的花括号参数要有同名入参", () => {
    clean({ inputs: `<param name="id" type="integer"/>`, expose: API('path="/v1/items/{id}"') });
    const issue = one({ expose: API('path="/v1/items/{id}"') }, "API_PATH_PARAM", API_PATH);
    assert.ok(issue.message.includes("{id}") && (issue.hint ?? "").includes("id"), issue.message);
  });

  it("API_AUTH：入站鉴权只做单点登录与匿名", () => {
    clean({ expose: SSO });
    one({ expose: API('path="/x" auth="apikey"') }, "API_AUTH", API_PATH);
  });

  it("ANONYMOUS：匿名访问由平台的全局开关控制", () => {
    clean({ expose: API('path="/x" auth="none"') }, { anonymousAllowed: true });
    const issue = one({ expose: API('path="/x" auth="none"') }, "ANONYMOUS", API_PATH);
    assert.ok(issue.message.includes("匿名访问默认关闭"), issue.message);
  });

  it("ANONYMOUS_RISK：匿名接口只允许低敏服务", () => {
    one({ meta: `<meta name="t" risk="internal"/>`, expose: API('path="/x" auth="none"') }, "ANONYMOUS_RISK", API_PATH, { anonymousAllowed: true });
    one({ flow: SQL(), expose: API('path="/x" auth="none"') }, "ANONYMOUS_RISK", API_PATH, { anonymousAllowed: true });
  });

  it("ANONYMOUS_INPUT：匿名接口不能有文件入参", () => {
    one({ inputs: `<param name="roster" type="file"/>`, expose: API('path="/x" auth="none"') }, "ANONYMOUS_INPUT", API_PATH, { anonymousAllowed: true });
  });

  it("ANONYMOUS_CALLER：匿名接口与调用者凭据不能并存", () => {
    const issues = check({ flow: CALLER, expose: API('path="/x" auth="none"') }, { anonymousAllowed: true }).errors;
    assert.deepEqual(issues.map(ruleOf), ["CALLER_SSO", "ANONYMOUS_CALLER"]);
  });

  it("EXPOSE_CONFIDENTIAL：机密协议不能对外暴露", () => {
    clean({ meta: `<meta name="t" risk="internal"/>`, expose: SSO });
    clean({ meta: `<meta name="t" risk="confidential"/>` });
    one({ meta: `<meta name="t" risk="confidential"/>`, expose: SSO }, "EXPOSE_CONFIDENTIAL", API_PATH);
    one({ flow: SQL("vault"), expose: MCP }, "EXPOSE_CONFIDENTIAL", MCP_PATH);
  });

  it("MCP_ELIGIBLE：MCP 只接收只读的 sql、formula、expr、render 服务", () => {
    clean({ flow: `${SQL()}${RENDER("md")}<step id="f" tool="formula"><filter>a &gt; 1</filter></step>`, expose: MCP });
    const issue = one({ flow: HTTP('method="GET" url="https://api.example.com/x"'), expose: MCP }, "MCP_ELIGIBLE", MCP_PATH);
    assert.ok(issue.message.includes('"h"') && issue.message.includes("http"), issue.message);
    for (const flow of [LLM, SCRIPT(), `<step id="p" tool="net.fetch"/>`]) one({ flow, expose: MCP }, "MCP_ELIGIBLE", MCP_PATH);
  });

  it("MCP_OUTPUT：MCP 只接收 inline 与 download 两种输出", () => {
    clean({ outputs: `<output name="a" from="base"/><output name="b" from="base" as="download"/>`, expose: MCP });
    const issue = one({ outputs: `<output name="a" from="base" as="content"/>`, expose: MCP }, "MCP_OUTPUT", MCP_PATH);
    assert.ok(issue.message.includes('"a"') && (issue.hint ?? "").includes("inline"), issue.message);
  });
});

describe("并入的引用与依赖图", () => {
  it("悬空引用与依赖成环的问题一并报出", () => {
    one({ flow: `<step id="x" tool="expr" from="nope"><expr>1</expr></step>` }, "REF_DANGLING", "flow/step[@id='x']");
    // 互相引用的步骤：引用解析报“定义在后面”，依赖图报成环
    const cycle = check({ flow: `<step id="x" tool="expr" from="y"><expr>1</expr></step><step id="y" tool="expr" from="x"><expr>1</expr></step>` }).errors;
    assert.deepEqual(listed(cycle), [["REF_DANGLING", "flow/step[@id='x']"], ["STEP_CYCLE", "flow/step[@id='y']"]]);
  });
});

describe("入口", () => {
  it("extraRules 可以临时挂上别的规则", () => {
    const custom: Rule = (ctx) => {
      ctx.warnings.push(makeIssue("SEMANTIC", "CUSTOM", "自定义告警", "看看就好", { path: "flow", line: 1 }));
    };
    const result = checkRules(load(source({})), env(), [custom]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.warnings.length, 1);
    assert.equal(ruleOf(result.warnings[0] ?? assert.fail()), "CUSTOM");
    assert.equal(result.warnings[0]?.code, "SEMANTIC");
  });

  it("validateProtocol：结构检查加语义规则，汇总成报告", () => {
    const loaded = loadProtocol(source({ flow: `<step id="s" tool="sql"><sql>SELECT * FROM shadow</sql></step>` }));
    const doc = loaded.doc ?? assert.fail("应有 doc");
    assert.deepEqual(loaded.errors, []);
    const result = validateProtocol(doc, env());
    assert.equal(result.ok, false);
    assert.deepEqual(result.errors.map((issue) => [issue.code, ruleOf(issue), issue.path]), [
      ["SCHEMA", "SQL_DATASOURCE_MISSING", "flow/step[@id='s']"],
      ["SEMANTIC", "SQL_TABLE_REGISTERED", "flow/step[@id='s']/sql"],
    ]);
    assert.deepEqual(result.warnings, []);
    const ok = validateProtocol(load(source({ flow: `${SQL()}${RENDER("md")}`, expose: SSO })), env());
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.errors, []);
  });

  it("protocolRisk：取各数据源默认密级与 meta.risk 里更严的", () => {
    assert.equal(protocolRisk(load(source({})), env()), "low");
    assert.equal(protocolRisk(load(source({ meta: `<meta name="t" risk="internal"/>` })), env()), "internal");
    assert.equal(protocolRisk(load(source({ flow: SQL() })), env()), "internal");
    assert.equal(protocolRisk(load(source({ flow: SQL("vault"), meta: `<meta name="t" risk="low"/>` })), env()), "confidential");
    assert.equal(protocolRisk(load(source({ flow: SQL("dw"), meta: `<meta name="t" risk="secret"/>` })), env()), "secret");
    assert.equal(protocolRisk(load(source({ flow: SQL("unregistered") })), env()), "secret", "数据源没有登记、也就没有默认密级时按秘密处理");
  });

  it("isRegisteredTable：按全名或不带模式的部分匹配，先精确再不分大小写", () => {
    const registry = new Map<string, readonly string[]>([["dw.targets", ["region_code"]], ["Sales", ["id"]]]);
    // SQL 里写全名：登记里写全名或不带模式的名字都算
    for (const table of ["dw.targets", "DW.TARGETS", "dw.sales"]) assert.equal(isRegisteredTable(registry, table), true, table);
    // SQL 里不带模式：只与不带模式的登记匹配
    for (const table of ["sales", "Sales", "SALES"]) assert.equal(isRegisteredTable(registry, table), true, table);
    // 不带模式的写法不匹配带模式的登记：要在 SQL 里写全名
    for (const table of ["shadow", "dw", "targets"]) assert.equal(isRegisteredTable(registry, table), false, table);
  });

  describe("同源关联（决策 D02）：formula 的 join 两侧同一数据源时告警", () => {
    const SQL_STEP = (id: string, datasource: string): string =>
      `<step id="${id}" tool="sql" datasource="${datasource}"><sql>SELECT 1</sql></step>`;
    const JOIN = (left: string, right: string): string =>
      `<step id="merged" tool="formula" from="${left},${right}"><join left="${left}" right="${right}" on="region_code" type="left"/></step>`;

    it("两侧都是同一数据源的 sql 步骤：告警 SAME_SOURCE_JOIN", () => {
      const { errors, warnings } = check({ flow: `${SQL_STEP("a", "dw")}${SQL_STEP("b", "dw")}${JOIN("a", "b")}` });
      assert.deepEqual(errors, []);
      assert.equal(warnings.length, 1);
      assert.equal(ruleOf(warnings[0] ?? assert.fail()), "SAME_SOURCE_JOIN");
      assert.match(warnings[0]?.message ?? "", /同一数据源 dw/);
    });

    it("两侧来自不同数据源：不告警", () => {
      const { errors, warnings } = check({ flow: `${SQL_STEP("a", "dw")}${SQL_STEP("b", "vault")}${JOIN("a", "b")}` });
      assert.deepEqual(errors, []);
      assert.deepEqual(warnings, []);
    });

    it("一侧是 protocol 调用（追溯不到数据源）：不告警", () => {
      const { errors, warnings } = check({ flow: `${SQL_STEP("a", "dw")}<step id="p" tool="protocol"><call id="x.y"/></step>${JOIN("a", "p")}` });
      assert.deepEqual(errors, []);
      assert.deepEqual(warnings, []);
    });
  });

  describe("大模型线路（决策 D33）：秘密级只走登记为可承接秘密级的线路", () => {
    const LLM = `<step id="ai" tool="llm"><prompt>写点评</prompt></step>`;

    it("秘密级协议 + 线路没登记：LLM_SECRET_ROUTE", () => {
      const { errors } = check({ meta: `<meta name="t" risk="secret"/>`, flow: LLM }, { llmSecretOk: false });
      const route = errors.find((issue) => ruleOf(issue) === "LLM_SECRET_ROUTE");
      assert.ok(route, `应有 LLM_SECRET_ROUTE：${errors.map((issue) => issue.message).join("；")}`);
      assert.match(route.message, /可承接秘密级/);
    });

    it("秘密级协议 + 线路登记了：放行（另有第二人激活的门槛）", () => {
      const { errors } = check({ meta: `<meta name="t" risk="secret"/>`, flow: LLM }, { llmSecretOk: true });
      assert.deepEqual(errors, []);
    });

    it("内部级协议：不查线路登记", () => {
      const { errors } = check({ meta: `<meta name="t" risk="internal"/>`, flow: LLM });
      assert.deepEqual(errors, []);
    });

    it("机密级协议：LLM_RISK 照旧", () => {
      const { errors } = check({ meta: `<meta name="t" risk="confidential"/>`, flow: LLM }, { llmSecretOk: true });
      assert.ok(errors.some((issue) => ruleOf(issue) === "LLM_RISK"));
    });
  });

  describe("事件触发（决策 D138）：topic 与入参", () => {
    const EVENT = (topic: string, args = ""): string => `<expose><event topic="${topic}"${args === "" ? "/>" : ">" + args + "</event>"}</expose>`;

    it("topic 合法：编译通过", () => {
      clean({ expose: EVENT("order.closed") });
      clean({ expose: EVENT("crm-customer.updated") });
    });

    it("topic 不合法：形状层就报错", () => {
      const result = loadProtocol(source({ expose: EVENT("Order Closed!") }));
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0]?.message ?? "", /事件主题/);
    });

    it("事件入参没在 <inputs> 里声明：EVENT_ARG", () => {
      one({ expose: EVENT("order.closed", '<arg name="months">3</arg>') }, "EVENT_ARG", EVENT_ARG);
    });

    it("事件入参已声明：放行", () => {
      clean({ inputs: '<param name="months" type="integer" default="12"/>', expose: EVENT("order.closed", '<arg name="months">3</arg>') });
    });
  });
});
