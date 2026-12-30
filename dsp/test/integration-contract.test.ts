// 对接契约修订的专项测试（决策 D142–D145）：
// authorizeSql 的 SQL 重写、精确语义目录、源侧截断标记、控制台会话端口与宿主契约（Cookie 名、路径前缀、反代信任）。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { PlanStep } from "../src/protocol/plan.ts";
import { sqlTool } from "../src/tools/sql.ts";
import type { SqlRewriteRequest } from "../src/platform/ports.ts";
import { platformOptionsFromEnv, PLATFORM_ENV } from "../src/platform/config.ts";
import { createAuthenticator, createFakeSession } from "../src/platform/local/memory-ports.ts";
import { createIntranetSession } from "../src/platform/intranet/auth.ts";
import { consoleUserOf, denyCrossSite, loginCookie, logoutCookie } from "../src/adapters/console/session.ts";
import { consoleSemanticsPort } from "../src/adapters/console/semantics.ts";
import { createConsoleGateway } from "../src/adapters/console/router.ts";
import { normalizeBack } from "../src/adapters/console/sso-routes.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { GatewayRequest } from "../src/gateway/types.ts";
import { isSecureRequest, isTrustedProxy } from "../src/platform/session.ts";
import { FileRegistry, deliver } from "../src/gateway/deliver.ts";
import type { DeliverInput } from "../src/gateway/deliver.ts";
import type { Plan } from "../src/protocol/plan.ts";
import type { FileRef, Product } from "../src/core/types.ts";
import { FakePermissionPort, FakeQueryPort, expectDsp, makeCall, makeRuntime, makeStep, ordersTable, queryWithTables, rowsTable } from "./tools-helpers.ts";

// ───────────── 步骤与请求 ─────────────

type SqlBody = Extract<PlanStep["body"], { kind: "sql" }>;

const SQL = "SELECT id, region, amount FROM orders WHERE amount > 50";

function sqlStep(body: Partial<SqlBody> = {}): PlanStep {
  return makeStep("sql", {
    kind: "sql",
    renderSql: () => SQL,
    dialect: "mysql",
    datasource: "dw",
    maxRows: 500,
    onTruncate: "error",
    tables: ["orders"],
    columns: { orders: ["id", "region", "amount"] },
    ...body,
  } as SqlBody);
}

const request = (path: string, extra: Partial<GatewayRequest> = {}): GatewayRequest => ({
  method: "GET",
  path,
  query: {},
  headers: {},
  cookies: {},
  ...extra,
});

/** 用给定对端地址打 MCP 入口；走到更深层（状态为 0）说明没被回环守卫拒绝。 */
async function mcpStatus(gateway: ReturnType<typeof createConsoleGateway>, remoteAddress: string): Promise<number> {
  try {
    const out = await gateway.handle(request("/dsp/mcp", { method: "POST", headers: { host: "evil.example.com" }, remoteAddress }));
    return (out as { status: number }).status;
  } catch {
    return 0;
  }
}

describe("D142：数据权限的 SQL 重写（authorizeSql）", () => {
  test("适配器给了重写语句就用它执行，表级 check 不再调用", async () => {
    const permission = new FakePermissionPort();
    const rewrites: SqlRewriteRequest[] = [];
    permission.authorizeSql = async (req) => {
      rewrites.push(req);
      return { allowed: true, sql: `${req.sql} AND tenant_id = 7` };
    };
    const query = queryWithTables({ orders: ordersTable });
    const rt = makeRuntime({ ports: { query, permission } });
    const result = await sqlTool.run(makeCall(sqlStep(), { rt }));

    assert.deepEqual(result.products.out, ordersTable);
    const executed = query.calls[0];
    assert.ok(executed !== undefined);
    assert.equal(executed.sql, `${SQL} AND tenant_id = 7`, "执行的应是平台重写后的语句");
    const rewrite = rewrites[0];
    assert.ok(rewrite !== undefined);
    assert.equal(rewrite.sql, SQL, "重写前给平台的是渲染好的原句");
    assert.equal(rewrite.datasource, "dw");
    assert.deepEqual(rewrite.tables, [{ table: "orders", columns: ["id", "region", "amount"] }]);
    assert.equal(permission.calls.length, 0, "走了 authorizeSql 就不再走表级 check");
  });

  test("拒绝即不执行，原因带出来", async () => {
    const permission = new FakePermissionPort();
    permission.authorizeSql = async () => ({ allowed: false, denyReason: "行级权限不足：该主体只可见本部门数据" });
    const query = new FakeQueryPort();
    const rt = makeRuntime({ ports: { query, permission } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN");
    assert.match(error.message, /行级权限不足/);
    assert.equal(query.calls.length, 0);
  });

  test("授权服务出错按拒绝处理（fail-closed），不执行", async () => {
    const permission = new FakePermissionPort();
    permission.authorizeSql = async () => {
      throw new Error("auth service down");
    };
    const query = new FakeQueryPort();
    const rt = makeRuntime({ ports: { query, permission } });
    await expectDsp(async () => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN");
    assert.equal(query.calls.length, 0);
  });

  test("没实现 authorizeSql 的适配器回退到表级 check（老契约）", async () => {
    const permission = new FakePermissionPort();
    permission.denied = { orders: "没给授权" };
    const query = new FakeQueryPort();
    const rt = makeRuntime({ ports: { query, permission } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN");
    assert.match(error.message, /orders/);
    assert.equal(permission.calls.length, 1, "回退到 check");
    assert.equal(query.calls.length, 0);
  });

  test("数据源要求 SQL 重写（requiresSqlRewrite）时禁止回退表级 check", async () => {
    const permission = new FakePermissionPort();
    const query = new FakeQueryPort();
    const rt = makeRuntime({ ports: { query, permission } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep({ requiresSqlRewrite: true }), { rt })), "FORBIDDEN");
    assert.match(error.message, /要求 SQL 重写鉴权/);
    assert.equal(permission.calls.length, 0, "不许回退");
    assert.equal(query.calls.length, 0);
  });

  test("放行却没给语句是适配器协议错误，按拒绝处理", async () => {
    const permission = new FakePermissionPort();
    permission.authorizeSql = async () => ({ allowed: true });
    const query = new FakeQueryPort();
    const rt = makeRuntime({ ports: { query, permission } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep(), { rt })), "FORBIDDEN");
    assert.match(error.message, /允许但没有给出要执行的语句/);
    assert.equal(query.calls.length, 0);
  });
});

describe("D144：源侧截断标记（QueryResult.truncated）", () => {
  test("源明确截断（行数没超也报），按步骤声明放行时裁到上限", async () => {
    const query = new FakeQueryPort();
    query.respond = () => ({ table: rowsTable(50), elapsedMs: 1, truncated: true });
    const rt = makeRuntime({ ports: { query } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep(), { rt })), "TRUNCATED");
    assert.match(error.message, /数据源侧对结果做了截断/);

    const allowed = new FakeQueryPort();
    allowed.respond = () => ({ table: rowsTable(50), elapsedMs: 1, truncated: true });
    const allow = makeRuntime({ ports: { query: allowed } });
    const result = await sqlTool.run(makeCall(sqlStep({ onTruncate: "allow" }), { rt: allow }));
    assert.equal(result.truncated, true);
    assert.equal((result.products.out as { rows: unknown[] }).rows.length, 50);
  });

  test("给了标记就信它：平台上限处正好取满且源没截断，不再误报", async () => {
    const query = new FakeQueryPort();
    query.respond = () => ({ table: rowsTable(100), elapsedMs: 1, truncated: false });
    const rt = makeRuntime({ ports: { query }, limits: { maxRowsPerSource: 100 } });
    const result = await sqlTool.run(makeCall(sqlStep({ maxRows: 100 }), { rt }));
    assert.equal(result.truncated, undefined, "新契约下源自己说了没截断，不再按平台上限保守误判");
  });

  test("旧适配器不给标记：平台上限处取满仍保守当作可能截断", async () => {
    const query = new FakeQueryPort();
    query.respond = () => ({ table: rowsTable(100), elapsedMs: 1 });
    const rt = makeRuntime({ ports: { query }, limits: { maxRowsPerSource: 100 } });
    const error = await expectDsp(async () => sqlTool.run(makeCall(sqlStep({ maxRows: 100 }), { rt })), "TRUNCATED");
    assert.match(error.message, /可能被截断/);
  });

  test("数据源上限（datasourceMaxRows）参与截断判断：9999/10000/10001 边界", async () => {
    // 数据源上限 10000：请求 10001 行，源给满 10001 行 → 多出的一行说明还有更多
    const more = new FakeQueryPort();
    more.respond = () => ({ table: rowsTable(10001), elapsedMs: 1 });
    const rtMore = makeRuntime({ ports: { query: more }, limits: { maxRowsPerSource: 10000 } });
    const errorMore = await expectDsp(async () => sqlTool.run(makeCall(sqlStep({ maxRows: 10000, datasourceMaxRows: 10000 }), { rt: rtMore })), "TRUNCATED");
    assert.match(errorMore.message, /超过 10000 行/);
    // 正好 10000 行、旧适配器不给标记：上限处取满，保守当截断
    const exact = new FakeQueryPort();
    exact.respond = () => ({ table: rowsTable(10000), elapsedMs: 1 });
    const rtExact = makeRuntime({ ports: { query: exact }, limits: { maxRowsPerSource: 10000 } });
    const errorExact = await expectDsp(async () => sqlTool.run(makeCall(sqlStep({ maxRows: 10000, datasourceMaxRows: 10000 }), { rt: rtExact })), "TRUNCATED");
    assert.match(errorExact.message, /可能被截断/);
    // 9999 行：没到上限，正常返回
    const below = new FakeQueryPort();
    below.respond = () => ({ table: rowsTable(9999), elapsedMs: 1 });
    const rtBelow = makeRuntime({ ports: { query: below }, limits: { maxRowsPerSource: 10000 } });
    const result = await sqlTool.run(makeCall(sqlStep({ maxRows: 10000, datasourceMaxRows: 10000 }), { rt: rtBelow }));
    assert.equal(result.truncated, undefined);
    // 数据源上限比步骤声明更小：按数据源上限裁
    const tight = new FakeQueryPort();
    tight.respond = () => ({ table: rowsTable(1000), elapsedMs: 1 });
    const rtTight = makeRuntime({ ports: { query: tight }, limits: { maxRowsPerSource: 10000 } });
    const errorTight = await expectDsp(async () => sqlTool.run(makeCall(sqlStep({ maxRows: 5000, datasourceMaxRows: 1000 }), { rt: rtTight })), "TRUNCATED");
    assert.match(errorTight.message, /可能被截断/);
    assert.equal(tight.calls[0]?.options.maxRows, 1001, "按数据源上限 1000 多取一行");
  });
});

describe("D143：精确语义目录（SemanticsPort）", () => {
  test("目录是确定性清单：同一数据源两次调用同一集合，列与枚举、指纹都稳定", async () => {
    const semantics = consoleSemanticsPort();
    const once = await semantics.listTables("dw_sales");
    const twice = await semantics.listTables("dw_sales");
    assert.ok(once.length > 0);
    assert.deepEqual(once, twice);
    for (const table of once) {
      assert.equal(table.registered, true);
      assert.equal(table.datasource, "dw_sales");
    }
    const columns = await semantics.listColumns(`${"dw_sales"}:dws_sales_region_monthly`);
    assert.deepEqual(columns.map((column) => column.name), ["region_code", "month", "sales_amt"]);
    const enums = await semantics.enumValues(`${"dw_sales"}:dws_sales_region_monthly:region_code`);
    assert.ok(enums.length > 0);
    assert.deepEqual(enums, await semantics.enumValues(`${"dw_sales"}:dws_sales_region_monthly:region_code`));
    const fingerprint = await semantics.definitionsFingerprint();
    assert.ok(fingerprint.length > 0);
    assert.equal(fingerprint, await semantics.definitionsFingerprint());
  });

  test("老契约 describeTable 照常工作，没登记的表返回 undefined", async () => {
    const semantics = consoleSemanticsPort();
    const found = await semantics.describeTable("dws_sales_region_monthly");
    assert.equal(found?.registered, true);
    assert.deepEqual(found?.columns.map((column) => column.name), ["region_code", "month", "sales_amt"]);
    assert.equal(await semantics.describeTable("no_such_table"), undefined);
  });
});

describe("D145：控制台会话与宿主契约", () => {
  test("会话端口：按令牌认人、按账号登录、登出不清空端口", async () => {
    const users = { alice: { token: "alice-token", roles: [], isAdmin: true } };
    const session = createFakeSession(createAuthenticator(users), users);
    assert.equal(await session.currentUser({ scheme: "sso", headers: {}, cookies: { dsp_session: "alice-token" } }) !== null, true);
    assert.equal(await session.currentUser({ scheme: "sso", headers: {}, cookies: { dsp_session: "wrong" } }), null);
    const login = await session.login?.({ headers: {}, cookies: {}, account: "alice" });
    assert.deepEqual(login, { user: { id: "alice", roles: [], isAdmin: true }, token: "alice-token" });
    assert.equal(await session.login?.({ headers: {}, cookies: {}, account: "nobody" }), null);
    await session.logout?.({ scheme: "sso", headers: {}, cookies: {} });
  });

  test("会话 Cookie 名可配：自定义名字认人、发 Cookie 用同一个名字", async () => {
    const users = { alice: { token: "alice-token", roles: [], isAdmin: true } };
    const auth = createAuthenticator(users, "hwsso_login");
    const caller = await auth.authenticate({ scheme: "sso", headers: {}, cookies: { hwsso_login: "alice-token" } });
    assert.equal(caller?.id, "alice");
    assert.equal(await auth.authenticate({ scheme: "sso", headers: {}, cookies: { dsp_session: "alice-token" } }), null);
    assert.match(loginCookie("token-1", "hwsso_login"), /^hwsso_login=token-1;/);
    assert.match(logoutCookie("hwsso_login"), /hwsso_login=;.*Max-Age=0/);
  });

  test("内网会话：认人交给单点登录鉴权器，没有登录与登出", async () => {
    const session = createIntranetSession({
      async authenticate(input) {
        return input.scheme === "sso" ? { id: "u-9", roles: ["analyst"], isAdmin: false, credentials: {} } : null;
      },
    });
    assert.deepEqual(await session.currentUser({ scheme: "sso", headers: {}, cookies: {} }), { id: "u-9", roles: ["analyst"], isAdmin: false });
    assert.equal(session.login, undefined);
    assert.equal(session.logout, undefined);
  });

  test("把会话用户对上演示账号的显示名；没有账号时用 id", async () => {
    const users = [{ id: "alice", name: "李敏", title: "数据分析师", isAdmin: true, roles: [] }];
    assert.deepEqual(consoleUserOf(users, { id: "alice", roles: [], isAdmin: true }), { id: "alice", name: "李敏", title: "数据分析师", isAdmin: true, roles: [] });
    assert.deepEqual(consoleUserOf(users, { id: "u-9", name: "外网用户", roles: ["x"], isAdmin: false }), { id: "u-9", name: "外网用户", title: "", isAdmin: false, roles: ["x"] });
    assert.deepEqual(consoleUserOf(users, { id: "u-9", name: "外网用户", title: "评审人", roles: ["x"], isAdmin: false }), { id: "u-9", name: "外网用户", title: "评审人", isAdmin: false, roles: ["x"] });
  });

  test("SSO 回跳地址：hash 补成带前缀的站内路径，绝对路径原样保留", () => {
    assert.equal(normalizeBack("#/services", ""), "/console/#/services");
    assert.equal(normalizeBack("#/services", "/dsp"), "/dsp/console/#/services");
    assert.equal(normalizeBack("/dsp/console/#/services", "/dsp"), "/dsp/console/#/services");
    assert.equal(normalizeBack(undefined, "/dsp"), "/dsp/console/");
    assert.equal(normalizeBack("", "/dsp"), "/dsp/console/");
  });

  test("环境变量：Cookie 名、路径前缀、反代信任都认，写错的报错", () => {
    const cli = platformOptionsFromEnv({ [PLATFORM_ENV.sessionCookie]: "hwsso_login", [PLATFORM_ENV.basePath]: "/dsp", [PLATFORM_ENV.trustProxy]: "1" });
    assert.equal(cli.platform.sessionCookie, "hwsso_login");
    assert.equal(cli.platform.basePath, "/dsp");
    assert.equal(cli.platform.trustProxy, true);
    assert.throws(() => platformOptionsFromEnv({ [PLATFORM_ENV.basePath]: "/dsp/" }), RangeError);
    assert.throws(() => platformOptionsFromEnv({ [PLATFORM_ENV.basePath]: "dsp" }), RangeError);
    assert.throws(() => platformOptionsFromEnv({ [PLATFORM_ENV.sessionCookie]: "bad name!" }), RangeError);
    assert.equal(platformOptionsFromEnv({ [PLATFORM_ENV.trustProxy]: "0" }).platform.trustProxy, false);
  });

  test("路径前缀：剥掉前缀再分发，主页跳转带前缀，前缀外的路径 404", async () => {
    const gateway = createConsoleGateway({ basePath: "/dsp" } as unknown as ConsoleState);
    const home = await gateway.handle(request("/dsp/"));
    assert.equal(home.status, 302);
    assert.equal((home as { headers: Record<string, string> }).headers.Location, "/dsp/console/");
    const outside = await gateway.handle(request("/other"));
    assert.equal(outside.status, 404);
  });

  test("MCP 入口：不在可信反代之后，非回环 Host 一律 403", async () => {
    const gateway = createConsoleGateway({ basePath: "/dsp", trustProxy: false } as unknown as ConsoleState);
    const out = await gateway.handle(request("/dsp/mcp", { method: "POST", headers: { host: "evil.example.com" } }));
    assert.equal(out.status, 403);
  });

  test("可信反代清单：对端在 CIDR 里才放开 MCP 回环检查、才采信转发头", async () => {
    const trusted = createConsoleGateway({ basePath: "/dsp", trustProxy: false, trustedProxies: ["10.1.0.0/16"] } as unknown as ConsoleState);
    assert.notEqual(await mcpStatus(trusted, "10.1.2.3"), 403, "对端在可信清单里不按回环拒绝");
    assert.equal(await mcpStatus(trusted, "203.0.113.7"), 403, "对端不在清单里仍然 403");
    // matcher 的边界：网段内、网段外、IPv6、坏地址
    assert.equal(isTrustedProxy("10.1.255.254", ["10.1.0.0/16"]), true);
    assert.equal(isTrustedProxy("10.2.0.1", ["10.1.0.0/16"]), false);
    assert.equal(isTrustedProxy("::1", ["::1"]), true);
    assert.equal(isTrustedProxy(undefined, ["10.0.0.0/8"]), false);
    assert.equal(isSecureRequest({ headers: { "x-forwarded-proto": "https" } }, "10.1.2.3", ["10.1.0.0/16"]), true, "可信反代声明的 https 被采信");
    assert.equal(isSecureRequest({ headers: { "x-forwarded-proto": "https" } }, "203.0.113.7", ["10.1.0.0/16"]), false, "不可信来源的转发头不采信");
  });

  test("会话 Cookie 的 Path 跟宿主前缀、HTTPS 带 Secure；跨站非只读请求被拒", async () => {
    assert.equal(loginCookie("t", "sso", "/dsp"), "sso=t; Path=/dsp; HttpOnly; SameSite=Lax");
    assert.equal(loginCookie("t"), "dsp_session=t; Path=/; HttpOnly; SameSite=Lax");
    assert.match(loginCookie("t", "sso", "", true), /; Secure/);
    assert.match(logoutCookie("sso", "/dsp"), /Max-Age=0/);
    assert.equal(denyCrossSite(request("/x", { method: "POST", headers: { origin: "https://evil.example.com", host: "good.example.com" } })), true, "Origin 与 Host 不一致拒绝");
    assert.equal(denyCrossSite(request("/x", { method: "POST", headers: { origin: "https://good.example.com", host: "good.example.com" } })), false);
    assert.equal(denyCrossSite(request("/x", { method: "GET", headers: { origin: "https://evil.example.com" } })), false, "只读请求不拦");
  });

  test("下载与交付地址带宿主前缀：API 的 download 输出、returns 跳转都带上", async () => {
    const files = new FileRegistry();
    const product: Product = { name: "out", type: "file", value: { handle: "h-1", name: "导出.xlsx", media: "application/octet-stream", size: 3 } };
    const plan = { outputs: [{ name: "out", as: "download", from: "s" }] } as unknown as Plan;
    const base: DeliverInput = {
      plan,
      outputs: { out: product },
      artifacts: { async put(req) { return { handle: "h-2", name: req.name, media: req.media, size: 0 }; }, async get() { return new Uint8Array(); } },
      files,
      ownerId: "u-1",
      now: () => new Date("2026-01-02T03:04:05.000Z"),
      defaultTtlMs: 60_000,
      basePath: "/dsp",
    };
    const json = await deliver(base);
    assert.equal(json.kind, "json");
    const descriptor = (json.value as Record<string, { url: string }>).out;
    assert.equal(descriptor?.url, "/dsp/dsp/files/h-1");
    const redirect = await deliver({ ...base, returns: "out" });
    assert.equal(redirect.kind, "redirect");
    assert.equal((redirect as { location: string }).location, "/dsp/dsp/files/h-1");
    // 没有前缀时还是原来的相对路径
    const plain = await deliver({ ...base, basePath: "" });
    assert.equal(((plain as { value: Record<string, { url: string }> }).value).out?.url, "/dsp/files/h-1");
  });
});
