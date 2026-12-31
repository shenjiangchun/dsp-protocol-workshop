/**
 * 控制台的 JSON 接口：页面用的全部读写都在 /console/api/ 下。
 *
 * 写操作只有激活、禁用、启用、回退、保存（由智能体完成时触发）与手动触发定时；
 * 其余是查询。所有需要登录的接口靠 Cookie dsp_session 认人，身份与接口调用、MCP 调用是同一个。
 */
import { DspError } from "../../core/errors.ts";
import type { Principal } from "../../core/types.ts";
import { HEADERS, JSON_MEDIA, errorResponse, toDspError } from "../../gateway/types.ts";
import type { GatewayRequest, GatewayResponse, StreamResponse } from "../../gateway/types.ts";
import type { Actor } from "../../registry/types.ts";
import type { Draft, McpCallView, Mods } from "./types.ts";
import type { ActionView, ConsoleUser, TryCallView } from "./types.ts";
import { finish } from "./agent/index.ts";
import type { FixedCase } from "./agent/index.ts";
import { CONSOLE_DATASOURCES } from "./demodata.ts";
import { intranetDatasources } from "./datasources.ts";
import { canAccessConfidential, confidentialDenied, guardDraftConfidential, guardXmlConfidential } from "./access.ts";
import { parseDraft } from "./draft-parse.ts";
import { auditRows, callRows, monitorView, rangeOf, serviceNames } from "./monitor.ts";
import { callStats, listServices, serviceDetail } from "./services.ts";
import { consoleUserOf, denyCrossSite, loginCookie, logoutCookie, secureCookie } from "./session.ts";
import { ssoCallback, ssoLogin, ssoLogout } from "./sso-routes.ts";
import type { ConsoleState } from "./state.ts";
import { debugView, loadXml, previewOf, stepsView } from "./views.ts";
import { presentedToken } from "../../platform/ports.ts";
import type { SessionUser } from "../../platform/session.ts";

type Body = Record<string, unknown>;

const isRecord = (value: unknown): value is Body => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
/** 查询串里的数字：没有或不是数字时为 undefined。 */
const qnum = (query: Record<string, string | string[]>, key: string): number | undefined => {
  const raw = query[key];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};
const qstr = (query: Record<string, string | string[]>, key: string): string | undefined => (typeof query[key] === "string" ? (query[key] as string) : undefined);

function json(status: number, value: unknown, headers: Record<string, string> = {}): GatewayResponse {
  return { status, headers: { "Content-Type": JSON_MEDIA, "Cache-Control": "no-store", ...headers }, body: JSON.stringify(value) };
}
const fail = (code: string, status: number, message: string, hint?: string): GatewayResponse => json(status, { error: { code, message, ...(hint === undefined ? {} : { hint }) } });
const unauthorized = (): GatewayResponse => fail("AUTH", 401, "还没有登录", "从登录页登录后再操作");
const notFound = (message = "接口不存在"): GatewayResponse => fail("NOT_FOUND", 404, message);

interface Ctx {
  state: ConsoleState;
  req: GatewayRequest;
  user: ConsoleUser;
  body: Body;
  params: Record<string, string>;
  query: Record<string, string | string[]>;
}

const actorOf = (user: ConsoleUser): Actor => ({ id: user.id, isAdmin: user.isAdmin, roles: user.roles });

/** 登录人的运行身份：与接口鉴权认出的调用者同构，带出示的令牌供 Cookie 透传的假实现使用。 */
function principalOf(req: GatewayRequest, user: ConsoleUser, cookieName: string): Principal {
  return { kind: "caller", caller: { id: user.id, roles: user.roles, isAdmin: user.isAdmin, credentials: { [cookieName]: presentedToken(req, cookieName) ?? "" } } };
}

/** 要原样写出的响应（带 Set-Cookie 或错误状态码）包在这里，与数据对象区分开。 */
interface Raw {
  raw: GatewayResponse | StreamResponse;
}

/** 注册表操作的错误原样透出（错误码、提示都在），其余异常按内部错误。 */
async function guarded<T>(run: () => Promise<ActionView<T>>): Promise<Raw | ActionView<T>> {
  try {
    return await run();
  } catch (err: unknown) {
    return { raw: errorResponse(toDspError(err)) };
  }
}

const depNames = (deps: ReadonlyArray<{ name: string }>): string => deps.map((dep) => `「${dep.name}」`).join("、");

// ───────────── 各接口 ─────────────

async function session(ctx: Ctx): Promise<unknown> {
  const su = await ctx.state.session.currentUser({ scheme: "sso", headers: ctx.req.headers, cookies: ctx.req.cookies });
  const user = su === null ? null : consoleUserOf(ctx.state.users, su);
  const agent = ctx.state.agent.info;
  const prefix = ctx.state.platform.mode !== "intranet" ? "演示环境：数据与调用历史是编造的。" : "";
  const notice = agent.kind === "model" ? `${prefix}智能体接了模型网关（${agent.model ?? ""}），写出来的协议同样要过编译器、要调试。` : `${prefix}智能体是离线规则版，没有接模型网关。`;
  // 单点登录（决策 D165）：页面按 configured 决定显示 SSO 按钮还是账号卡片；login 是跳转路径，devLogin 为真时显示内网账号输入框（D178）
  const configured = ctx.state.sso?.isConfigured() === true;
  const devAccounts = ctx.state.sso?.devLogin === undefined ? undefined : ctx.state.sso.devAccounts?.();
  const ssoOut = { configured, ...(configured ? { login: `${ctx.state.basePath}/console/api/sso/login` } : {}), ...(ctx.state.sso?.devLogin !== undefined ? { devLogin: true } : {}), ...(devAccounts === undefined || devAccounts.length === 0 ? {} : { devAccounts: [...devAccounts] }), ...(ctx.state.loginUrl === undefined ? {} : { loginUrl: ctx.state.loginUrl }) };
  const examples = ctx.state.platform.examples;
  return { user, accounts: ctx.state.users, notice, agent, sso: ssoOut, mode: ctx.state.platform.mode, cookieName: ctx.state.cookieName, ...(examples === undefined ? {} : { examples: [...examples] }) };
}

async function login(ctx: Ctx): Promise<Raw> {
  // 单点登录环境（决策 D165）：devLogin 是仅本地联调的换令牌入口；生产没提供 devLogin 时页面登录一律 400
  const sso = ctx.state.sso;
  const dev = sso !== undefined && sso.isConfigured() ? sso.devLogin : undefined;
  if (sso !== undefined && sso.isConfigured() && dev === undefined) {
    return { raw: fail("INPUT", 400, "这个环境不支持页面登录", "从平台的单点登录进入") };
  }
  const secure = secureCookie(ctx.req, ctx.state.trustedProxies);
  if (dev !== undefined) {
    const result = await dev(str(ctx.body.userId) ?? "");
    if (result === null) {
      const accounts = sso?.devAccounts?.() ?? [];
      return { raw: fail("INPUT", 400, `没有这个账号：${str(ctx.body.userId) ?? ""}`, accounts.length > 0 ? `只认本地联调登记的账号；可用账号：${accounts.join("、")}` : "只认本地联调登记的账号") };
    }
    return { raw: json(200, { user: consoleUserOf(ctx.state.users, result.user) }, { "Set-Cookie": loginCookie(result.token, ctx.state.cookieName, ctx.state.basePath, secure) }) };
  }
  const login = ctx.state.session.login;
  if (login === undefined) return { raw: fail("INPUT", 400, "这个环境不支持页面登录", "从平台的单点登录进入") };
  const result = await login({ headers: ctx.req.headers, cookies: ctx.req.cookies, account: str(ctx.body.userId) ?? "" });
  if (result === null) return { raw: fail("INPUT", 400, `没有这个演示账号：${str(ctx.body.userId) ?? ""}`, "从账号列表里选一个") };
  return { raw: json(200, { user: consoleUserOf(ctx.state.users, result.user) }, { "Set-Cookie": loginCookie(result.token, ctx.state.cookieName, ctx.state.basePath, secure) }) };
}

async function logout(ctx: Ctx): Promise<Raw> {
  await ctx.state.session.logout?.({ scheme: "sso", headers: ctx.req.headers, cookies: ctx.req.cookies });
  const secure = secureCookie(ctx.req, ctx.state.trustedProxies);
  return { raw: json(200, { ok: true }, { "Set-Cookie": logoutCookie(ctx.state.cookieName, ctx.state.basePath, secure) }) };
}

async function datasources(ctx: Ctx): Promise<unknown> {
  const all = await listServices(ctx.state);
  const services = all.filter((service) => service.risk !== "confidential" || canAccessConfidential(ctx.user, service.ownerId));
  const count = new Map<string, number>();
  for (const service of services) {
    for (const datasource of service.datasources) count.set(datasource, (count.get(datasource) ?? 0) + 1);
  }
  // 内网读语义建模平台的精确目录（决策 D178）；本机返回 undefined，用演示目录兜底
  const precise = await intranetDatasources(ctx, count);
  return { total: services.length, datasources: precise ?? CONSOLE_DATASOURCES.map((ds) => ({
    id: ds.id, name: ds.name, dialect: ds.dialect, defaultRisk: ds.defaultRisk, forceReview: ds.forceReview, description: ds.description,
    tables: ds.tables.map((table) => ({ ...table, columns: table.columns.map((column) => ({ ...column })) })),
    serviceCount: count.get(ds.id) ?? 0,
  })) };
}

async function services(ctx: Ctx): Promise<unknown> {
  const ds = str(ctx.query.ds);
  const stats = await callStats(ctx.state, 7);
  const all = await listServices(ctx.state, stats, actorOf(ctx.user));
  const visible = all.filter((service) => service.risk !== "confidential" || canAccessConfidential(ctx.user, service.ownerId));
  return { services: ds === undefined ? visible : visible.filter((service) => service.datasources.includes(ds)) };
}

async function detail(ctx: Ctx): Promise<unknown> {
  const stats = await callStats(ctx.state, 7);
  const found = await serviceDetail(ctx.state, actorOf(ctx.user), ctx.params.id ?? "", { version: qnum(ctx.query, "version"), stats });
  if (found === undefined) throw new DspError({ code: "NOT_FOUND", message: `服务不存在：${ctx.params.id}`, hint: "从列表里选一个服务，或先新建" });
  if (found.facts.risk === "confidential" && !canAccessConfidential(ctx.user, found.service.ownerId)) throw confidentialDenied(found.service.ownerId);
  return found;
}

async function activate(ctx: Ctx): Promise<Raw | ActionView<unknown>> {
  const version = num(ctx.body.version);
  const id = ctx.params.id ?? "";
  return guarded(async () => {
    if (version === undefined) throw new DspError({ code: "INPUT", message: "没有给要激活的版本号", hint: "带上 version" });
    const expectedHash = str(ctx.body.expectedHash);
    const result = await ctx.state.runtime.registry.activate(id, version, actorOf(ctx.user), {
      acceptBreaking: ctx.body.acceptBreaking === true,
      // 页面把它看过的一版的内容哈希带回来：草稿被重新保存就拦下，不激活一份没人看过的协议
      ...(expectedHash === undefined ? {} : { expectedHash }),
    });
    let message: string;
    if (!result.switched) {
      message = `v${result.version} 与当前生效版本不兼容，没有切换：${result.breaking.join("；")}。确认可以接受后，勾选「接受破坏性变更」再激活。`;
    } else if (result.alreadyActive) {
      message = `v${result.version} 已经是生效版本。`;
    } else {
      const retested = result.retested.length > 0 ? `；重跑了 ${result.retested.length} 个依赖方的验收用例` : "";
      message = `已激活 v${result.version}${result.previousVersion === undefined ? "" : `，替换 v${result.previousVersion}（${result.compatible ? "兼容升级" : "不兼容升级"}）`}${retested}。`;
    }
    return { ok: true, result, message };
  });
}

async function disable(ctx: Ctx): Promise<Raw | ActionView<unknown>> {
  const id = ctx.params.id ?? "";
  return guarded(async () => {
    const result = await ctx.state.runtime.registry.disable(id, actorOf(ctx.user));
    return { ok: true, result, message: `已禁用「${result.service.name}」${result.dependents.length > 0 ? `；依赖它的 ${depNames(result.dependents)} 调用时会返回冲突错误` : ""}。` };
  });
}

async function enable(ctx: Ctx): Promise<Raw | ActionView<unknown>> {
  const id = ctx.params.id ?? "";
  return guarded(async () => { const service = await ctx.state.runtime.registry.enable(id, actorOf(ctx.user)); return { ok: true, result: service, message: `已启用「${service.name}」。` }; });
}

async function rollback(ctx: Ctx): Promise<Raw | ActionView<unknown>> {
  const id = ctx.params.id ?? "";
  return guarded(async () => { const result = await ctx.state.runtime.registry.rollback(id, actorOf(ctx.user)); return { ok: true, result, message: `已回退到 v${result.version}（之前是 v${result.previousVersion}）。` }; });
}

async function runSchedule(ctx: Ctx): Promise<Raw | ActionView<unknown>> {
  const id = ctx.params.id ?? "";
  return guarded(async () => {
    const run = await ctx.state.runtime.runScheduled(id, num(ctx.body.index));
    return { ok: true, result: run, message: run.status === "ok" ? "定时任务已手动触发，运行成功。" : `定时任务已触发，但运行失败：${run.message}` };
  });
}

/** 试调用：以当前登录人的身份走真正的网关。 */
async function tryCall(ctx: Ctx): Promise<TryCallView> {
  const path = str(ctx.body.path);
  if (path === undefined) throw new DspError({ code: "INPUT", message: "没有给接口路径", hint: "带上 path" });
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(isRecord(ctx.body.query) ? ctx.body.query : {})) {
    if (typeof value === "string" || typeof value === "number") query[key] = String(value);
  }
  const started = Date.now();
  const out = await ctx.state.runtime.gateway.handle({
    method: str(ctx.body.method) ?? "GET", path, query, headers: { accept: "application/json, text/plain" }, cookies: ctx.req.cookies,
    body: ctx.body.body, signal: ctx.req.signal,
  });
  const text = typeof out.body === "string" ? out.body : out.body instanceof Uint8Array ? Buffer.from(out.body).toString("utf8") : "";
  const view: TryCallView = { status: out.status, elapsedMs: Date.now() - started, headers: out.headers, body: text, text };
  try {
    view.body = JSON.parse(text) as unknown;
  } catch {
    view.body = text;
  }
  const runId = out.headers[HEADERS.runId];
  if (runId !== undefined) view.runId = runId;
  return view;
}

async function preview(ctx: Ctx): Promise<unknown> {
  const xml = str(ctx.body.xml) ?? "";
  await guardXmlConfidential(ctx.state, ctx.user, xml);
  const compiled = await ctx.state.compiler.compile(xml);
  return previewOf(xml, { errors: compiled.errors ?? [], warnings: compiled.warnings ?? [], facts: compiled.plan?.facts });
}

/** 调试运行：不经注册表、不写调用记录。被嵌套调用的协议取注册表里已激活的版本。 */
async function debug(ctx: Ctx): Promise<unknown> {
  const xml = str(ctx.body.xml) ?? "";
  await guardXmlConfidential(ctx.state, ctx.user, xml);
  const started = Date.now();
  const doc = loadXml(xml).doc;
  const steps = doc === undefined ? [] : stepsView(doc);
  const submitted = isRecord(ctx.body.inputs) ? ctx.body.inputs : {};
  const result = await ctx.state.runtime.runDebug({ xml, inputs: submitted, principal: principalOf(ctx.req, ctx.user, ctx.state.cookieName), signal: ctx.req.signal });
  const view = debugView(result, steps, started);
  // 没通过校验时运行期不给入参：面板上仍显示这次提交了什么
  if (view.status === "invalid") view.inputs = submitted;
  return view;
}

async function agentConverse(ctx: Ctx): Promise<unknown> {
  const message = str(ctx.body.message) ?? "";
  // 草稿解析（含数据源范围、澄清答案、澄清轮次，D181）收在 draft-parse.ts
  const draft = parseDraft(ctx.body.draft);
  await guardDraftConfidential(ctx.state, ctx.user, draft);
  // 页面要流式进度（Accept: text/event-stream）：一路推 stage/text/artifact 事件，最后推 result（决策 D155）
  if ((ctx.req.headers.accept ?? "").includes("text/event-stream")) return { raw: streamConverse(ctx, message, draft) };
  // 经对话的执行方式（直接或内核账本）：请求号由页面给，重发时拿回同一个结果
  const outcome = await ctx.state.dialogue.converse({
    sessionId: `console:${ctx.user.id}`,
    subject: { subjectId: ctx.user.id, roles: ctx.user.roles },
    message,
    requestId: str(ctx.body.requestId),
    signal: ctx.req.signal,
    run: (_message, signal) => ctx.state.agent.converse(ctx.state, message, draft, undefined, principalOf(ctx.req, ctx.user, ctx.state.cookieName), signal),
  });
  const { value, ...dialogue } = outcome;
  recordTurn(ctx.state, message, value);
  return typeof value === "object" && value !== null ? { ...value, dialogue } : { value, dialogue };
}

/** 建服务的会话记录（决策 D156）：一轮存一条，内存保存；空消息（摆出当前版本）与出错的不记。 */
function recordTurn(state: ConsoleState, message: string, value: unknown): void {
  if (message.trim() === "" || typeof value !== "object" || value === null) return;
  const view = value as { reply?: unknown; xml?: unknown; draft?: { serviceId?: unknown } };
  const turn = {
    at: state.now().toISOString(),
    message: message.trim(),
    reply: typeof view.reply === "string" ? view.reply.slice(0, 2000) : "",
    ...(typeof view.xml === "string" ? { xml: view.xml } : {}),
    ...(typeof view.draft?.serviceId === "string" ? { serviceId: view.draft.serviceId } : {}),
  };
  state.conversations.push(turn);
  if (state.conversations.length > 100) state.conversations.splice(0, state.conversations.length - 100);
}

/** 会话记录：新到旧，可按服务筛选；只在内存里，进程重启后清空。 */
async function agentHistory(ctx: Ctx): Promise<unknown> {
  const serviceId = qstr(ctx.query, "serviceId");
  const turns = [...ctx.state.conversations]
    .reverse()
    .filter((turn) => serviceId === undefined || turn.serviceId === serviceId)
    .slice(0, 50);
  return { turns };
}

/**
 * 流式对话（SSE）：事件 stage（阶段）、text（模型正文增量）、artifact（每轮的协议）、result（最终视图）、error。
 * 探索语义与写协议共用这一条：没开始写协议时只会看到 thinking 阶段与模型正文。
 */
function streamConverse(ctx: Ctx, message: string, draft: Draft): StreamResponse {
  return {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" },
    body: (out) => {
      const send = (event: string, data: unknown): void => {
        out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      void (async () => {
        try {
          const outcome = await ctx.state.dialogue.converse({
            sessionId: `console:${ctx.user.id}`,
            subject: { subjectId: ctx.user.id, roles: ctx.user.roles },
            message,
            requestId: str(ctx.body.requestId),
            signal: ctx.req.signal,
            run: (_message, signal) => ctx.state.agent.converse(ctx.state, message, draft, (progress) => send(progress.kind, progress), principalOf(ctx.req, ctx.user, ctx.state.cookieName), signal),
          });
          const { value, ...dialogue } = outcome;
          recordTurn(ctx.state, message, value);
          send("result", typeof value === "object" && value !== null ? { ...value, dialogue } : { value, dialogue });
        } catch (err) {
          const issue = toDspError(err);
          send("error", { code: issue.code, message: issue.message, ...(issue.hint === undefined ? {} : { hint: issue.hint }) });
        } finally {
          out.end();
        }
      })();
    },
  };
}

async function agentCancel(ctx: Ctx): Promise<unknown> {
  const commandId = str(ctx.body.commandId);
  await ctx.state.dialogue.cancel(`console:${ctx.user.id}`, commandId);
  return { ok: true, commandId, message: commandId === undefined ? "这个会话里没执行完的对话都取消了" : `对话 ${commandId} 已取消` };
}

async function agentFinish(ctx: Ctx): Promise<Raw | unknown> {
  const xml = str(ctx.body.xml);
  if (xml === undefined) return { raw: fail("INPUT", 400, "没有给协议内容", "带上 xml") };
  try {
    const mods = isRecord(ctx.body.draft) && isRecord((ctx.body.draft as Body).mods) ? ((ctx.body.draft as Body).mods as Mods) : undefined;
    return await finish(ctx.state, actorOf(ctx.user), { xml, fixed: isRecord(ctx.body.fixed) ? (ctx.body.fixed as unknown as FixedCase) : undefined, note: str(ctx.body.note), mods });
  } catch (err: unknown) {
    return { raw: errorResponse(toDspError(err)) };
  }
}

async function calls(ctx: Ctx): Promise<unknown> {
  const q = ctx.query;
  const status = qstr(q, "status");
  const records = await ctx.state.runtime.calls({
    serviceId: qstr(q, "serviceId"),
    status: status === "ok" || status === "error" || status === "cancelled" ? status : undefined,
    errorCode: qstr(q, "errorCode"),
    from: qstr(q, "from"),
    to: qstr(q, "to"),
    limit: qnum(q, "limit") ?? 100,
  });
  const names = await serviceNames(ctx.state);
  const note = ctx.state.platform.mode === "intranet" ? "" : ctx.state.storage === "mysql"
    ? "服务、版本、审计与调用记录存在 MySQL 里：上次运行之前的记录来自上一次，第一次启动时灌入的演示历史也在其中。"
    : ctx.state.seededHistory ? `调用历史里 ${ctx.state.startedAt} 之前的记录是启动时合成的演示数据。` : "";
  return { calls: await callRows(ctx.state, records, names), note };
}

async function monitor(ctx: Ctx): Promise<unknown> {
  return monitorView(ctx.state, rangeOf(ctx.query), str(ctx.query.serviceId));
}

async function audit(ctx: Ctx): Promise<unknown> {
  const names = await serviceNames(ctx.state);
  const q = ctx.query;
  const type = qstr(q, "type");
  const events = await ctx.state.runtime.audit({
    serviceId: qstr(q, "serviceId"),
    type: type === "save" || type === "activate" || type === "upgrade" || type === "rollback" || type === "disable" || type === "enable" || type === "delete" || type === "rename" ? type : undefined,
    limit: qnum(q, "limit") ?? 100,
  });
  return { audit: auditRows(ctx.state, events, names) };
}

async function mcpTools(ctx: Ctx): Promise<unknown> {
  const tools = await ctx.state.runtime.mcpTools.describeTools();
  const owners = new Map<string, string>();
  for (const service of await ctx.state.runtime.registry.listServices()) {
    if (service.activeVersion === undefined) continue;
    const record = await ctx.state.runtime.registry.getVersion(service.id, service.activeVersion);
    for (const expose of record?.plan?.expose ?? []) if (expose.kind === "mcp") owners.set(expose.tool, service.id);
  }
  return { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema, serviceId: owners.get(tool.name) ?? "" })) };
}

async function mcpCall(ctx: Ctx): Promise<McpCallView> {
  const tool = str(ctx.body.tool);
  if (tool === undefined) throw new DspError({ code: "INPUT", message: "没有给工具名", hint: "带上 tool" });
  const args = isRecord(ctx.body.args) ? ctx.body.args : {};
  const started = Date.now();
  try {
    const result = await ctx.state.runtime.mcpTools.invoke(tool, args, principalOf(ctx.req, ctx.user, ctx.state.cookieName));
    return { tool, ok: true, elapsedMs: Date.now() - started, runId: result._meta.runId, content: result.content.map((item) => item.text).join("\n"), structured: result.structuredContent };
  } catch (err: unknown) {
    const error = toDspError(err);
    return { tool, ok: false, elapsedMs: Date.now() - started, content: error.message, error: { code: error.code, message: error.message, hint: error.hint } };
  }
}

// ───────────── 路由 ─────────────

interface Route {
  method: string;
  pattern: string;
  public?: boolean;
  run: (ctx: Ctx) => Promise<unknown>;
}

const ROUTES: readonly Route[] = [
  { method: "GET", pattern: "/session", public: true, run: session },
  { method: "GET", pattern: "/sso/login", public: true, run: ssoLogin },
  { method: "GET", pattern: "/sso/callback", public: true, run: ssoCallback },
  { method: "POST", pattern: "/sso/logout", public: true, run: ssoLogout },
  { method: "POST", pattern: "/login", public: true, run: login },
  { method: "POST", pattern: "/logout", public: true, run: logout },
  { method: "GET", pattern: "/datasources", run: datasources },
  { method: "GET", pattern: "/services", run: services },
  { method: "GET", pattern: "/services/similar", run: (ctx) => import("./similar-api.ts").then((m) => m.similar(ctx)) }, // 要排在 /services/:id 之前；处理函数按需加载，这个文件除路由表外另有任务在改
  { method: "POST", pattern: "/services/similar", run: (ctx) => import("./similar-api.ts").then((m) => m.similar(ctx)) },
  { method: "GET", pattern: "/services/:id", run: detail },
  { method: "POST", pattern: "/services/:id/activate", run: activate },
  { method: "POST", pattern: "/services/:id/disable", run: disable },
  { method: "POST", pattern: "/services/:id/enable", run: enable },
  { method: "POST", pattern: "/services/:id/rollback", run: rollback },
  { method: "POST", pattern: "/services/:id/run-schedule", run: runSchedule },
  { method: "POST", pattern: "/services/:id/rename", run: (ctx) => import("./lifecycle-api.ts").then((m) => m.renameService(ctx.state, ctx.user, ctx.params.id ?? "", str(ctx.body.name))) },
  { method: "POST", pattern: "/services/:id/delete", run: (ctx) => import("./lifecycle-api.ts").then((m) => m.deleteService(ctx.state, ctx.user, ctx.params.id ?? "")) },
  { method: "POST", pattern: "/services/:id/versions/:version/delete", run: (ctx) => import("./lifecycle-api.ts").then((m) => m.deleteVersion(ctx.state, ctx.user, ctx.params.id ?? "", Number(ctx.params.version))) },
  { method: "POST", pattern: "/services/:id/tests/delete", run: (ctx) => import("./test-cases-api.ts").then((m) => m.deleteTest(ctx.state, ctx.user, ctx.params.id ?? "", num(ctx.body.version), str(ctx.body.name))) },
  { method: "POST", pattern: "/services/:id/tests/rename", run: (ctx) => import("./test-cases-api.ts").then((m) => m.renameTest(ctx.state, ctx.user, ctx.params.id ?? "", num(ctx.body.version), str(ctx.body.name), str(ctx.body.newName), str(ctx.body.newLabel))) },
  { method: "POST", pattern: "/call", run: tryCall },
  { method: "POST", pattern: "/preview", run: preview },
  { method: "POST", pattern: "/debug", run: debug },
  { method: "POST", pattern: "/agent/converse", run: agentConverse },
  { method: "GET", pattern: "/agent/history", run: agentHistory },
  { method: "POST", pattern: "/agent/cancel", run: agentCancel },
  { method: "POST", pattern: "/agent/finish", run: agentFinish },
  { method: "GET", pattern: "/calls", run: calls },
  { method: "GET", pattern: "/monitor", run: monitor },
  { method: "GET", pattern: "/assess", run: (ctx) => import("./assess.ts").then((m) => m.assess(ctx.state, ctx.query)) },
  { method: "GET", pattern: "/audit", run: audit },
  { method: "GET", pattern: "/mcp/tools", run: mcpTools },
  { method: "POST", pattern: "/mcp/call", run: mcpCall },
];

function matchRoute(method: string, path: string): { route: Route; params: Record<string, string> } | undefined {
  const segments = path.split("/").filter((segment) => segment !== "");
  for (const route of ROUTES) {
    if (route.method !== method && !(route.method === "GET" && method === "HEAD")) continue;
    const pattern = route.pattern.split("/").filter((segment) => segment !== "");
    if (pattern.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const hit = pattern.every((segment, index) => {
      if (segment.startsWith(":")) {
        params[segment.slice(1)] = decodeURIComponent(segments[index] ?? "");
        return true;
      }
      return segment === segments[index];
    });
    if (hit) return { route, params };
  }
  return undefined;
}

/** 处理 /console/api 下的请求；不认识的路径返回 404。 */
export async function handleApi(state: ConsoleState, req: GatewayRequest): Promise<GatewayResponse | StreamResponse> {
  const path = req.path.replace(/^\/console\/api\/?/, "").replace(/\/$/, "");
  const found = matchRoute(req.method.toUpperCase(), path);
  if (found === undefined) return notFound(`没有这个接口：${req.method} /console/api/${path}`);
  if (denyCrossSite(req)) return fail("FORBIDDEN", 403, "跨站请求被拒绝", "Origin 与 Host 不一致；带 Origin 的非只读请求必须来自同源页面");
  const su = req.authCaller !== undefined ? req.authCaller : await state.session.currentUser({ scheme: "sso", headers: req.headers, cookies: req.cookies });
  const user = su === null ? null : consoleUserOf(state.users, su);
  if (user === null && !found.route.public) return unauthorized();
  const body = isRecord(req.body) ? req.body : {};
  try {
    const out = await found.route.run({ state, req, user: user ?? { id: "", name: "", title: "", isAdmin: false, roles: [] }, body, params: found.params, query: req.query });
    return isRaw(out) ? out.raw : json(200, out);
  } catch (err: unknown) {
    return errorResponse(toDspError(err));
  }
}

function isRaw(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && "raw" in value;
}
