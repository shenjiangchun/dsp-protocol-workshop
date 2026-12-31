// 语义规则里不依赖表达式与 SQL 渲染的部分。入口是 checkRules(doc, env)；validateProtocol 在它之上再加结构检查。
//
// 实现的规则（错误码 SEMANTIC；每条问题的 detail.rule 是稳定的规则标识）：
//   声明式查询  QUERY_…（<query> 自身的规则，见 query/check.ts；引用了未登记的列是 QUERY_COLUMN_UNKNOWN）
//   登记项      TOOL_REGISTERED、DATASOURCE_REGISTERED、SQL_TABLE_REGISTERED、RENDER_TARGET_REGISTERED、CRED_REGISTERED
//   http        HTTP_EFFECT（非 GET 必须声明 effect）、URL_LITERAL、URL_ALLOWED（写操作照白名单的 write 放行，见决策 D132）
//   凭据        CALLER_READONLY（调用者凭据只用于只读请求）、CALLER_SSO（只用于单点登录的接口触发）、
//               CALLER_SCHEDULE（用了调用者凭据的协议不能有 schedule）
//   大模型      LLM_RISK（协议密级不是机密）、LLM_AVAILABLE、LLM_FLOW（输出只流向 outputs 与 render 的模板）
//   输出与接口  API_RETURNS、API_PATH_PARAM、API_AUTH、ANONYMOUS（含 ANONYMOUS_RISK、ANONYMOUS_INPUT、
//               ANONYMOUS_CALLER）、EXPOSE_CONFIDENTIAL、MCP_ELIGIBLE、MCP_OUTPUT
//   脚本        SCRIPT_SANDBOX（沙箱未通过隔离验证不能激活）、SCRIPT_LANG
//   定时        SCHEDULE_ARG（入参已声明）、DELIVER_BODY（body 指向的输出存在）、SCHEDULE_CRON（表达式写得对）、SCHEDULE_TZ（时区名有效）
//   事件        EVENT_ARG（入参已声明；topic 的写法由形状层按正则查）
//   策略        POLICY_TZ（协议时区名有效）
//   引用与图    见 refs.ts 与 graph.ts，checkRules 把它们的问题并入
//
// 「每个接口最多一个 content 输出」没有对应的检查：它由形状保证——returns 只能指定一个输出，
// 不写 returns 的接口只返回 inline 输出（见 gateway/deliver.ts 的 deliver）。
//
// 下面几项不在 checkRules 里，各自的去处（这里原先写的是“尚未实现”，多数后来已经做了）：
//   · 表达式可编译、引用的名字在作用域内 → exprcheck.ts（EXPR_COMPILE、INPUT_REF）；SQL 模板、http 地址模板、定时实参一并查
//   · SQL 模板可编译、单条语句、只读 → sql.ts（SQL_TEMPLATE、SQL_READ_ONLY）
//   · formula 的 join 两侧来自同一个数据源 → 告警（SAME_SOURCE_JOIN，决策 D02）：两侧各追一步数据源，protocol 调用这类追溯不到的放行
//   · script：语言、能力声明、沙箱在这里查（SCRIPT_LANG、SCRIPT_CAPABILITY、SCRIPT_SANDBOX）；返回值按 out 校验在运行器里；
//     第三方库登记与代码里不出现 require、import、process、eval、Function，交给沙箱在执行时保证
//   · llm：LLM_RISK、LLM_AVAILABLE、LLM_FLOW 在这里查；“秘密级只走可承接的线路”“每日次数与 token 上限”（决策 D33）没有实现
//   · render：模板只调用已登记的助手与分片，由模板编译器报（TEMPLATE_COMPILE）；图表选项没有单独的检查
//   · protocol：被调协议存在（CALL_TARGET）与不成环（STEP_CYCLE）随引用与图的检查一并报出；调用深度不超过 3 在引擎运行时拦
//   · tests：激活前必须存在且全部通过，属于激活闸门，不在协议校验里

import type { Issue, ValidationReport } from "../core/errors.ts";
import { report } from "../core/errors.ts";
import { maxRisk } from "../core/types.ts";
import type { RiskLevel } from "../core/types.ts";
import { allSteps, buildGraph } from "./graph.ts";
import { BUILTIN_TOOLS, makeIssue } from "./model.ts";
import type { ApiDecl, Effect, IssueAt, ProtocolDoc, StepNode } from "./model.ts";
import { CronError, isTimeZone, parseCron } from "./cron.ts";
import { checkStructure } from "./structure.ts";
import { resolveRefs } from "./refs.ts";
import type { ResolvedStep } from "./refs.ts";
import { checkQuery, DEFAULT_MAX_ROWS, dialectOf, toSql } from "../query/index.ts";
import { extractSqlRefs } from "./sqlrefs.ts";

/** 校验时需要的登记信息与平台策略。 */
export interface CheckEnv {
  datasources: Map<string, { dialect: string; name?: string; description?: string; defaultRisk?: RiskLevel; forceReview?: boolean; maxRows?: number; requiresSqlRewrite?: boolean }>;
  /** 表名 → 登记的列名。 */
  registeredTables: Map<string, string[]>;  /** 表名 → 所在数据源（D162 范围收口）；不给时只靠数据源检查兜底。 */
  tableDatasources?: Map<string, string>;
  tools: Set<string>;
  renderTargets: Set<string>;
  /** 已登记的凭据引用，如 secret:ERP_API_KEY、caller:cookie。 */
  credentialSources: Set<string>;
  /** 出站白名单：精确到主机、端口、路径前缀。 */
  outboundAllow: (url: URL, effect: Effect) => boolean;
  /** 出站白名单登记的地址前缀：给人与模型看“哪些地址放行了”。没登记时没有这一项。 */
  outboundPrefixes?: readonly string[];
  /** 脚本沙箱是否已通过隔离验证。 */
  sandboxVerified: boolean;
  llmAvailable: boolean;
  /** 大模型线路登记为可承接秘密级数据（决策 D33）；秘密级协议里的大模型步骤只走这样的线路。 */
  llmSecretOk?: boolean;
  /** 平台是否打开了匿名访问。 */
  anonymousAllowed: boolean;
}

/** 一条规则的输入。errors 与 warnings 由规则往里追加。 */
export interface RuleContext {
  doc: ProtocolDoc;
  env: CheckEnv;
  /** 全部步骤，含控制结构里的，按文档顺序。 */
  steps: StepNode[];
  /** resolveRefs 的结果：按步骤名索引。 */
  refs: Map<string, ResolvedStep>;
  errors: Issue[];
  warnings: Issue[];
}

/** 一条规则：往 ctx.errors 或 ctx.warnings 里追加问题。不抛错。 */
export type Rule = (ctx: RuleContext) => void;

const RISK_NAME: Readonly<Record<RiskLevel, string>> = { low: "低敏", internal: "内部", secret: "秘密", confidential: "机密" };
/** MCP 只接收只读的这四种工具的服务。 */
const MCP_TOOLS: ReadonlySet<string> = new Set(["sql", "formula", "expr", "render"]);

function at(step: StepNode): IssueAt {
  return { path: step.path, line: step.line, stepId: step.id };
}

function fail(ctx: RuleContext, rule: string, message: string, hint: string, where: IssueAt): void {
  ctx.errors.push(makeIssue("SEMANTIC", rule, message, hint, where));
}

function warn(ctx: RuleContext, rule: string, message: string, hint: string, where: IssueAt): void {
  ctx.warnings.push(makeIssue("SEMANTIC", rule, message, hint, where));
}

// ───────────── 可复用的判断 ─────────────

/**
 * 协议的密级：各 sql 步骤所用数据源的默认密级取最高者（没有默认值按秘密处理），再与 meta.risk 取更严者。
 * 没有 sql 步骤时以 meta.risk 为准，都没写按低敏。
 */
export function protocolRisk(doc: ProtocolDoc, env: Pick<CheckEnv, "datasources">): RiskLevel {
  let risk: RiskLevel = "low";
  for (const step of allSteps(doc)) {
    if (step.tool === "sql" && step.datasource !== undefined) risk = maxRisk(risk, env.datasources.get(step.datasource)?.defaultRisk ?? "secret");
  }
  return doc.meta.risk === undefined ? risk : maxRisk(risk, doc.meta.risk);
}

/** 表是否已登记：全名或不带模式的名字，先精确匹配，再不分大小写匹配。 */
export function isRegisteredTable(registry: ReadonlyMap<string, readonly string[]>, table: string): boolean {
  const bare = table.slice(table.lastIndexOf(".") + 1);
  if (registry.has(table) || registry.has(bare)) return true;
  const lower = table.toLowerCase();
  const bareLower = bare.toLowerCase();
  for (const key of registry.keys()) {
    if (key.toLowerCase() === lower || key.toLowerCase() === bareLower) return true;
  }
  return false;
}

/** 取出协议与主机部分（https://host:port）；不是“协议://主机/…”的字面量形式时返回 undefined。 */
function literalOrigin(url: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(url);
  if (match === null) return undefined;
  const authority = match[2] ?? "";
  return /[\s{}]/.test(authority) ? undefined : `${match[1]}://${authority}`;
}

/** 出站地址：协议与主机必须是字面量，且在白名单内。 */
function checkUrl(ctx: RuleContext, url: string, effect: Effect, where: IssueAt, what: string): void {
  const origin = literalOrigin(url);
  if (origin === undefined) {
    fail(ctx, "URL_LITERAL", `${what} 的 url "${url}" 里协议与主机必须是字面量`, "把协议与主机写成固定的字面量，可变的部分放到路径或参数里，例如 https://api.example.com/v1/items/{{ inputs.id }}", where);
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(url.replace(/\{\{[\s\S]*?\}\}/g, "x")); // 模块渲染前先把 {{ }} 换成占位符
  } catch {
    fail(ctx, "URL_LITERAL", `${what} 的 url "${url}" 不是合法的地址`, "写成完整、合法的地址", where);
    return;
  }
  const allowed = (() => {
    try {
      return ctx.env.outboundAllow(parsed, effect) === true;
    } catch {
      return false; // 白名单判定出错按拒绝处理
    }
  })();
  if (!allowed) {
    fail(ctx, "URL_ALLOWED", `${what} 的地址 ${origin}${parsed.pathname} 不在出站白名单内`, "地址要先登记在出站白名单里（精确到主机、端口、路径前缀）", { ...where, detail: { host: parsed.host, path: parsed.pathname } });
  }
}

/** 凭据来源已登记。none 表示不带凭据，总是可以。 */
function checkCred(ctx: RuleContext, cred: string, where: IssueAt, what: string): void {
  if (cred === "none" || ctx.env.credentialSources.has(cred)) return;
  fail(ctx, "CRED_REGISTERED", `${what} 的凭据 "${cred}" 未登记`, "凭据只写引用：先在平台登记，再在这里引用（secret:名称、oauth2:名称、service:名称、caller:cookie）；不带凭据写 none", where);
}

function usesCallerCred(steps: readonly StepNode[]): boolean {
  return steps.some((step) => step.body.kind === "http" && step.body.auth?.cred.startsWith("caller:") === true);
}

// ───────────── 登记项 ─────────────

function toolRegistered(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (ctx.env.tools.has(step.tool)) continue;
    fail(ctx, "TOOL_REGISTERED", `步骤 "${step.id}" 用的工具 "${step.tool}" 未登记`, `内置工具有 ${BUILTIN_TOOLS.join("、")}；插件工具要先在平台的工具登记表里登记`, at(step));
  }
}

function datasourceRegistered(ctx: RuleContext): void {
  const registered = [...ctx.env.datasources.keys()];
  const list = registered.length === 0 ? "（本环境没有登记任何数据源）" : `（本环境登记的数据源：${registered.join("、")}）`;
  for (const step of ctx.steps) {
    if (step.tool !== "sql" || step.datasource === undefined || ctx.env.datasources.has(step.datasource)) continue;
    fail(ctx, "DATASOURCE_REGISTERED", `步骤 "${step.id}" 用的数据源 "${step.datasource}" 未登记`, `改成已登记的数据源标识（不能写方言名 mysql/gaussdb/hive 或表名）${list}`, at(step));
  }
}

function sqlTablesRegistered(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.body.kind !== "sql") continue;
    for (const table of extractSqlRefs(step.body.sql).tables) {
      if (isRegisteredTable(ctx.env.registeredTables, table)) continue;
      fail(ctx, "SQL_TABLE_REGISTERED", `步骤 "${step.id}" 的 SQL 引用了未登记的表 "${table}"`, "只能引用语义层已登记的表；中间结果写成 CTE（WITH … AS）或子查询", { path: step.body.path, line: step.line, stepId: step.id, detail: { table } });
    }
  }
}

function renderTargetRegistered(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.tool !== "render" || step.to === undefined || ctx.env.renderTargets.has(step.to)) continue;
    fail(ctx, "RENDER_TARGET_REGISTERED", `步骤 "${step.id}" 的渲染目标 "${step.to}" 未登记`, "改成已登记的渲染目标，例如 md、html、txt、csv、xlsx、png、pdf", at(step));
  }
}

// ───────────── http 与定时推送 ─────────────

function httpChecks(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.body.kind !== "http") continue;
    const { request, auth } = step.body;
    const where: IssueAt = { path: request.path, line: request.line, stepId: step.id };
    if (request.effect === undefined && request.method !== "GET") {
      fail(ctx, "HTTP_EFFECT", `步骤 "${step.id}" 的 ${request.method} 请求没有声明 effect`, '只读请求写 effect="read"；写操作写 effect="write"（含写操作的版本须第二人激活，且不能注册为 MCP 工具）', where);
    }
    checkUrl(ctx, request.url, request.effect ?? "read", where, `步骤 "${step.id}" 的请求`);
    if (auth !== undefined) checkCred(ctx, auth.cred, { path: auth.path, line: auth.line, stepId: step.id }, `步骤 "${step.id}" 的 auth`);
  }
}

function scheduleChecks(ctx: RuleContext): void {
  const inputs = new Set(ctx.doc.inputs.map((param) => param.name));
  for (const trigger of ctx.doc.expose) {
    if (trigger.kind !== "schedule") continue;
    const atTrigger: IssueAt = { path: trigger.path, line: trigger.line };
    try {
      parseCron(trigger.cron);
    } catch (err) {
      fail(ctx, "SCHEDULE_CRON", `定时表达式不对：${err instanceof CronError ? err.message : String(err)}`, "写成「分 时 日 月 周」五段，例如 0 8 * * 1（周一八点）；六段时最前面是秒", atTrigger);
    }
    if (trigger.tz !== undefined && !isTimeZone(trigger.tz)) {
      fail(ctx, "SCHEDULE_TZ", `定时触发的时区 "${trigger.tz}" 无效`, "要写 IANA 时区名，例如 Asia/Shanghai、America/New_York", atTrigger);
    }
    for (const arg of trigger.args) {
      if (!inputs.has(arg.name)) {
        fail(ctx, "SCHEDULE_ARG", `定时触发的入参 "${arg.name}" 没有在 <inputs> 里声明`, `在 <inputs> 里声明名为 ${arg.name} 的入参，或删掉这个 <arg>`, { path: arg.path, line: arg.line });
      }
    }
    const deliver = trigger.deliver;
    if (deliver === undefined) continue;
    const where: IssueAt = { path: deliver.path, line: deliver.line };
    if (deliver.body !== undefined && !ctx.doc.outputs.some((output) => output.name === deliver.body)) {
      fail(ctx, "DELIVER_BODY", `定时推送的 body="${deliver.body}" 没有对应的输出`, "把 body 改成 <outputs> 里已有的输出名，或删掉 body（默认发送 { id, version, runAt, outputs }）", where);
    }
    checkCred(ctx, deliver.cred, where, "定时推送");
    checkUrl(ctx, deliver.url, "write", where, "定时推送");
  }
}

// ───────────── 运行策略 ─────────────

function policyChecks(ctx: RuleContext): void {
  const tz = ctx.doc.policies.tz;
  if (tz === undefined || isTimeZone(tz)) return;
  fail(ctx, "POLICY_TZ", `协议时区 "${tz}" 无效`, "要写 IANA 时区名，例如 Asia/Shanghai、America/New_York", { path: ctx.doc.policies.path, line: ctx.doc.policies.line });
}

// ───────────── 调用者凭据 ─────────────

function callerChecks(ctx: RuleContext): void {
  const users = ctx.steps.filter((step) => step.body.kind === "http" && step.body.auth?.cred.startsWith("caller:") === true);
  if (users.length === 0) return;
  const names = users.map((step) => `"${step.id}"`).join("、");
  for (const step of users) {
    if (step.body.kind !== "http" || step.body.auth === undefined) continue;
    const { auth, request } = step.body;
    if (request.effect === "write" || (request.effect === undefined && request.method !== "GET")) {
      fail(ctx, "CALLER_READONLY", `步骤 "${step.id}" 把调用者凭据（${auth.cred}）用于非只读请求：调用者凭据只允许转发给只读请求`, "给请求写 effect=\"read\"；写操作改用 service:名称 或 secret:名称 的凭据", { path: auth.path, line: auth.line, stepId: step.id });
    }
  }
  const apis = ctx.doc.expose.filter((trigger): trigger is ApiDecl => trigger.kind === "api");
  if (apis.length === 0) {
    const first = users[0];
    if (first !== undefined && first.body.kind === "http" && first.body.auth !== undefined) {
      fail(ctx, "CALLER_SSO", `步骤 ${names} 使用调用者凭据（caller:），但协议没有接口：没有调用者，也就没有可转发的凭据`, '在 <expose> 里加 auth="sso" 的 <api>，或把 caller: 凭据换成 service:名称 或 secret:名称', { path: first.body.auth.path, line: first.body.auth.line, stepId: first.id });
    }
  }
  for (const api of apis) {
    if (api.auth === "sso") continue;
    fail(ctx, "CALLER_SSO", `接口 ${api.method} ${api.urlPath} 的 auth="${api.auth}" 不是单点登录：使用调用者凭据（步骤 ${names}）的协议只能通过单点登录的接口触发`, '把接口改成 auth="sso"，或把步骤里的 caller: 凭据换成 service:名称 或 secret:名称', { path: api.path, line: api.line });
  }
  for (const trigger of ctx.doc.expose) {
    if (trigger.kind !== "schedule") continue;
    fail(ctx, "CALLER_SCHEDULE", `协议有定时触发，但步骤 ${names} 使用调用者凭据（caller:）：定时触发以服务负责人的身份运行，没有调用者`, "把步骤里的凭据改成 service:名称 或 secret:名称，或删掉这个 <schedule>", { path: trigger.path, line: trigger.line });
  }
}

// ───────────── 大模型与脚本 ─────────────

function llmChecks(ctx: RuleContext): void {
  const risk = protocolRisk(ctx.doc, ctx.env);
  const llmNames = new Set(ctx.steps.filter((step) => step.tool === "llm").map((step) => step.id));
  for (const step of ctx.steps) {
    if (step.tool === "llm") {
      const where: IssueAt = { path: step.body.path, line: step.body.line, stepId: step.id };
      if (risk === "confidential") fail(ctx, "LLM_RISK", `协议密级为机密，不能使用大模型（步骤 "${step.id}"）`, "机密级数据不能发给大模型：删掉大模型步骤，改用确定性的计算", where);
      if (risk === "secret" && ctx.env.llmSecretOk !== true) fail(ctx, "LLM_SECRET_ROUTE", `协议密级为秘密，大模型只能走登记为可承接秘密级的线路（步骤 "${step.id}"）`, "删掉大模型步骤，或等平台把线路登记为可承接秘密级（决策 D33）后再激活", where);
      if (!ctx.env.llmAvailable) fail(ctx, "LLM_AVAILABLE", `大模型能力未启用，步骤 "${step.id}" 无法执行`, "删掉大模型步骤，或等平台启用大模型后再激活", where);
      continue;
    }
    if (step.tool === "render" || step.tool === "") continue;
    const dep = ctx.refs.get(step.id)?.deps.find((name) => llmNames.has(name));
    if (dep === undefined) continue;
    fail(ctx, "LLM_FLOW", `步骤 "${step.id}" 依赖大模型步骤 "${dep}" 的产物：大模型的输出只能流向 outputs 与 render 的模板`, "大模型步骤后面不要再接取数与计算步骤；要把它放进页面，用 render 的模板引用它", at(step));
  }
}

function scriptChecks(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.body.kind !== "script") continue;
    const where: IssueAt = { path: step.body.path, line: step.body.line, stepId: step.id };
    if (step.body.lang !== "javascript") {
      fail(ctx, "SCRIPT_LANG", `步骤 "${step.id}" 的脚本语言 "${step.body.lang}" 不受支持：第一版只接受 javascript`, '把 lang 改成 "javascript"', where);
    }
    if (!ctx.env.sandboxVerified) {
      fail(ctx, "SCRIPT_SANDBOX", `脚本沙箱尚未通过隔离验证：含脚本的版本不能调试，也不能激活（步骤 "${step.id}"）`, "等沙箱隔离验证通过后再激活，或先用 formula、expr 改写", where);
    }
  }
}

// ───────────── 同源关联（决策 D02） ─────────────

/** join 一侧的数据源：按引用名找步骤，sql 步骤给它的 datasource，formula 再往上游追一步；追不到的返回 undefined。 */
function datasourceOfSide(ctx: RuleContext, ref: string): string | undefined {
  const name = ref.includes(".") ? ref.slice(0, ref.indexOf(".")) : ref;
  const step = ctx.refs.get(name)?.variants[0];
  if (step === undefined) return undefined;
  if (step.datasource !== undefined) return step.datasource;
  if (step.body.kind === "formula") {
    for (const dep of step.from) {
      const datasource = datasourceOfSide(ctx, dep);
      if (datasource !== undefined) return datasource;
    }
  }
  return undefined;
}

function sameSourceChecks(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.body.kind !== "formula") continue;
    for (const op of step.body.ops) {
      if (op.op !== "join") continue;
      const left = datasourceOfSide(ctx, op.left);
      const right = datasourceOfSide(ctx, op.right);
      if (left === undefined || left !== right) continue;
      warn(
        ctx,
        "SAME_SOURCE_JOIN",
        `步骤 "${step.id}" 的 join 把同一数据源 ${left} 的两张表在内存里关联：能并成一条 SQL 的应在数据源上关联完再取，减少搬数据与内存占用`,
        "把两张表的关联并到一步手写 SQL（<sql>）里，formula 只做后续计算；跨服务调用等确实并不了的可以保留，激活时评估",
        { path: op.path, line: op.line, stepId: step.id },
      );
    }
  }
}

// ───────────── 事件触发（决策 D138） ─────────────

// topic 的写法在形状层按正则校验（ATTR_VALUE），这里只查入参有没有声明。
function eventChecks(ctx: RuleContext): void {
  const inputs = new Set(ctx.doc.inputs.map((param) => param.name));
  for (const trigger of ctx.doc.expose) {
    if (trigger.kind !== "event") continue;
    for (const arg of trigger.args) {
      if (!inputs.has(arg.name)) fail(ctx, "EVENT_ARG", `事件触发的入参 "${arg.name}" 没有在 <inputs> 里声明`, `在 <inputs> 里声明名为 ${arg.name} 的入参，或删掉这个 <arg>`, { path: arg.path, line: arg.line });
    }
  }
}

// ───────────── 输出与触发方式 ─────────────

function anonymousChecks(ctx: RuleContext, api: ApiDecl, risk: RiskLevel): void {
  const what = `匿名接口 ${api.method} ${api.urlPath}`;
  const where: IssueAt = { path: api.path, line: api.line };
  if (!ctx.env.anonymousAllowed) {
    fail(ctx, "ANONYMOUS", `${what}：匿名访问默认关闭`, '改成 auth="sso"；确需匿名访问时，先让管理员打开平台的全局开关', where);
    return;
  }
  if (risk !== "low") fail(ctx, "ANONYMOUS_RISK", `${what} 只允许低敏服务，协议密级是${RISK_NAME[risk]}`, "下调协议触达的数据的密级，或把接口改成 auth=\"sso\"", where);
  const file = ctx.doc.inputs.find((param) => param.type === "file");
  if (file !== undefined) fail(ctx, "ANONYMOUS_INPUT", `${what} 不能有文件入参（"${file.name}"）`, "匿名接口只接受普通入参；需要上传文件时把接口改成 auth=\"sso\"", where);
  if (usesCallerCred(ctx.steps)) fail(ctx, "ANONYMOUS_CALLER", `${what} 与调用者凭据不能并存：匿名请求没有登录用户`, "把接口改成 auth=\"sso\"，或去掉步骤里的 caller: 凭据", where);
}

/** 表登记的列：全名或不带模式的名字，先精确匹配，再不分大小写匹配。没有登记时返回 undefined。 */
function columnsOf(registry: ReadonlyMap<string, readonly string[]>, table: string): string[] | undefined {
  const bare = table.slice(table.lastIndexOf(".") + 1);
  const exact = registry.get(table) ?? registry.get(bare);
  if (exact !== undefined) return [...exact];
  const lower = table.toLowerCase();
  const bareLower = bare.toLowerCase();
  for (const [name, columns] of registry) {
    if (name.toLowerCase() === lower || name.toLowerCase() === bareLower) return [...columns];
  }
  return undefined;
}

/**
 * 声明式的 <query>：按数据源方言重新转写（加载时先按通用写法转了一份），再核对它自己的规则与引用的列。
 * 必须排在其它规则前面：后面的规则检查的 SQL 就是这里写出来的。
 */
function queryChecks(ctx: RuleContext): void {
  for (const step of ctx.steps) {
    if (step.body.kind !== "sql" || step.body.query === undefined) continue;
    const query = step.body.query;
    const dialect = dialectOf(step.datasource === undefined ? undefined : ctx.env.datasources.get(step.datasource)?.dialect);
    if (query.table !== "" && query.columns.length > 0) step.body.sql = toSql(query, { dialect, maxRows: step.maxRows ?? DEFAULT_MAX_ROWS });
    for (const problem of checkQuery(query, { dialect, columns: columnsOf(ctx.env.registeredTables, query.table) })) {
      ctx.errors.push(makeIssue("SEMANTIC", problem.rule, `步骤 "${step.id}" 的 <query>：${problem.message}`, problem.hint, {
        path: problem.path === "" ? step.body.path : problem.path,
        line: problem.line === 0 ? step.body.line : problem.line,
        column: problem.column,
        stepId: step.id,
      }));
    }
  }
}

function outputChecks(ctx: RuleContext): void {
  const { doc, env } = ctx;
  const byName = new Map(doc.outputs.map((output) => [output.name, output]));
  const inputs = new Set(doc.inputs.map((param) => param.name));
  const risk = protocolRisk(doc, env);
  if (risk === "confidential" && doc.expose[0] !== undefined) {
    const first = doc.expose[0];
    fail(ctx, "EXPOSE_CONFIDENTIAL", `协议密级为机密，不能对外暴露（${first.kind}）`, "删掉 <expose> 段，让服务只在控制台内使用；或下调协议触达的数据的密级", { path: first.path, line: first.line });
  }
  // content 输出只经接口的 returns 作为响应体交付：有接口却没有一个接口返回它，直接调用永远拿不到它
  // （不写 returns 的接口只返回 inline 输出；只给嵌套调用用的输出不需要 content）
  const apis = doc.expose.filter((trigger): trigger is ApiDecl => trigger.kind === "api");
  for (const output of doc.outputs) {
    if (output.as !== "content" || apis.length === 0 || apis.some((api) => api.returns === output.name)) continue;
    fail(ctx, "CONTENT_UNRETURNED", `输出 "${output.name}" 是 content（作为响应体原样返回），但没有接口用 returns 指向它，调用接口拿不到它`,
      `给 <api> 加上 returns="${output.name}"；只给嵌套调用用的输出把 as 去掉（inline）`, { path: output.path, line: output.line });
  }
  for (const trigger of doc.expose) {
    if (trigger.kind === "schedule" || trigger.kind === "event") continue;
    const where: IssueAt = { path: trigger.path, line: trigger.line };
    if (trigger.kind === "mcp") {
      const contents = doc.outputs.filter((output) => output.as === "content");
      if (contents.length > 0) {
        fail(ctx, "MCP_OUTPUT", `服务不能注册为 MCP 工具：输出 ${contents.map((output) => `"${output.name}"`).join("、")} 是 content（作为响应体原样返回），MCP 只接收 inline 与 download 两种输出`, "把这些输出的 as 改成 inline 或 download，或删掉 <mcp>", where);
      }
      const ineligible = ctx.steps.filter((step) => !MCP_TOOLS.has(step.tool) || (step.body.kind === "http" && step.body.request.effect === "write"));
      if (ineligible.length === 0) continue;
      const used = [...new Set(ineligible.map((step) => step.tool))].join("、");
      fail(ctx, "MCP_ELIGIBLE", `服务不能注册为 MCP 工具：MCP 只接收只读的 sql、formula、expr、render 服务，而步骤 ${ineligible.map((step) => `"${step.id}"`).join("、")} 用的是 ${used}`, "删掉 <mcp>，或去掉这些步骤", where);
      continue;
    }
    const api: ApiDecl = trigger;
    const what = `接口 ${api.method} ${api.urlPath}`;
    const returned = api.returns === undefined ? undefined : byName.get(api.returns);
    if (api.returns !== undefined && returned === undefined) {
      fail(ctx, "API_RETURNS", `${what} 的 returns="${api.returns}" 没有对应的输出`, "把 returns 改成 <outputs> 里已有的输出名", where);
    }
    for (const match of api.urlPath.matchAll(/\{([^{}]+)\}/g)) {
      const name = match[1];
      if (name !== undefined && !inputs.has(name)) {
        fail(ctx, "API_PATH_PARAM", `${what} 的路径参数 {${name}} 没有同名的入参`, `在 <inputs> 里声明名为 ${name} 的入参，或把路径里的 {${name}} 改成已有的入参名`, where);
      }
    }
    if (api.auth !== "sso" && api.auth !== "none") {
      fail(ctx, "API_AUTH", `${what} 的 auth="${api.auth}" 不受支持：第一版入站鉴权只做单点登录（sso）与匿名（none）`, '把 auth 改成 "sso"；确需匿名时写 "none"，并由平台的全局开关控制', where);
    } else if (api.auth === "none") {
      anonymousChecks(ctx, api, risk);
    }
  }
}

// ───────────── 入口 ─────────────

const RULES: readonly Rule[] = [
  // <query> 要最先跑：它把声明式的查询按方言写成 SQL，后面的规则检查的就是这份 SQL
  queryChecks,
  toolRegistered, datasourceRegistered, sqlTablesRegistered, renderTargetRegistered,
  policyChecks, httpChecks, scheduleChecks, eventChecks, callerChecks, llmChecks, scriptChecks, sameSourceChecks, outputChecks,
];

/**
 * 执行语义规则，返回错误与告警。extraRules 用来临时挂上别的规则（测试或后续任务）。
 * 悬空引用与依赖成环的问题来自 refs.ts 与 graph.ts，一并放在 errors 里。
 */
export function checkRules(doc: ProtocolDoc, env: CheckEnv, extraRules: readonly Rule[] = []): { errors: Issue[]; warnings: Issue[] } {
  const resolved = resolveRefs(doc);
  const ctx: RuleContext = {
    doc,
    env,
    steps: allSteps(doc),
    refs: resolved.refs,
    errors: [...resolved.issues, ...buildGraph(doc).issues],
    warnings: [],
  };
  for (const rule of [...RULES, ...extraRules]) rule(ctx);
  return { errors: ctx.errors, warnings: ctx.warnings };
}

/** 结构检查加语义规则。 */
export function validateProtocol(doc: ProtocolDoc, env: CheckEnv): ValidationReport {
  const result = checkRules(doc, env);
  return report([...checkStructure(doc), ...result.errors], result.warnings);
}
