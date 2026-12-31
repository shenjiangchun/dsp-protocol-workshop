import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { DspErrorCode } from "../src/core/errors.ts";
import type { Plan } from "../src/protocol/plan.ts";
import { FileRegistry } from "../src/gateway/deliver.ts";
import { Gateway } from "../src/gateway/handler.ts";
import { FILES_PREFIX, HEADERS, JSON_MEDIA } from "../src/gateway/types.ts";
import type { GatewayRequest } from "../src/gateway/types.ts";
import type { CallRecord } from "../src/runtime-contract.ts";
import { createFileArtifactStore } from "../src/platform/local/file-artifacts.ts";
import type { DownloadLink, DownloadLinks } from "../src/platform/ports.ts";
import {
  ADMIN,
  ALICE,
  api,
  caller,
  createGatewayHarness,
  get,
  getq,
  jsonOf,
  makeFacts,
  makeParam,
  makePolicies,
  makeStep,
  okResult,
  post,
  queryOf,
  salesPlan,
  table,
  textOf,
} from "./runtime-helpers.ts";
import type { GatewayHarness } from "./runtime-helpers.ts";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ROWS = [{ region: "east", amount: 10 }, { region: "west", amount: 20 }];
const tableProduct = { name: "rows", type: "table" as const, value: table(ROWS) };
/** 不限流、不缓存的基础计划。 */
const plain = (over: Partial<Plan> = {}): Plan => salesPlan({ expose: [api("/v1/sales")], ...over });
/** 声明了一分钟缓存的计划。 */
const cached = (over: Partial<Plan> = {}): Plan => plain({ policies: makePolicies({ cacheTtlMs: 60_000 }), ...over });

async function statusOf(h: GatewayHarness, req: GatewayRequest): Promise<number> {
  return (await h.gateway.handle(req)).status;
}

function pick<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, value[key]])) as Pick<T, K>;
}

describe("网关：路由与鉴权", () => {
  test("接口不存在：404 NOT_FOUND，错误体带 code、message、hint", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    const res = await h.gateway.handle(get("/nope", "alice"));
    assert.equal(res.status, 404);
    assert.equal(res.headers["Content-Type"], JSON_MEDIA);
    const body = jsonOf(res).error;
    assert.ok(body);
    assert.deepEqual([body.code, body.message !== "", body.hint !== undefined], ["NOT_FOUND", true, true]);
    assert.match(body.message, /接口不存在：GET \/nope/);
  });

  test("方法不支持：404，Allow 头列出这个路径支持的方法", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    const res = await h.gateway.handle({ method: "DELETE", path: "/v1/sales", query: {}, headers: {}, cookies: {} });
    assert.equal(res.status, 404);
    assert.equal(res.headers.Allow, "GET");
    assert.match(jsonOf(res).error?.message ?? "", /不支持方法 DELETE/);
  });

  test("auth=sso：未登录或令牌无效 401 AUTH；登录 Cookie 与 Bearer 令牌都通过", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    const anonymous = await h.gateway.handle(get("/v1/sales"));
    assert.equal(anonymous.status, 401);
    assert.equal(jsonOf(anonymous).error?.code, "AUTH");
    assert.match(jsonOf(anonymous).error?.hint ?? "", /单点登录/);

    const forged = await h.gateway.handle(get("/v1/sales", undefined, { cookies: { dsp_session: "nope" } }));
    assert.equal(forged.status, 401);

    assert.equal(await statusOf(h, get("/v1/sales", "alice")), 200);
    assert.equal(await statusOf(h, get("/v1/sales", undefined, { headers: { authorization: "Bearer alice-token" } })), 200);
    assert.equal(h.executor.calls[0]?.principal.kind, "caller");
  });

  test("auth=none：平台策略关闭时 401；打开且协议声明匿名时通过，调用者是 anonymous，并强制限流", async () => {
    const publicPlan = plain({
      protocolId: "public",
      expose: [api("/v1/public", { auth: "none" }), api("/v1/search", { auth: "none", method: "post", path: "/v1/search" })],
      facts: makeFacts({ anonymous: true }),
    });
    const locked = createGatewayHarness();
    await locked.deploy(publicPlan, ALICE, "1", ADMIN);
    const denied = await locked.gateway.handle(get("/v1/public"));
    assert.equal(denied.status, 401);
    assert.match(jsonOf(denied).error?.message ?? "", /平台未开放匿名访问/);

    const open = createGatewayHarness({ anonymousAllowed: true });
    await open.deploy(publicPlan, ALICE, "1", ADMIN);
    const res = await open.gateway.handle(get("/v1/public"));
    assert.equal(res.status, 200);
    const principal = open.executor.calls[0]?.principal;
    assert.deepEqual(principal?.kind === "caller" ? [principal.kind, principal.caller.id, principal.caller.isAdmin] : [], ["caller", "anonymous", false]);
    // 接口没有配置限流时，匿名访问按平台默认限流（每分钟 60 次）
    for (let i = 0; i < 60; i++) await open.gateway.handle(post("/v1/search", {}));
    const limited = await open.gateway.handle(post("/v1/search", {}));
    assert.equal(limited.status, 429);
    assert.equal(jsonOf(limited).error?.code, "RATE");
  });

  test("auth=none：协议事实不允许匿名时，即使平台打开也 401", async () => {
    const h = createGatewayHarness({ anonymousAllowed: true });
    await h.deploy(plain({ protocolId: "public", expose: [api("/v1/public", { auth: "none" })], facts: makeFacts({ anonymous: false }) }), ALICE, "1", ADMIN);
    const res = await h.gateway.handle(get("/v1/public"));
    assert.equal(res.status, 401);
    assert.match(jsonOf(res).error?.message ?? "", /没有声明匿名访问/);
  });

  test("scopes：缺少角色 403 FORBIDDEN；有角色或管理员通过", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { scopes: ["sales"] })] }));
    const denied = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(denied.status, 403);
    assert.equal(jsonOf(denied).error?.code, "FORBIDDEN");
    assert.equal(await statusOf(h, get("/v1/sales", "bob")), 200);
    assert.equal(await statusOf(h, get("/v1/sales", "root")), 200);
  });

  test("不支持的入站鉴权方式：401", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { auth: "basic" })] }));
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 401);
    assert.match(jsonOf(res).error?.message ?? "", /不支持.*basic/);
  });

  test("已禁用的服务：409 CONFLICT，说明已禁用；启用后恢复", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    await h.registry.disable("sales", ALICE);
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 409);
    assert.equal(jsonOf(res).error?.code, "CONFLICT");
    assert.match(jsonOf(res).error?.message ?? "", /已禁用/);
    await h.registry.enable("sales", ALICE);
    assert.equal(await statusOf(h, get("/v1/sales", "alice")), 200);
  });

  test("多个服务声明同一个接口：保存/激活被拒（CONFLICT），已有服务不受影响", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    await assert.rejects(() => h.deploy(plain({ protocolId: "other" })), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "CONFLICT");
      assert.match((err as Error).message, /接口 GET \/v1\/sales.*占用/);
      return true;
    });
    assert.equal(await statusOf(h, get("/v1/sales", "alice")), 200);
  });
});

describe("网关：入参", () => {
  test("GET 从查询串取入参；路径参数并入，重名时以路径为准；默认值生效", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales/{region}/items")] }));
    assert.equal(await statusOf(h, getq("/v1/sales/east/items?months=3&region=west", "alice")), 200);
    assert.deepEqual(h.executor.calls[0]?.inputs, { months: 3, region: "east" });
    await h.gateway.handle(get("/v1/sales/%E5%8C%97%E4%BA%AC/items", "alice"));
    assert.deepEqual(h.executor.calls[1]?.inputs, { months: 12, region: "北京" });
  });

  test("同名入参多次出现：声明了 multiple 就是数组", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ inputs: [makeParam("regions", "enum", { multiple: true })], expose: [api("/v1/sales")] }));
    assert.equal(await statusOf(h, getq("/v1/sales?regions=east&regions=west", "alice")), 200);
    assert.deepEqual(h.executor.calls[0]?.inputs, { regions: ["east", "west"] });
  });

  test("POST 从 JSON 请求体取入参；数字串按类型解析，不合法的拒绝", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { method: "post" })] }));
    assert.equal(await statusOf(h, post("/v1/sales", { months: 6, region: "east" }, "alice")), 200);
    assert.deepEqual(h.executor.calls[0]?.inputs, { months: 6, region: "east" });
    assert.equal(await statusOf(h, post("/v1/sales", { months: "6" }, "alice")), 200);
    assert.deepEqual(h.executor.calls[1]?.inputs, { months: 6 });
    const typed = await h.gateway.handle(post("/v1/sales", { months: true }, "alice"));
    assert.equal(typed.status, 400);
  });

  test("请求体不是 JSON 对象：400", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { method: "post" })] }));
    const res = await h.gateway.handle(post("/v1/sales", [1, 2], "alice"));
    assert.equal(res.status, 400);
    assert.match(jsonOf(res).error?.message ?? "", /请求体必须是 JSON 对象/);
  });

  test("入参不合法：400 INPUT，错误体写明是哪个入参", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    const res = await h.gateway.handle(getq("/v1/sales?months=30&region=abc", "alice"));
    assert.equal(res.status, 400);
    const body = jsonOf(res).error;
    assert.ok(body);
    assert.equal(body.code, "INPUT");
    assert.match(body.message, /入参「months」超出取值范围 1 到 24/);
    assert.equal(body.path, "inputs/param[@name='months']");
    assert.ok(body.hint);
    assert.equal(h.executor.calls.length, 0);
  });

  test("未声明的入参与文件入参：400", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ inputs: [makeParam("roster", "file", { required: true })] }));
    const file = await h.gateway.handle(getq("/v1/sales?roster=x", "alice"));
    assert.equal(file.status, 400);
    assert.match(jsonOf(file).error?.message ?? "", /文件入参未启用/);
    await h.deploy(plain({ protocolId: "clean", inputs: [], expose: [api("/v1/clean")] }));
    const unknown = await h.gateway.handle(getq("/v1/clean?extra=1", "alice"));
    assert.equal(unknown.status, 400);
    assert.match(jsonOf(unknown).error?.message ?? "", /未声明的入参「extra」/);
  });

  test("枚举候选值来自注入的提供者", async () => {
    const h = createGatewayHarness({ enumValues: async () => ["east", "west"] });
    await h.deploy(plain());
    const res = await h.gateway.handle(getq("/v1/sales?region=north", "alice"));
    assert.equal(res.status, 400);
    assert.match(jsonOf(res).error?.hint ?? "", /候选值：east、west/);
  });

  test("查询串解析辅助：同名多次出现是数组", () => {
    assert.deepEqual(queryOf("a=1&b=2&b=3&c="), { a: "1", b: ["2", "3"], c: "" });
  });
});

describe("网关：限流", () => {
  test("超过接口配置的限流：429 RATE，带 Retry-After 与应等待的时间；按调用者分开计", async () => {
    const h = createGatewayHarness();
    await h.deploy(salesPlan());
    for (const expected of ["2", "1", "0"]) {
      const res = await h.gateway.handle(get("/v1/sales", "alice"));
      assert.equal(res.status, 200);
      assert.equal(res.headers[HEADERS.rateRemaining], expected);
    }
    const limited = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(limited.status, 429);
    assert.equal(jsonOf(limited).error?.code, "RATE");
    assert.match(jsonOf(limited).error?.message ?? "", /每 60 秒最多 3 次，请约 20 秒后重试/);
    assert.equal(limited.headers[HEADERS.retryAfter], "20");
    assert.equal(h.executor.calls.length, 3);

    assert.equal(await statusOf(h, get("/v1/sales", "bob")), 200);
    h.clock.advance(20_000);
    assert.equal(await statusOf(h, get("/v1/sales", "alice")), 200);
  });
});

describe("网关：缓存", () => {
  test("协议声明了缓存时长且不依赖调用者身份：第二次命中，执行器只跑一次，响应头标记命中", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached());
    h.executor.respond(() => okResult({ rows: tableProduct }));
    const first = await h.gateway.handle(get("/v1/sales", "alice"));
    const second = await h.gateway.handle(get("/v1/sales", "bob"));
    assert.equal(h.executor.calls.length, 1);
    assert.equal(first.headers[HEADERS.cache], undefined);
    assert.equal(second.headers[HEADERS.cache], "hit");
    assert.deepEqual(jsonOf(second).items, ROWS);
    assert.equal(first.headers[HEADERS.runId], "run-1");
    assert.equal(second.headers[HEADERS.runId], "run-2");
  });

  test("入参不同不会命中；键与入参的书写顺序无关", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached({ inputs: [makeParam("a", "string"), makeParam("b", "string")] }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    await h.gateway.handle(getq("/v1/sales?a=1&b=2", "alice"));
    await h.gateway.handle(getq("/v1/sales?b=2&a=1", "alice"));
    assert.equal(h.executor.calls.length, 1);
    await h.gateway.handle(getq("/v1/sales?a=1&b=3", "alice"));
    assert.equal(h.executor.calls.length, 2);
  });

  test("没有声明缓存时长、依赖调用者身份、结果不确定、带下载输出：都不缓存", async () => {
    const cases: Array<[string, Partial<Plan>]> = [
      ["没有声明缓存时长", { policies: makePolicies() }],
      ["依赖调用者身份", { facts: makeFacts({ dependsOnCaller: true }) }],
      ["结果不确定", { facts: makeFacts({ nondeterministic: true }) }],
      ["带下载输出", { outputs: [{ name: "file", from: "rows", as: "download" }] }],
    ];
    for (const [name, over] of cases) {
      const h = createGatewayHarness();
      await h.deploy(cached(over));
      h.executor.respond(() => okResult({ rows: tableProduct }));
      await h.gateway.handle(get("/v1/sales", "alice"));
      await h.gateway.handle(get("/v1/sales", "alice"));
      assert.equal(h.executor.calls.length, 2, name);
    }
  });

  test("缓存过期后重新执行", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached());
    h.executor.respond(() => okResult({ rows: tableProduct }));
    await h.gateway.handle(get("/v1/sales", "alice"));
    h.clock.advance(60_001);
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(h.executor.calls.length, 2);
    assert.equal(res.headers[HEADERS.cache], undefined);
  });

  test("用了相对时间（近 N 个月）：同一天命中；跨了日期、还没到缓存时长，也重新执行", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached({ policies: makePolicies({ cacheTtlMs: 24 * 3_600_000 }), facts: makeFacts({ relativePeriod: true }) }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    await h.gateway.handle(get("/v1/sales", "alice"));
    // 时钟从 2026-12-26 02:00 UTC（上海 10:00）开始
    h.clock.advance(3_600_000);
    const sameDay = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(h.executor.calls.length, 1, "同一天应该命中");
    assert.equal(sameDay.headers[HEADERS.cache], "hit");
    h.clock.advance(14 * 3_600_000);
    const nextDay = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(h.executor.calls.length, 2, "“近 N 个月”跨了日期就不是同一个结果，不该命中");
    assert.equal(nextDay.headers[HEADERS.cache], undefined);
  });

  test("没用相对时间的协议：缓存键不带日期，跨了日期照样命中", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached({ policies: makePolicies({ cacheTtlMs: 48 * 3_600_000 }) }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    await h.gateway.handle(get("/v1/sales", "alice"));
    h.clock.advance(26 * 3_600_000);
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(h.executor.calls.length, 1);
    assert.equal(res.headers[HEADERS.cache], "hit");
  });
});

describe("网关：三种交付", () => {
  test("inline：输出组成 JSON 对象，表格输出为行数组", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    h.executor.respond(() => okResult({ rows: tableProduct }));
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 200);
    assert.equal(res.headers["Content-Type"], JSON_MEDIA);
    assert.deepEqual(jsonOf(res).items, ROWS);
  });

  test("returns 指向 inline 输出：响应体就是那个输出", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { returns: "items" })] }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(textOf(res.body)), ROWS);
  });

  test("content：作为响应体原样返回，带媒体类型", async () => {
    const h = createGatewayHarness();
    await h.deploy(
      plain({
        nodes: [makeStep("doc", "render", { outs: [{ name: "out", type: "text", media: "text/markdown" }] })],
        outputs: [{ name: "page", from: "doc.out", as: "content" }],
        expose: [api("/v1/sales.md", { returns: "page" })],
      }),
    );
    h.executor.respond(() => okResult({ "doc.out": { name: "out", type: "text", media: "text/markdown", value: "# 报告\n" } }));
    const res = await h.gateway.handle(get("/v1/sales.md", "alice"));
    assert.equal(res.status, 200);
    assert.equal(res.headers["Content-Type"], "text/markdown");
    assert.equal(textOf(res.body), "# 报告\n");
  });

  test("content 的 HTML：加内容安全策略", async () => {
    const h = createGatewayHarness();
    await h.deploy(
      plain({
        nodes: [makeStep("page", "render", { outs: [{ name: "out", type: "text", media: "text/html" }] })],
        outputs: [{ name: "page", from: "page.out", as: "content" }],
        expose: [api("/v1/sales/page", { returns: "page" })],
      }),
    );
    h.executor.respond(() => okResult({ "page.out": { name: "out", type: "text", media: "text/html", value: "<p>ok</p>" } }));
    const res = await h.gateway.handle(get("/v1/sales/page", "alice"));
    assert.equal(res.headers["Content-Security-Policy"], "default-src 'none'");
  });

  test("download 且产物是文件：302 到下载地址，直接用产物的文件引用", async () => {
    const h = createGatewayHarness();
    const ref = await h.ports.artifacts.put({ name: "各大区销售汇总.xlsx", media: XLSX, content: new Uint8Array([1, 2, 3]), ttlMs: 60_000 });
    await h.deploy(
      plain({
        nodes: [makeStep("wb", "render", { outs: [{ name: "out", type: "file", media: XLSX }] })],
        outputs: [{ name: "file", from: "wb.out", as: "download", filename: "各大区销售汇总.xlsx" }],
        expose: [api("/v1/sales.xlsx", { returns: "file" })],
      }),
    );
    h.executor.respond(() => okResult({ "wb.out": { name: "out", type: "file", media: XLSX, value: ref } }));
    const res = await h.gateway.handle(get("/v1/sales.xlsx", "alice"));
    assert.equal(res.status, 302);
    assert.equal(res.headers.Location, `${FILES_PREFIX}${ref.handle}`);
    assert.equal(h.ports.artifacts.size(), 1);

    const file = await h.gateway.handle(get(res.headers.Location ?? "", "alice"));
    assert.equal(file.status, 200);
    assert.deepEqual([...(file.body as Uint8Array)], [1, 2, 3]);
    assert.equal(file.headers["Content-Type"], XLSX);
    assert.equal(
      file.headers["Content-Disposition"],
      `attachment; filename="${"_".repeat("各大区销售汇总".length)}.xlsx"; filename*=UTF-8''${encodeURIComponent("各大区销售汇总.xlsx")}`,
    );
  });

  test("download 且产物不是文件：先存进产物库再 302", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ outputs: [{ name: "items", from: "rows", as: "download" }], expose: [api("/v1/sales", { returns: "items" })] }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 302);
    assert.equal(h.ports.artifacts.size(), 1);
    const file = await h.gateway.handle(get(res.headers.Location ?? "", "alice"));
    assert.equal(file.status, 200);
    assert.equal(file.headers["Content-Type"], JSON_MEDIA);
    assert.deepEqual(JSON.parse(textOf(file.body)), ROWS);
    assert.match(file.headers["Content-Disposition"] ?? "", /items\.json/);
  });

  test("默认 JSON 里 download 输出与 inline 的文件输出都给出取文件的地址", async () => {
    const h = createGatewayHarness();
    const ref = await h.ports.artifacts.put({ name: "trend.png", media: "image/png", content: new Uint8Array([1]), ttlMs: 60_000 });
    await h.deploy(
      plain({
        nodes: [makeStep("rows"), makeStep("chart")],
        outputs: [{ name: "items", from: "rows", as: "inline" }, { name: "chart", from: "chart.out", as: "download" }, { name: "image", from: "chart.out", as: "inline" }],
      }),
    );
    h.executor.respond(() => okResult({ rows: tableProduct, "chart.out": { name: "out", type: "file", media: "image/png", value: ref } }));
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 200);
    const body = jsonOf(res);
    assert.deepEqual(body.items, ROWS);
    // 链接默认 24 小时有效
    assert.deepEqual(body.chart, { handle: ref.handle, url: `/dsp/files/${ref.handle}`, name: "trend.png", media: "image/png", size: 1, expiresAt: "2026-12-27T02:00:00.000Z" });
    assert.deepEqual(body.image, body.chart);
    // 文件归调用者：别人拿不到
    assert.equal((await h.gateway.handle(get(`/dsp/files/${ref.handle}`, "bob"))).status, 403);
  });

  test("returns 指向不存在的输出、产物缺失：500 SEMANTIC", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain({ expose: [api("/v1/sales", { returns: "nope" })] }));
    h.executor.respond(() => okResult({ rows: tableProduct }));
    const missing = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(missing.status, 500);
    assert.match(jsonOf(missing).error?.message ?? "", /returns 指向的输出「nope」不存在/);

    await h.deploy(plain({ protocolId: "empty", expose: [api("/v1/empty")] }));
    h.executor.respond(() => okResult({}));
    const empty = await h.gateway.handle(get("/v1/empty", "alice"));
    assert.equal(empty.status, 500);
    assert.match(jsonOf(empty).error?.message ?? "", /输出「items」引用的产物「rows」不存在/);
  });
});

describe("网关：下载的权限校验", () => {
  async function withFile(): Promise<{ h: GatewayHarness; location: string }> {
    const h = createGatewayHarness({ downloadTtlMs: 60_000 });
    const ref = await h.ports.artifacts.put({ name: "周报.pdf", media: "application/pdf", content: "%PDF-1.4", ttlMs: 120_000 });
    await h.deploy(
      plain({
        nodes: [makeStep("pdf", "render", { outs: [{ name: "out", type: "file", media: "application/pdf" }] })],
        outputs: [{ name: "pdf", from: "pdf.out", as: "download", filename: "周报.pdf" }],
        expose: [api("/v1/report.pdf", { returns: "pdf" })],
      }),
    );
    h.executor.respond(() => okResult({ "pdf.out": { name: "out", type: "file", media: "application/pdf", value: ref } }));
    const res = await h.gateway.handle(get("/v1/report.pdf", "alice"));
    assert.equal(res.status, 302);
    return { h, location: res.headers.Location ?? "" };
  }

  test("未登录 401；拥有者 200；他人 403 FORBIDDEN；管理员 200", async () => {
    const { h, location } = await withFile();
    assert.equal((await h.gateway.handle(get(location))).status, 401);
    const mine = await h.gateway.handle(get(location, "alice"));
    assert.equal(mine.status, 200);
    assert.equal(textOf(mine.body), "%PDF-1.4");
    assert.equal(mine.headers["Content-Type"], "application/pdf");
    assert.equal(mine.headers["Content-Disposition"], `attachment; filename="__.pdf"; filename*=UTF-8''${encodeURIComponent("周报.pdf")}`);
    assert.equal(mine.headers["Cache-Control"], "private, no-store");

    const other = await h.gateway.handle(get(location, "bob"));
    assert.equal(other.status, 403);
    assert.equal(jsonOf(other).error?.code, "FORBIDDEN");
    assert.equal((await h.gateway.handle(get(location, "root"))).status, 200);
    // 下载不经过执行器
    assert.equal(h.executor.calls.length, 1);
  });

  test("未知句柄、不带句柄、链接过期：404", async () => {
    const { h, location } = await withFile();
    assert.equal((await h.gateway.handle(get(`${FILES_PREFIX}deadbeef`, "alice"))).status, 404);
    assert.equal((await h.gateway.handle(get(FILES_PREFIX.slice(0, -1), "alice"))).status, 404);
    h.clock.advance(60_001);
    const expired = await h.gateway.handle(get(location, "alice"));
    assert.equal(expired.status, 404);
    assert.match(jsonOf(expired).error?.message ?? "", /已失效/);
  });

  test("进程重启之后链接还在：登记随产物库落盘，新网关启动时装回；换了人、过了期照样拦", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-links-"));
    try {
      const h = createGatewayHarness({ downloadTtlMs: 60_000 });
      const artifacts = createFileArtifactStore({ dir, now: () => h.clock.now().getTime() });
      // 每调一次就是一个“新进程”：注册表、执行器等照旧，只换网关实例
      const wiring = () => ({ registry: h.registry, executor: h.executor, auth: h.ports.authenticator, rateLimiter: h.ports.rateLimiter, cache: h.ports.cache, artifacts, now: h.clock.now, runId: () => "run-restart", policy: { anonymousAllowed: false }, recorder: h.ports.recorder, downloadTtlMs: 60_000 });
      const ref = await artifacts.put({ name: "周报.pdf", media: "application/pdf", content: "%PDF-1.4", ttlMs: 120_000 });
      await h.deploy(
        plain({
          nodes: [makeStep("pdf", "render", { outs: [{ name: "out", type: "file", media: "application/pdf" }] })],
          outputs: [{ name: "pdf", from: "pdf.out", as: "download", filename: "周报.pdf" }],
          expose: [api("/v1/report.pdf", { returns: "pdf" })],
        }),
      );
      h.executor.respond(() => okResult({ "pdf.out": { name: "out", type: "file", media: "application/pdf", value: ref } }));

      const res = await new Gateway(wiring()).handle(get("/v1/report.pdf", "alice"));
      assert.equal(res.status, 302);
      const location = res.headers.Location ?? "";
      assert.equal(readdirSync(join(dir, "links")).length, 1, "登记写进了产物库");

      const after = new Gateway(wiring());
      const mine = await after.handle(get(location, "alice"));
      assert.equal(mine.status, 200);
      assert.equal(textOf(mine.body), "%PDF-1.4");
      assert.equal((await after.handle(get(location, "bob"))).status, 403, "换了人照常拦");
      assert.equal(h.executor.calls.length, 1, "下载不重新执行");

      h.clock.advance(60_001);
      assert.equal((await new Gateway(wiring()).handle(get(location, "alice"))).status, 404, "重启前就过期的链接不装回");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("登记表：保管处读不出来时照常启动；没给保管处的登记只在内存", async () => {
    const now = new Date("2026-12-27T02:00:00.000Z");
    const ref = { handle: "a".repeat(32), name: "a.txt", media: "text/plain", size: 1 };
    const broken: DownloadLinks = { put: async () => { throw new Error("磁盘满"); }, active: async () => { throw new Error("读不出来"); } };
    const alone = new FileRegistry(undefined, now);
    const owned = alone.register(ref, "alice", 1000, now);
    assert.equal(await alone.ready, 0);
    assert.equal(alone.lookup(ref.handle, now), owned);

    const brave = new FileRegistry(broken, now);
    assert.equal(await brave.ready, 0, "保管处出错当作没有旧登记");
    brave.register(ref, "alice", 1000, now);
    assert.equal(brave.size, 1, "写穿失败不影响内存里的登记");

    const saved: DownloadLink[] = [];
    const keeper: DownloadLinks = { put: async (link) => { saved.push(link); }, active: async (at) => saved.filter((link) => link.expiresAt > at) };
    new FileRegistry(keeper, now).register(ref, "alice", 1000, now);
    assert.deepEqual(saved, [{ handle: ref.handle, ownerId: "alice", name: "a.txt", media: "text/plain", size: 1, expiresAt: now.getTime() + 1000 }]);
    const reborn = new FileRegistry(keeper, now);
    assert.equal(await reborn.ready, 1);
    assert.equal(reborn.lookup(ref.handle, now)?.ownerId, "alice");
    assert.equal(await new FileRegistry(keeper, new Date(now.getTime() + 1001)).ready, 0, "过期的登记不装回");
  });
});

describe("网关：响应头与错误", () => {
  test("响应头带运行号、耗时、是否截断", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    h.executor.respond(() => {
      h.clock.advance(7);
      return okResult({ rows: tableProduct }, { stepMeta: { rows: { status: "ok", rows: 100, truncated: true, elapsedMs: 7, attempts: 1 } } });
    });
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.headers[HEADERS.runId], "run-1");
    assert.equal(h.executor.calls[0]?.runId, "run-1");
    assert.equal(res.headers[HEADERS.elapsed], "7");
    assert.equal(res.headers[HEADERS.truncated], "true");

    h.executor.respond(undefined);
    const fresh = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(fresh.headers[HEADERS.runId], "run-2");
    assert.equal(fresh.headers[HEADERS.truncated], "false");
  });

  test("传给执行器的请求：计划、校验后的入参、主体、触发方式、运行号、取消信号", async () => {
    const h = createGatewayHarness();
    const plan = plain();
    await h.deploy(plan);
    const controller = new AbortController();
    await h.gateway.handle(getq("/v1/sales?months=3", "bob", { signal: controller.signal }));
    const call = h.executor.calls[0];
    assert.ok(call);
    assert.equal(call.plan, plan);
    assert.deepEqual(call.inputs, { months: 3 });
    assert.deepEqual(call.principal, { kind: "caller", caller: caller("bob", { roles: ["sales"], credentials: { dsp_session: "bob-token" } }) });
    assert.equal(call.trigger, "api");
    assert.equal(call.debug, false);
    assert.equal(call.signal, controller.signal);
  });

  test("执行器抛 DspError：按错误码映射状态码，错误体带步骤与路径", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    const cases: Array<[DspErrorCode, number]> = [
      ["INPUT", 400],
      ["AUTH", 401],
      ["FORBIDDEN", 403],
      ["NOT_FOUND", 404],
      ["CONFLICT", 409],
      ["RATE", 429],
      ["TRUNCATED", 422],
      ["LIMIT", 422],
      ["SEMANTIC", 500],
      ["TOOL", 502],
      ["TIMEOUT", 504],
    ];
    for (const [code, status] of cases) {
      h.executor.respond(() => {
        throw new DspError({ code, message: `错误 ${code}`, hint: "提示", stepId: "rows", path: "flow/step[@id='rows']" });
      });
      const res = await h.gateway.handle(get("/v1/sales", "alice"));
      assert.equal(res.status, status, code);
      assert.deepEqual(jsonOf(res).error, { code, message: `错误 ${code}`, hint: "提示", stepId: "rows", path: "flow/step[@id='rows']" });
      assert.match(res.headers[HEADERS.runId] ?? "", /^run-\d+$/);
    }
  });

  test("执行以失败状态结束：按轨迹里的错误返回，并记下步骤与调用次数", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    h.executor.respond(() =>
      okResult(
        { rows: tableProduct },
        {
          stepMeta: { rows: { status: "failed", rows: null, truncated: false, elapsedMs: 4, attempts: 2 } },
          trace: { status: "error", elapsedMs: 5, dbCalls: 2, httpCalls: 1, error: { code: "FORBIDDEN", message: "表 t 不允许读取", stepId: "rows" } },
        },
      ),
    );
    const res = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(res.status, 403);
    assert.equal(jsonOf(res).error?.stepId, "rows");
    const [record] = await h.records();
    assert.ok(record);
    assert.equal(record.status, "error");
    assert.equal(record.errorCode, "FORBIDDEN");
    assert.equal(record.dbCalls, 2);
    assert.equal(record.httpCalls, 1);
    assert.equal(record.steps.rows?.attempts, 2);
  });

  test("执行器抛普通错误或被取消：500 INTERNAL / 504 TIMEOUT，不泄漏堆栈", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    h.executor.respond(() => {
      throw new Error("连接被重置");
    });
    const internal = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(internal.status, 500);
    assert.equal(jsonOf(internal).error?.code, "INTERNAL");
    assert.match(jsonOf(internal).error?.message ?? "", /连接被重置/);
    assert.ok(!textOf(internal.body).includes("at "));

    h.executor.respond(() => {
      const aborted = new Error("The operation was aborted");
      aborted.name = "AbortError";
      throw aborted;
    });
    const cancelled = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(cancelled.status, 504);
    assert.equal(jsonOf(cancelled).error?.code, "TIMEOUT");
  });
});

describe("网关：调用监控", () => {
  test("成功与失败都追加记录：字段完整，不含原始行", async () => {
    const h = createGatewayHarness();
    await h.deploy(plain());
    h.executor.respond(() => okResult({ rows: tableProduct }));
    await h.gateway.handle(get("/v1/sales", "alice"));
    await h.gateway.handle(get("/v1/sales"));
    const records = await h.records();
    assert.equal(records.length, 2);

    const ok = records.find((record) => record.status === "ok");
    assert.ok(ok);
    const fields: Array<keyof CallRecord> = ["runId", "serviceId", "version", "trigger", "callerId", "status", "dbCalls", "httpCalls"];
    assert.deepEqual(pick(ok, fields), { runId: "run-1", serviceId: "sales", version: 1, trigger: "api", callerId: "alice", status: "ok", dbCalls: 1, httpCalls: 0 });
    assert.equal(ok.steps.rows?.rows, 2);
    assert.equal(typeof ok.elapsedMs, "number");
    assert.equal(ok.startedAt, "2026-12-26T02:00:00.000Z");
    assert.equal(ok.endedAt, "2026-12-26T02:00:00.000Z");

    const failed = records.find((record) => record.status === "error");
    assert.ok(failed);
    assert.deepEqual(pick(failed, fields), { runId: "run-2", serviceId: "sales", version: 1, trigger: "api", callerId: "", status: "error", dbCalls: 0, httpCalls: 0 });
    assert.equal(failed.errorCode, "AUTH");
    assert.deepEqual(failed.steps, {});
    assert.ok(!JSON.stringify(records).includes("east"), "调用记录不应含原始行");
  });

  test("命中缓存也记一条，cached 为 true，不重复计数据源调用", async () => {
    const h = createGatewayHarness();
    await h.deploy(cached());
    await h.gateway.handle(get("/v1/sales", "alice"));
    await h.gateway.handle(get("/v1/sales", "alice"));
    const records = await h.records();
    assert.equal(records.length, 2);
    const hit = records.find((record) => record.cached === true);
    assert.ok(hit);
    assert.equal(hit.dbCalls, 0);
    assert.deepEqual(hit.steps, {});
  });

  test("保存、激活、接口调用、禁用：端到端", async () => {
    const h = createGatewayHarness();
    const plan = plain();
    const xml = `<protocol id="sales"/>`;
    h.compiler.add(xml, { plan });
    await h.registry.save({ xml, actor: ALICE });
    assert.equal((await h.gateway.handle(get("/v1/sales", "alice"))).status, 404);
    await h.registry.activate("sales", 1, ALICE);
    assert.equal((await h.gateway.handle(get("/v1/sales", "alice"))).status, 200);
    await h.registry.disable("sales", ALICE);
    const disabled = await h.gateway.handle(get("/v1/sales", "alice"));
    assert.equal(disabled.status, 409);
    assert.equal((await h.records()).find((record) => record.status === "error")?.errorCode, "CONFLICT");
    assert.equal(
      (await h.ports.monitorStore.listAudit())
        .map((event) => event.type)
        .reverse()
        .join(","),
      "save,activate,disable",
    );
  });
});
