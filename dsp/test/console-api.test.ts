// 控制台的端到端测试：起真实的 HTTP 服务，走页面会用的全部接口，外加 MCP 的 HTTP 入口与页面静态服务。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import type { ConsoleAgent } from "../src/adapters/console/state.ts";
import type { SsoProvider } from "../src/platform/sso.ts";
import type { CookieAuthProvider } from "../src/platform/auth.ts";

interface Reply {
  status: number;
  headers: Headers;
  body: unknown;
}

describe("控制台：页面接口、MCP 入口与静态页面", () => {
  let handle: ConsoleHandle;
  let base: string;

  const call = async (method: string, path: string, options: { cookie?: string; body?: unknown; raw?: boolean } = {}): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(options.cookie === undefined ? {} : { cookie: `dsp_session=${options.cookie}` }), ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let body: unknown = text;
    if (!options.raw && response.headers.get("content-type")?.includes("json") === true) body = JSON.parse(text) as unknown;
    return { status: response.status, headers: response.headers, body };
  };
  const alice = (method: string, path: string, body?: unknown): Promise<Reply> => call(method, path, { cookie: "alice-token", body });
  const as = (user: string, method: string, path: string, body?: unknown): Promise<Reply> => call(method, path, { cookie: `${user}-token`, body });

  before(async () => {
    handle = await startConsole({ port: 0 });
    base = handle.url;
  });
  after(async () => {
    await handle.close();
  });

  it("页面：根路径跳转，入口与脚本能取到，脚本的类型被擦掉", async () => {
    const root = await call("GET", "/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/console/");
    const index = await call("GET", "/console/", { raw: true });
    assert.equal(index.status, 200);
    assert.match(String(index.body), /<script type="module" src="\/console\/static\/src\/main\.ts"><\/script>/);
    const script = await call("GET", "/console/static/src/main.ts", { raw: true });
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /text\/javascript/);
    const source = String(script.body);
    assert.doesNotMatch(source, /import type|: string|interface /);
    assert.match(source, /addEventListener\("hashchange"/);
    const missing = await call("GET", "/console/static/../package.json", { raw: true });
    assert.ok(missing.status === 404 || missing.status === 500 || missing.status === 401, `越界路径不该返回 200，实际 ${missing.status}`);
    const css = await call("GET", "/console/static/console.css", { raw: true });
    assert.equal(css.status, 200);
    assert.match(String(index.body), /rel="icon"[^>]*href="\/console\/static\/favicon\.svg"/, "页面声明了图标，浏览器不会再去要 favicon.ico 而拿到 404");
    const icon = await call("GET", "/console/static/favicon.svg", { raw: true });
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get("content-type") ?? "", /image\/svg\+xml/);
  });

  it("会话：没登录时接口回 401，选账号后发 Cookie，登出后失效", async () => {
    const anonymous = await call("GET", "/console/api/services");
    assert.equal(anonymous.status, 401);
    assert.equal((anonymous.body as { error: { code: string } }).error.code, "AUTH");
    const session = await call("GET", "/console/api/session");
    assert.equal((session.body as { user: unknown }).user, null);
    assert.deepEqual((session.body as { accounts: { id: string }[] }).accounts.map((account) => account.id), ["alice", "bob", "carol"]);
    const bad = await call("POST", "/console/api/login", { body: { userId: "nobody" } });
    assert.equal(bad.status, 400);
    const login = await call("POST", "/console/api/login", { body: { userId: "carol" } });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie") ?? "";
    assert.match(cookie, /dsp_session=carol-token; Path=\/; HttpOnly; SameSite=Lax/);
    const token = /dsp_session=([^;]+)/.exec(cookie)?.[1] ?? "";
    const mine = await call("GET", "/console/api/session", { cookie: token });
    assert.equal((mine.body as { user: { name: string } }).user.name, "周妍");
    const logout = await call("POST", "/console/api/logout", { cookie: token, body: {} });
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  });

  it("数据源与服务列表：两个数据源，五个服务，机密草稿须第二人", async () => {
    const datasources = await alice("GET", "/console/api/datasources");
    assert.deepEqual((datasources.body as { datasources: { id: string; tables: unknown[]; serviceCount: number }[] }).datasources.map((ds) => [ds.id, ds.tables.length, ds.serviceCount]), [["dw_sales", 4, 4], ["ods_crm", 1, 0]]);
    const list = await alice("GET", "/console/api/services");
    const services = (list.body as { services: { id: string; status: string; activeVersion?: number; pendingVersion?: number; needsSecondPerson: boolean; risk: string; expose: { kind: string }[]; calls7d?: number; datasources: string[] }[] }).services;
    const byId = new Map(services.map((service) => [service.id, service]));
    assert.deepEqual([...byId.keys()].sort(), ["customer.contact.detail", "customer.sales.rank", "sales.customer.roster", "sales.region.brief", "sales.region.summary"]);
    assert.deepEqual(byId.get("sales.region.summary") && [byId.get("sales.region.summary")?.status, byId.get("sales.region.summary")?.activeVersion], ["active", 2]);
    assert.equal(byId.get("customer.contact.detail")?.status, "draft");
    assert.equal(byId.get("customer.contact.detail")?.needsSecondPerson, true);
    assert.equal(byId.get("customer.contact.detail")?.risk, "confidential");
    assert.deepEqual(byId.get("customer.contact.detail")?.expose, []);
    assert.deepEqual(byId.get("sales.region.summary")?.expose.map((expose) => expose.kind), ["api", "mcp"]);
    assert.ok((byId.get("sales.region.summary")?.calls7d ?? 0) > 100, "合成的调用历史应计入近 7 天");
    const filtered = await alice("GET", "/console/api/services?ds=ods_crm");
    assert.deepEqual((filtered.body as { services: unknown[] }).services, []);
  });

  it("详情：步骤、入参、用例、依赖方与激活资格因人而异", async () => {
    const detail = (await alice("GET", "/console/api/services/sales.region.summary")).body as {
      version: number; steps: { key: string; id: string; tool: string; layer: string }[]; inputs: { name: string }[]; tests: { name: string }[];
      dependents: { serviceId: string }[]; versions: { version: number; state: string; note?: string }[]; gate: { canActivate: boolean }; xml: string;
    };
    assert.equal(detail.version, 2);
    assert.deepEqual(detail.steps.map((step) => [step.key, step.id, step.tool, step.layer]), [["1", "current", "sql", "datasource"], ["2", "prior", "sql", "datasource"], ["3", "cur_keys", "formula", "memory"], ["4", "prior_keys", "formula", "memory"], ["5", "base", "formula", "memory"], ["6", "target", "sql", "datasource"], ["7", "summary", "formula", "memory"]]);
    assert.deepEqual(detail.inputs.map((input) => input.name), ["months", "region"]);
    assert.deepEqual(detail.tests.map((test) => test.name), ["default-inputs", "east-6-months"]);
    assert.deepEqual(detail.dependents.map((dep) => dep.serviceId), ["sales.region.brief"]);
    assert.deepEqual(detail.versions.map((version) => [version.version, version.state]), [[2, "active"], [1, "retired"]]);
    assert.equal(detail.gate.canActivate, true);
    assert.match(detail.xml, /<protocol xmlns="urn:dsp:protocol:2" id="sales.region.summary">/);
    const contact = (user: string): Promise<boolean> => as(user, "GET", "/console/api/services/customer.contact.detail").then((reply) => (reply.body as { gate: { canActivate: boolean; reasons: string[] } }).gate.canActivate);
    assert.equal(await contact("alice"), false, "创建人不能激活须第二人的版本");
    assert.equal(await contact("carol"), true, "评审角色可以");
    // 决策 D185：机密服务只对负责人、管理员、评审开放——bob（销售）看不到详情，列表里也不出现
    const bobContact = await as("bob", "GET", "/console/api/services/customer.contact.detail");
    assert.equal(bobContact.status, 403);
    assert.match((bobContact.body as { error: { message: string } }).error.message, /无权查看或调试机密服务/);
    const bobList = (await as("bob", "GET", "/console/api/services")).body as { services: Array<{ id: string }> };
    assert.equal(bobList.services.some((item) => item.id === "customer.contact.detail"), false, "销售角色的列表不包含机密服务");
    const contactXml = ((await as("alice", "GET", "/console/api/services/customer.contact.detail")).body as { xml: string }).xml;
    const bobDebug = await as("bob", "POST", "/console/api/debug", { xml: contactXml, inputs: {} });
    assert.equal(bobDebug.status, 403);
    const reasons = (await as("alice", "GET", "/console/api/services/customer.contact.detail")).body as { gate: { reasons: string[]; problems: string[]; hint?: string } };
    assert.deepEqual(reasons.gate.reasons, ["密级为机密"]);
    assert.deepEqual(reasons.gate.problems, ["激活人不能是创建人（alice）"]);
    const missing = await alice("GET", "/console/api/services/nope");
    assert.equal(missing.status, 404);
  });

  it("激活：创建人被拒，评审通过；已生效的版本再激活什么都不做", async () => {
    const denied = await alice("POST", "/console/api/services/customer.contact.detail/activate", { version: 1 });
    assert.equal(denied.status, 403);
    assert.match((denied.body as { error: { hint: string } }).error.hint, /须第二人激活/);
    const done = await as("carol", "POST", "/console/api/services/customer.contact.detail/activate", { version: 1 });
    assert.equal(done.status, 200);
    assert.equal((done.body as { result: { switched: true; version: number } }).result.version, 1);
    const again = await as("bob", "POST", "/console/api/services/customer.contact.detail/activate", { version: 1 });
    assert.equal((again.body as { result: { alreadyActive?: boolean } }).result.alreadyActive, true);
  });

  it("验收不通过：去掉大区入参后，依赖它的旧用例失败，激活被拒并说明是哪条", async () => {
    const converse = await alice("POST", "/console/api/agent/converse", { message: "修改各大区销售汇总：去掉大区入参", draft: { mods: {} } });
    const xml = (converse.body as { xml: string; preview: { tests: unknown[] } }).xml;
    assert.equal((converse.body as { preview: { tests: unknown[] } }).preview.tests.length, 2, "升级草稿沿用已有的验收用例");
    const finished = await alice("POST", "/console/api/agent/finish", { xml, note: "去掉大区入参" });
    assert.equal((finished.body as { version: number; compat: { compatible: boolean } }).version, 3);
    assert.equal((finished.body as { compat: { compatible: boolean } }).compat.compatible, false);
    const blocked = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 3 });
    assert.equal(blocked.status, 500);
    const error = (blocked.body as { error: { code: string; message: string; hint: string } }).error;
    assert.equal(error.code, "SEMANTIC");
    assert.match(error.message, /验收用例未全部通过/);
    assert.match(error.hint, /east-6-months/);
  });

  it("不兼容升级：先拦下，确认后切换并重跑依赖方用例；兼容升级直接切换", async () => {
    // v3 的用例过不了：接受破坏性变更也救不了验收
    const incompatible = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 3, acceptBreaking: true });
    assert.equal(incompatible.status, 500);
    assert.match((incompatible.body as { error: { message: string } }).error.message, /验收用例未全部通过/);
    const compatible = (await alice("POST", "/console/api/agent/converse", { message: "修改各大区销售汇总：加 5 分钟缓存", draft: { mods: {} } })).body as { xml: string; draft: { mods: unknown } };
    // 页面在完成时把这一轮的草稿一起交上去，下一次升级才会在它的基础上改
    assert.match(compatible.xml, /<policies cacheTtl="5m"\/>/, "加缓存只动缓存，不顺手改超时");
    const saved = await alice("POST", "/console/api/agent/finish", { xml: compatible.xml, fixed: { inputs: { months: 12 }, label: "调试固化：默认入参", rowsMin: 1, rowsMax: 10 }, note: "缓存 5 分钟", draft: compatible.draft });
    assert.equal((saved.body as { version: number }).version, 3, "未激活的草稿被新草稿覆盖");
    const activated = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 3 });
    assert.equal((activated.body as { result: { switched: boolean; compatible: boolean; previousVersion: number } }).result.compatible, true);
    assert.equal((activated.body as { result: { previousVersion: number } }).result.previousVersion, 2);

    const changed = (await alice("POST", "/console/api/agent/converse", { message: "修改各大区销售汇总：默认看近 6 个月", draft: { mods: {} } })).body as { xml: string; changes: { id: string; what: string }[] };
    assert.deepEqual(changed.changes.map((change) => change.id), ["months"]);
    const v4 = await alice("POST", "/console/api/agent/finish", { xml: changed.xml, fixed: { inputs: { months: 6 }, label: "调试固化：近 6 个月", rowsMin: 1, rowsMax: 20 }, note: "默认近 6 个月" });
    assert.equal((v4.body as { compat: { breaking: string[] } }).compat.breaking.length, 1);
    const v4Detail = (await alice("GET", "/console/api/services/sales.region.summary?version=4")).body as { tests: { name: string }[] };
    assert.deepEqual(v4Detail.tests.map((test) => test.name), ["default-inputs", "east-6-months", "debug-run"], "升级带来的调试固化用例被新的那条替换，不越积越多");
    const held = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 4 });
    assert.equal((held.body as { result: { switched: false; reason: string } }).result.reason, "incompatible");
    const detail = (await alice("GET", "/console/api/services/sales.region.summary?version=4")).body as { versions: { version: number; pending?: unknown }[] };
    assert.ok(detail.versions.find((version) => version.version === 4)?.pending !== undefined, "被拦下的升级带待确认标记");
    const accepted = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 4, acceptBreaking: true });
    const final = accepted.body as { result: { switched: boolean; compatible: boolean; retested: { serviceId: string; ok: boolean }[] }; message: string };
    assert.equal(final.result.switched, true);
    assert.equal(final.result.compatible, false);
    assert.deepEqual(final.result.retested, [{ serviceId: "sales.region.brief", ok: true, failures: [] }]);
    assert.match(final.message, /不兼容升级/);
  });

  it("创建流：对话生成 → 调试（成功、入参越界）→ 完成并固化用例 → 激活 → 试调用与 MCP 调用", async () => {
    const hello = (await alice("POST", "/console/api/agent/converse", { message: "你好", draft: { mods: {} } })).body as { reply: string; xml?: string; suggestions: string[] };
    assert.equal(hello.xml, undefined);
    assert.match(hello.reply, /离线规则版/);
    assert.ok(hello.suggestions.length >= 4);
    const created = (await alice("POST", "/console/api/agent/converse", { message: "客户活动汇总，统计最近 90 天，可以按客户筛选", draft: { mods: {} } })).body as {
      reply: string; mode: string; xml: string; draft: { template: string; mods: { daysDefault: number } }; spec: { k: string }[]; preview: { issues: unknown[]; inputs: { name: string }[] };
    };
    assert.equal(created.mode, "create");
    assert.equal(created.draft.template, "crmActivity");
    assert.equal(created.draft.mods.daysDefault, 90);
    assert.equal(created.preview.issues.length, 0);
    assert.match(created.reply, /离线规则版/);
    const tuned = (await alice("POST", "/console/api/agent/converse", { message: "每周一早上九点定时生成，再加个季度趋势", draft: created.draft })).body as { xml: string; missed: string[]; understood: string[] };
    assert.deepEqual(tuned.understood, ["每周一 9 点定时生成"]);
    assert.deepEqual(tuned.missed, ["再加个季度趋势"]);
    assert.match(tuned.xml, /<schedule cron="0 9 \* \* 1" tz="Asia\/Shanghai">/);

    const ok = await alice("POST", "/console/api/debug", { xml: tuned.xml, inputs: { days: 30, customer: "C001" } });
    const debug = ok.body as { status: string; steps: { id: string; status: string; rows: number }[]; outputs: { name: string; rowCount: number }[] };
    assert.equal(debug.status, "ok");
    assert.deepEqual(debug.steps.map((step) => [step.id, step.status]), [["activity", "ok"], ["summary", "ok"]]);
    assert.ok((debug.outputs[0]?.rowCount ?? 0) >= 1);
    assert.deepEqual(debug.outputs.map((sample) => sample.name), ["items（来自 summary）"], "同一份产物按引用名登记了两遍，调试面板只展示一次");
    const bad = await alice("POST", "/console/api/debug", { xml: tuned.xml, inputs: { days: 900 } });
    const invalid = bad.body as { status: string; inputs: unknown; issues: { code: string; message: string; hint: string }[] };
    assert.equal(invalid.status, "invalid");
    assert.deepEqual(invalid.inputs, { days: 900 }, "没通过校验时也显示这次提交的入参");
    assert.equal(invalid.issues[0]?.code, "INPUT");
    assert.match(invalid.issues[0]?.hint ?? "", /1 到 365/);
    const callsBefore = (await alice("GET", "/console/api/calls?serviceId=crm.activity.summary")).body as { calls: unknown[] };
    assert.equal(callsBefore.calls.length, 0, "调试不写调用记录");

    const finished = await alice("POST", "/console/api/agent/finish", { xml: tuned.xml, fixed: { inputs: { days: 30, customer: "C001" }, label: "调试固化：C001 近 30 天", rowsMin: 1, rowsMax: 50 }, note: "由对话生成" });
    const finish = finished.body as { serviceId: string; version: number; mode: string; next: string };
    assert.deepEqual([finish.serviceId, finish.version, finish.mode], ["crm.activity.summary", 1, "create"]);
    assert.match(finish.next, /激活/);
    const newDetail = (await alice("GET", "/console/api/services/crm.activity.summary?version=1")).body as { tests: { name: string }[] };
    assert.deepEqual(newDetail.tests.map((test) => test.name), ["debug-run"], "调试固化的用例有固定的名字");
    const activated = await alice("POST", "/console/api/services/crm.activity.summary/activate", { version: 1 });
    assert.equal((activated.body as { result: { switched: boolean } }).result.switched, true);

    const tried = await alice("POST", "/console/api/call", { path: "/v1/crm/activity-summary", query: { days: "60" } });
    const tryCall = tried.body as { status: number; runId?: string; body: { items: unknown[] } };
    assert.equal(tryCall.status, 200);
    assert.ok(tryCall.runId !== undefined);
    assert.ok((tryCall.body.items?.length ?? 0) > 0);
    const badCall = await alice("POST", "/console/api/call", { path: "/v1/crm/activity-summary", query: { days: "999" } });
    assert.equal((badCall.body as { status: number }).status, 400);
    assert.equal(((badCall.body as { body: { error: { code: string } } }).body).error.code, "INPUT");

    const tools = (await alice("GET", "/console/api/mcp/tools")).body as { tools: { name: string; serviceId: string }[] };
    assert.ok(tools.tools.some((tool) => tool.name === "crm_activity_summary" && tool.serviceId === "crm.activity.summary"));
    const invoked = await alice("POST", "/console/api/mcp/call", { tool: "crm_activity_summary", args: { days: 20 } });
    assert.equal((invoked.body as { ok: boolean }).ok, true);

    const calls = (await alice("GET", "/console/api/calls?serviceId=crm.activity.summary")).body as { calls: { trigger: string; status: string; steps: { tool: string }[] }[] };
    assert.deepEqual(calls.calls.map((callRow) => callRow.trigger).sort(), ["api", "api", "mcp"], "两次试调用（一次入参越界）与一次 MCP 调用各记一条");
    assert.deepEqual(calls.calls.map((callRow) => callRow.status), ["ok", "error", "ok"], "新的在前：MCP、入参越界的试调用、成功的试调用");
    assert.deepEqual(calls.calls[0]?.steps.map((step) => step.tool), ["sql", "formula"], "调用记录里能查到每一步的工具");
  });

  it("导出类服务：产物是文件时调试固化不断言行数，能激活；接口按 returns 直接给文件，不进结果缓存", async () => {
    const xml = `<protocol xmlns="urn:dsp:protocol:2" id="sales.region.export">
  <meta name="各大区销售导出" description="按大区汇总近 N 个完整月的销售额，导出成 CSV"/>
  <inputs><param name="months" type="integer" label="统计月数" default="6" range="1,24"/></inputs>
  <flow>
    <step id="summary" tool="sql" datasource="dw_sales" maxRows="1000">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
        <order by="sales_amt desc"/>
      </query>
    </step>
    <step id="report" tool="render" from="summary" to="csv">
      <out name="report" type="file" media="text/csv"/>
    </step>
  </flow>
  <outputs><output name="report" from="report.report" as="download"/></outputs>
  <expose><api method="GET" path="/v1/sales/region-export" returns="report"/></expose>
  <policies cacheTtl="5m"/>
</protocol>
`;
    // 页面在产物不是表格时不给行数（见 create.ts 的 finish）；接口上不给行数就是不断言行数
    const saved = await alice("POST", "/console/api/agent/finish", { xml, fixed: { inputs: {}, label: "调试固化：默认入参" }, note: "由对话生成" });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const detail = (await alice("GET", "/console/api/services/sales.region.export")).body as { tests: { name: string; expects: string[] }[]; versions: { xml: string }[] };
    assert.deepEqual(detail.tests.map((test) => test.expects), [["from report.report"]], "只要求运行成功、产物存在");
    assert.doesNotMatch(detail.versions[0]?.xml ?? "", /rowsMin/, "用例里没有行数断言");
    const activated = await alice("POST", "/console/api/services/sales.region.export/activate", { version: 1 });
    assert.equal(activated.status, 200, JSON.stringify(activated.body));
    const download = (await alice("GET", "/v1/sales/region-export")) as Reply & { headers: Headers };
    assert.equal(download.status, 302, "接口跳到文件地址");
    const location = download.headers.get("location") ?? "";
    assert.match(location, /\/dsp\/files\/[0-9a-f]+$/, location);
    const file = await call("GET", location.replace(base, ""), { cookie: "alice-token", raw: true });
    assert.equal(file.status, 200);
    assert.match(file.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(String(file.body), /^region_code,sales_amt\r?\neast,/);
    assert.notEqual(file.headers.get("x-dsp-cache"), "hit");
    const fact = (await alice("GET", "/console/api/services/sales.region.export")).body as { facts: { downloadOutput?: boolean } };
    assert.equal(fact.facts.downloadOutput, true, "页面据此写“不缓存（有下载类输出）”");
  });

  it("回不去的时候有路可走：一键回退只回到兼容的旧版本；不兼容的旧版本可以显式激活，要先确认接受变更", async () => {
    const changed = (await alice("POST", "/console/api/agent/converse", { message: "修改客户销售排行：默认统计近 6 个月", draft: { mods: {} } })).body as { xml: string; compat?: unknown };
    const saved = await alice("POST", "/console/api/agent/finish", { xml: changed.xml, fixed: { inputs: { months: 6 }, label: "调试固化：近 6 个月", rowsMin: 1, rowsMax: 10 }, note: "默认近 6 个月" });
    assert.equal((saved.body as { compat: { compatible: boolean } }).compat.compatible, false, "改默认值是不兼容升级");
    const version = (saved.body as { version: number }).version;
    const up = await alice("POST", "/console/api/services/customer.sales.rank/activate", { version, acceptBreaking: true });
    assert.equal((up.body as { result: { compatible: boolean } }).result.compatible, false);
    const back = await alice("POST", "/console/api/services/customer.sales.rank/rollback");
    assert.equal(back.status, 409);
    assert.match((back.body as { error: { message: string; hint: string } }).error.hint, /显式激活某个旧版本/, "没有兼容的旧版本时一键回退被拒，并指路");
    const detail = (await alice("GET", "/console/api/services/customer.sales.rank")).body as { rollbackTo?: number; versions: { version: number; state: string; activatable: boolean }[] };
    assert.equal(detail.rollbackTo, undefined, "页面上「回退到上一版」不可点");
    assert.equal(detail.versions.find((item) => item.version === 1)?.activatable, true, "旧版本在版本页签里有「激活此版本」");
    const refused = await alice("POST", "/console/api/services/customer.sales.rank/activate", { version: 1 });
    assert.equal((refused.body as { result: { switched: boolean } }).result.switched, false, "不兼容的旧版本不确认就不能激活");
    assert.match((refused.body as { message: string }).message, /没有切换/);
    const again = await alice("POST", "/console/api/services/customer.sales.rank/activate", { version: 1, acceptBreaking: true });
    const result = (again.body as { result: { switched: boolean; compatible: boolean; previousVersion: number } }).result;
    assert.deepEqual(result, { ...result, switched: true, compatible: false, previousVersion: version }, "显式激活旧版本：从当前版本切回去");
    const call = await fetch(`${base}/v1/customer/sales-rank?topN=1`, { headers: { cookie: "dsp_session=alice-token" } });
    assert.equal(call.status, 200, "切回旧版本后接口照常");
  });

  it("试调用带文件入参：先上传再给句柄，POST 的入参进请求体；枚举入参取值不在清单里被拒", async () => {
    const uploaded = await fetch(`${base}/dsp/files?name=roster.csv`, { method: "POST", headers: { cookie: "dsp_session=alice-token", "content-type": "text/csv" }, body: "customer_code,customer_name\nC001,示例甲公司\nC002,示例乙公司\nC003,示例丙公司\n" });
    assert.equal(uploaded.status, 201);
    const handle = ((await uploaded.json()) as { handle: string }).handle;
    const tried = await alice("POST", "/console/api/call", { path: "/v1/sales/customer-roster", query: {}, method: "POST", body: { roster: { handle }, months: 3 } });
    const tryCall = tried.body as { status: number; body: { items: unknown[] } };
    assert.equal(tryCall.status, 200);
    assert.equal(tryCall.body.items?.length, 3, "名单里三个客户都比对上了");
    const missing = await alice("POST", "/console/api/call", { path: "/v1/sales/customer-roster", query: {}, method: "POST", body: { months: 3 } });
    assert.equal((missing.body as { status: number }).status, 400);

    const mars = await alice("GET", "/v1/sales/region-summary?months=6&region=mars");
    assert.equal(mars.status, 400, "本机演示给了枚举维度的取值，清单外的值和内网一样被拒");
    assert.match(((mars.body as { error: { message: string } }).error).message, /region/);
    assert.equal((await alice("GET", "/v1/sales/region-summary?months=6&region=east")).status, 200);
  });

  it("禁用、启用、回退与手动触发定时", async () => {
    const disabled = await alice("POST", "/console/api/services/sales.region.brief/disable", {});
    assert.equal((disabled.body as { result: { service: { enabled: boolean } } }).result.service.enabled, false);
    const blocked = await alice("POST", "/console/api/call", { path: "/v1/sales/region-brief" });
    assert.equal((blocked.body as { status: number }).status, 409);
    const enabled = await alice("POST", "/console/api/services/sales.region.brief/enable", {});
    assert.equal((enabled.body as { result: { enabled: boolean } }).result.enabled, true);
    const run = await alice("POST", "/console/api/services/sales.region.brief/run-schedule", {});
    assert.equal((run.body as { result: { status: string } }).result.status, "ok");
    // 决策 D170：撤销上次发布的默认目标是切换前的上一版本 v3，但 v3 与当前版本（v4 改了默认值）不兼容：拒绝并提示显式激活旧版本
    const refused = await alice("POST", "/console/api/services/sales.region.summary/rollback", {});
    assert.equal(refused.status, 409);
    assert.match((refused.body as { error: { message: string } }).error.message, /不能回退到切换前的版本 v3：与当前版本的入参或输出不兼容/);
    assert.equal(((await alice("GET", "/console/api/services/sales.region.summary")).body as { rollbackTo?: number }).rollbackTo, undefined, "切换前的版本不兼容时，详情不告诉页面可以回退到哪");
    const back = await alice("POST", "/console/api/services/sales.region.summary/activate", { version: 3, acceptBreaking: true });
    assert.equal((back.body as { result: { switched: boolean } }).result.switched, true);
    assert.equal(((await alice("GET", "/console/api/services/sales.region.summary")).body as { rollbackTo?: number }).rollbackTo, undefined, "v3 的切换前版本是 v4，v4 不兼容：不能一键回退，走「激活此版本」");
    const rolled = await alice("POST", "/console/api/services/sales.region.summary/rollback", {});
    assert.equal(rolled.status, 409, "撤销上次发布的目标 v4 不兼容：拒绝，不静默挑 v2");
    assert.match((rolled.body as { error: { message: string } }).error.message, /不能回退到切换前的版本 v4/);
    const forbidden = await as("bob", "POST", "/console/api/services/sales.region.summary/disable", {});
    assert.equal(forbidden.status, 403, "不是负责人也不是管理员，不能禁用");
  });

  it("监控、调用记录与审计", async () => {
    const monitor = (await as("bob", "GET", "/console/api/monitor")).body as {
      calls: number; nestedCalls: number; errors: number; byCode: { code: string; label: string }[];
      byService: { name: string; calls: number; nested: number }[]; buckets: { calls: number }[]; bucket: string;
    };
    assert.ok(monitor.calls > 100);
    assert.ok(monitor.errors > 0);
    assert.ok(monitor.byCode.length > 0 && monitor.byCode[0]?.label === "入参不合法");
    assert.ok(monitor.byService.some((service) => service.name === "各大区销售汇总" && service.calls > 0));
    assert.equal(monitor.bucket, "day");
    // 指标卡、趋势图、服务排行是同一个口径：对外调用 + 嵌套调用 = 各服务调用次数之和
    const all = monitor.byService.reduce((sum, service) => sum + service.calls, 0);
    assert.equal(monitor.calls + monitor.nestedCalls, all);
    assert.equal(monitor.byService.reduce((sum, service) => sum + service.nested, 0), monitor.nestedCalls);
    assert.equal(monitor.buckets.reduce((sum, bucket) => sum + bucket.calls, 0), monitor.calls, "趋势图各桶加起来等于指标卡上的调用次数");
    const day = await alice("GET", `/console/api/monitor?serviceId=sales.region.summary&from=${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}`);
    assert.equal((day.body as { bucket: string }).bucket, "hour");
    const calls = (await alice("GET", "/console/api/calls?serviceId=sales.region.brief&limit=5")).body as { note: string; calls: { steps: { tool: string }[]; callerServiceName?: string }[] };
    assert.match(calls.note, /合成的演示数据/);
    assert.ok(calls.calls.length > 0);
    const nested = (await alice("GET", "/console/api/calls?serviceId=sales.region.summary&limit=200")).body as { calls: { callerServiceId?: string; callerServiceName?: string }[] };
    assert.ok(nested.calls.some((callRow) => callRow.callerServiceName === "各大区销售简报"), "嵌套调用的记录带调用方");
    const audit = (await alice("GET", "/console/api/audit?limit=200")).body as { audit: { type: string; serviceName: string; actorId: string }[] };
    assert.ok(audit.audit.some((event) => event.type === "activate" && event.serviceName === "客户联系明细" && event.actorId === "周妍"));
    // 决策 D170：控制台流程里一键回退被拒（不兼容），注册表层仍有成功回退的审计（见 registry.test.ts）；这里核对升级审计
    assert.ok(audit.audit.some((event) => event.type === "upgrade" && event.serviceName === "各大区销售汇总"));
  });

  it("MCP 入口：initialize、未登录 401、tools/list、tools/call、入参错误、未知方法", async () => {
    // 握手也要登录：没带凭据的 initialize 是 401
    const anonymousInit = await call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 9, method: "initialize", params: {} } });
    assert.equal(anonymousInit.status, 401);
    const init = await call("POST", "/mcp", { cookie: "alice-token", body: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } });
    const hello = init.body as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: { tools: unknown } } };
    assert.equal(hello.result.protocolVersion, "2025-06-18");
    assert.equal(hello.result.serverInfo.name, "dsp");
    assert.ok(hello.result.capabilities.tools !== undefined);
    const anonymous = await call("POST", "/mcp", { body: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    assert.equal(anonymous.status, 401);
    const list = await call("POST", "/mcp", { cookie: "bob-token", body: { jsonrpc: "2.0", id: 3, method: "tools/list" } });
    const tools = (list.body as { result: { tools: { name: string; inputSchema: { type: string } }[] } }).result.tools.map((tool) => tool.name);
    assert.deepEqual(tools, ["crm_activity_summary", "customer_sales_rank", "sales_region_summary"]);
    const invoked = await call("POST", "/mcp", { cookie: "bob-token", body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 6, region: "east" } } } });
    const result = invoked.body as { result: { content: { type: string }[]; structuredContent: { items: unknown[] }; isError: boolean; _meta: { runId: string } } };
    assert.equal(result.result.isError, false);
    assert.equal(result.result.structuredContent.items.length, 1);
    assert.ok(result.result._meta.runId !== undefined);
    const badInput = await call("POST", "/mcp", { cookie: "bob-token", body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 99 } } } });
    assert.equal((badInput.body as { error: { code: number; data: { code: string } } }).error.code, -32602);
    assert.equal((badInput.body as { error: { data: { code: string } } }).error.data.code, "INPUT");
    const unknown = await call("POST", "/mcp", { cookie: "bob-token", body: { jsonrpc: "2.0", id: 6, method: "resources/list" } });
    assert.equal((unknown.body as { error: { code: number } }).error.code, -32601);
    const get = await call("GET", "/mcp");
    assert.equal(get.status, 405);
    const batch = await call("POST", "/mcp", { cookie: "bob-token", body: [{ jsonrpc: "2.0", id: 7, method: "ping" }] });
    assert.equal(batch.status, 400);
    const notified = await call("POST", "/mcp", { cookie: "bob-token", body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    assert.equal(notified.status, 202);
  });

  it("对话流式（SSE）：探索语义的话按序看到阶段、正文与每轮产物，最后是 result（决策 D155）", async () => {
    const fakeAgent: ConsoleAgent = {
      info: { kind: "model", label: "假模型", description: "只用于流式测试", style: "query", model: "fake" },
      converse: async (_state, _message, _draft, onProgress) => {
        onProgress?.({ kind: "stage", stage: "thinking", round: 1 });
        onProgress?.({ kind: "text", text: "先看看环境里有哪些表" });
        onProgress?.({ kind: "artifact", round: 1 });
        return { reply: "环境里可用的表和字段我列在下面。", draft: { mods: {} }, understood: [], missed: [], suggestions: [] };
      },
    };
    const handle = await startConsole({ port: 0, history: false, agent: fakeAgent });
    try {
      const response = await fetch(`${handle.url}/console/api/agent/converse`, {
        method: "POST",
        headers: { cookie: "dsp_session=alice-token", "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ message: "现在哪些数据能用？", draft: { mods: {} } }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      const text = await response.text();
      const at = (marker: string): number => {
        const index = text.indexOf(marker);
        assert.ok(index >= 0, `应有 ${marker}`);
        return index;
      };
      assert.ok(at("event: stage") < at("event: text"), "先阶段后正文");
      assert.match(text, /data: \{"kind":"stage","stage":"thinking","round":1\}/);
      assert.match(text, /event: text[\s\S]*先看看环境里有哪些表/);
      assert.match(text, /event: artifact/);
      const resultAt = at("event: result");
      assert.match(text.slice(resultAt), /环境里可用的表和字段/);
      assert.ok(text.indexOf("event: error") < 0, "没有错误事件");
      // 会话记录（决策 D156）：流式对话也记进历史，能按服务筛出来
      const historyResponse = await fetch(`${handle.url}/console/api/agent/history`, { headers: { cookie: "dsp_session=alice-token" } });
      const history = (await historyResponse.json()) as { turns: Array<{ message: string; reply: string }> };
      assert.ok(history.turns.some((turn) => turn.message === "现在哪些数据能用？"), "这一轮进了会话记录");
      assert.match(history.turns[0]?.reply ?? "", /环境里可用的表和字段/);
    } finally {
      await handle.close();
    }
  });

  it("单点登录框架（D165）：session 暴露配置、login 跳转、callback 换票、logout 跳转、页面登录被门禁", async () => {
    const fakeSso: SsoProvider = {
      name: "fake-w3",
      isConfigured: () => true,
      buildAuthorizeUrl: ({ returnTo, state }) => `https://w3.example/authorize?redirect=${returnTo}&state=${state}`,
      buildLogoutUrl: ({ returnTo }) => `https://w3.example/logout?back=${returnTo}`,
      async authenticate() {
        return null;
      },
      async callback(input) {
        const code = input.query.code;
        if (Array.isArray(code) || code === undefined) return null;
        return { user: { id: "s00807290", roles: [], isAdmin: true }, token: `ticket-${code}` };
      },
    };
    const handle = await startConsole({ port: 0, history: false, sso: fakeSso });
    try {
      // session 暴露配置与登录路径（用本实例的地址，不用共享实例）
      const seen = await fetch(`${handle.url}/console/api/session`);
      const ssoView = ((await seen.json()) as { sso: { configured: boolean; login: string } }).sso;
      assert.equal(ssoView.configured, true);
      assert.match(ssoView.login, /\/console\/api\/sso\/login$/);
      // 发起登录：302 到提供方 authorize，带 state
      const start = await fetch(`${handle.url}/console/api/sso/login?back=%23%2Fservices`, { redirect: "manual" });
      assert.equal(start.status, 302);
      const location = start.headers.get("location") ?? "";
      assert.match(location, /^https:\/\/w3\.example\/authorize\?/);
      const state = /state=([^&]+)/.exec(location)?.[1];
      assert.ok(state !== undefined && state !== "", "带防 CSRF 的 state");
      // 回调换票：校验 state → 下发会话 Cookie → 跳回
      const done = await fetch(`${handle.url}/console/api/sso/callback?state=${state}&code=c1`, { redirect: "manual" });
      assert.equal(done.status, 302);
      assert.equal(done.headers.get("location"), "/console/#/services", "hash 回跳补成站内绝对路径，避免浏览器解析成回调自身");
      assert.match(done.headers.get("set-cookie") ?? "", /dsp_session=ticket-c1/);
      // state 只能用一次；没有 state 或错 state 一律 400
      const reused = await fetch(`${handle.url}/console/api/sso/callback?state=${state}&code=c1`, { redirect: "manual" });
      assert.equal(reused.status, 400);
      // 页面登录被门禁：生产没给 devLogin 时一律 400
      const pageLogin = await fetch(`${handle.url}/console/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "alice" }) });
      assert.equal(pageLogin.status, 400);
      // 登出：302 到提供方登出地址并清会话 Cookie
      const out = await fetch(`${handle.url}/console/api/sso/logout`, { method: "POST", redirect: "manual" });
      assert.equal(out.status, 302);
      assert.match(out.headers.get("location") ?? "", /^https:\/\/w3\.example\/logout\?/);
      assert.match(out.headers.get("set-cookie") ?? "", /dsp_session=;.*Max-Age=0/);
    } finally {
      await handle.close();
    }
  });

  it("内网联调登录（决策 D178）：提供方有 devLogin 时 session 暴露 devLogin=true；只开 devLogin、没配 SSO 时不报错也不空白", async () => {
    // 只开平台测试登录（configured=false，devLogin 有实现）：登录页显示内网账号输入框
    const devOnly: SsoProvider = {
      name: "fake-intranet-dev",
      isConfigured: () => false,
      buildAuthorizeUrl: () => null,
      buildLogoutUrl: () => null,
      async authenticate() {
        return null;
      },
      async devLogin(account) {
        return account === "s00807290" ? { user: { id: "s00807290", name: "张工", title: "数据工程师", roles: [], isAdmin: true }, token: `dev-${account}` } : null;
      },
      devAccounts: () => ["s00807290", "s00807291"],
    };
    const h1 = await startConsole({ port: 0, history: false, sso: devOnly });
    try {
      const view = ((await (await fetch(`${h1.url}/console/api/session`)).json()) as { sso: { configured: boolean; login?: string; devLogin?: boolean; devAccounts?: string[] } }).sso;
      assert.equal(view.configured, false);
      assert.equal(view.devLogin, true);
      assert.deepEqual(view.devAccounts, ["s00807290", "s00807291"], "可用账号清单经 session 暴露给登录页");
      assert.equal("login" in view && view.login !== undefined, false);
    } finally {
      await h1.close();
    }
    // 配了 SSO 且有 devLogin：两个入口都在；页面登录走提供方的 devLogin 换令牌
    const both: SsoProvider = {
      ...devOnly,
      isConfigured: () => true,
      buildAuthorizeUrl: ({ returnTo, state }) => `https://w3.example/authorize?redirect=${returnTo}&state=${state}`,
    };
    const h2 = await startConsole({ port: 0, history: false, sso: both });
    try {
      const view = ((await (await fetch(`${h2.url}/console/api/session`)).json()) as { sso: { configured: boolean; login?: string; devLogin?: boolean } }).sso;
      assert.equal(view.configured, true);
      assert.equal(view.devLogin, true);
      assert.match(view.login ?? "", /\/console\/api\/sso\/login$/);
      const login = await fetch(`${h2.url}/console/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "s00807290" }) });
      assert.equal(login.status, 200);
      assert.match(login.headers.get("set-cookie") ?? "", /dsp_session=dev-s00807290/);
      const wrong = await fetch(`${h2.url}/console/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "nobody" }) });
      assert.equal(wrong.status, 400);
      const wrongBody = (await wrong.json()) as { error: { hint?: string; message: string } };
      assert.match(wrongBody.error.hint ?? "", /可用账号：s00807290、s00807291/, "账号不对时提示列出可用账号");
    } finally {
      await h2.close();
    }
  });

  it("鉴权拦截器与登录跳转（决策 D179）：登录页链接进 session；自定 CookieAuthProvider 按 Cookie 认人；演示登录开关整段跳过", async () => {
    // 登录页链接（DSP_LOGIN_URL）在 session 的 sso 里暴露给前端登录跳转页
    const h1 = await startConsole({ port: 0, history: false, platform: { loginUrl: "https://sso.example/login?back={back}" } });
    try {
      const view = ((await (await fetch(`${h1.url}/console/api/session`)).json()) as { sso: { loginUrl?: string } }).sso;
      assert.equal(view.loginUrl, "https://sso.example/login?back={back}");
      const anon = await fetch(`${h1.url}/console/api/services`);
      assert.equal(anon.status, 401, "没带 Cookie 的受保护接口被拦截器拦下");
    } finally {
      await h1.close();
    }

    // 自定 CookieAuthProvider：按传入 Cookie 认人（内网实现同一个接口就能接上）
    const provider: CookieAuthProvider = {
      name: "test-sso",
      async authenticate(input) {
        return input.cookies["sso_ticket"] === "ok" ? { id: "u-9", roles: [], isAdmin: true, credentials: {} } : null;
      },
    };
    const h2 = await startConsole({ port: 0, history: false, platform: { cookieAuth: provider } });
    try {
      const denied = await fetch(`${h2.url}/console/api/services`, { headers: { cookie: "sso_ticket=bad" } });
      assert.equal(denied.status, 401);
      const ok = await fetch(`${h2.url}/console/api/services`, { headers: { cookie: "sso_ticket=ok" } });
      assert.equal(ok.status, 200);
      assert.equal(((await ok.json()) as { services: unknown[] }).services.length, 5);
    } finally {
      await h2.close();
    }

    // 演示登录开关：不跳登录页、不走鉴权拦截器——不带 Cookie 也按演示管理员（alice）用
    const h3 = await startConsole({ port: 0, history: false, platform: { demoLogin: true } });
    try {
      const session = (await (await fetch(`${h3.url}/console/api/session`)).json()) as { user: { id: string; isAdmin: boolean } | null };
      assert.equal(session.user?.id, "alice");
      assert.equal(session.user?.isAdmin, true);
      assert.equal((await fetch(`${h3.url}/console/api/services`)).status, 200);
      assert.equal((await fetch(`${h3.url}/v1/sales/region-summary?months=6`)).status, 200, "数据接口也不拦截");
      const init = await fetch(`${h3.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
      assert.equal(init.status, 200, "MCP 也不拦截");
    } finally {
      await h3.close();
    }
  });
});
