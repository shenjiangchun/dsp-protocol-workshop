import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inputSchemaOf, outputSchemaOf } from "../src/gateway/mcp.ts";
import type { McpToolDescriptor } from "../src/gateway/mcp.ts";
import type { Principal } from "../src/core/types.ts";
import {
  ADMIN,
  api,
  caller,
  createGatewayHarness,
  expectDspError,
  makeFacts,
  makeParam,
  makePlan,
  makeStep,
  mcp,
  okResult,
  salesPlan,
  table,
} from "./runtime-helpers.ts";
import type { GatewayUser } from "./runtime-helpers.ts";

const asCaller = (user: GatewayUser): Principal => ({
  kind: "caller",
  caller: caller(user, { roles: user === "bob" ? ["sales"] : [], isAdmin: user === "root" }),
});

const ROWS = [{ region: "east", amount: 10 }];

/** 同时暴露接口与 MCP 工具的服务。 */
const summary = (over: Partial<Parameters<typeof makePlan>[0]> = {}) =>
  salesPlan({
    expose: [api("/v1/sales"), mcp("sales_summary", "各大区销售汇总")],
    ...over,
  });

describe("MCP：工具描述", () => {
  test("有资格的服务：名字、说明、入参结构、输出结构、只读标注", async () => {
    const h = createGatewayHarness();
    await h.deploy(
      summary({
        nodes: [makeStep("rows"), makeStep("note", "render", { outs: [{ name: "out", type: "text", media: "text/markdown" }] })],
        outputs: [{ name: "items", from: "rows", as: "inline" }, { name: "note", from: "note.out", as: "inline" }],
      }),
    );
    const tools = await h.mcp.describeTools();
    assert.deepEqual(tools, [
      {
        name: "sales_summary",
        description: "各大区销售汇总",
        inputSchema: {
          type: "object",
          properties: {
            months: { type: "integer", minimum: 1, maximum: 24, default: "12" },
            region: { type: "string", maxLength: 1000 },
          },
        },
        outputSchema: {
          type: "object",
          properties: { items: { type: "array", items: { type: "object" } }, note: { type: "string" } },
        },
        annotations: { readOnlyHint: true },
      },
    ]);
  });

  test("入参结构：必填、说明、默认值、范围、枚举候选值、多值、日期与日期范围、布尔", async () => {
    const candidates = new Map<string, readonly string[]>([["region", ["east", "west"]]]);
    const schema = inputSchemaOf(
      makePlan({
        inputs: [
          makeParam("region", "enum", { required: true, label: "大区", source: "d.region.code" }),
          makeParam("limit", "integer", { required: true, defaultValue: "100", range: "1,1000" }),
          makeParam("flag", "boolean"),
          makeParam("bizDate", "date"),
          makeParam("period", "daterange"),
          makeParam("tags", "string", { multiple: true, range: "1,20" }),
          makeParam("amount", "number", { range: "0," }),
        ],
      }),
      candidates,
    );
    assert.deepEqual(schema, {
      type: "object",
      required: ["region"],
      properties: {
        region: { type: "string", maxLength: 1000, enum: ["east", "west"], description: "大区" },
        limit: { type: "integer", minimum: 1, maximum: 1000, default: "100" },
        flag: { type: "boolean" },
        bizDate: { type: "string", format: "date", maxLength: 1000 },
        period: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}\\s*,\\s*\\d{4}-\\d{2}-\\d{2}$|^last_\\d+_(days|months)$",
          maxLength: 1000,
          description: "日期范围：YYYY-MM-DD,YYYY-MM-DD、last_N_days 或 last_N_months",
        },
        tags: { type: "array", items: { type: "string", maxLength: 20, minLength: 1 } },
        amount: { type: "number", minimum: 0 },
      },
    });
  });

  test("枚举候选值来自注入的提供者；拿不到候选值时结构里没有 enum", async () => {
    const withProvider = createGatewayHarness({ enumValues: async (source) => (source === "d.region.code" ? ["east", "west"] : undefined) });
    await withProvider.deploy(summary());
    const tool = (await withProvider.mcp.describeTools())[0];
    assert.deepEqual((tool?.inputSchema as { properties: { region: unknown } }).properties.region, { type: "string", maxLength: 1000, enum: ["east", "west"] });

    const without = createGatewayHarness();
    await without.deploy(summary());
    assert.deepEqual((await without.mcp.describeTools())[0]?.inputSchema, {
      type: "object",
      properties: { months: { type: "integer", minimum: 1, maximum: 24, default: "12" }, region: { type: "string", maxLength: 1000 } },
    });
  });

  test("说明缺省用服务名；没有 inline 输出时没有输出结构", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary({ protocolId: "a", expose: [{ kind: "mcp", tool: "a_tool" }], outputs: [{ name: "items", from: "rows", as: "content" }] }));
    const tool = (await h.mcp.describeTools())[0];
    assert.equal(tool?.description, "a");
    assert.equal(tool?.outputSchema, undefined);
    assert.equal(outputSchemaOf(makePlan({ outputs: [] })), undefined);
  });

  test("没有资格的服务不生成工具：协议事实不允许、已禁用、没有 mcp 暴露、没有生效版本", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary({ protocolId: "scripted", expose: [api("/v1/scripted")], facts: makeFacts({ mcpEligible: false, usesSecretCred: true, mcpIneligibleReasons: ["含密钥凭据"] }) }), undefined, "1", ADMIN);
    await h.deploy(summary({ protocolId: "off", expose: [api("/v1/off"), mcp("sales_summary")] }));
    await h.registry.disable("off", { id: "alice", isAdmin: false, roles: [] });
    await h.deploy(summary({ protocolId: "apiOnly", expose: [api("/v1/x")] }));
    h.compiler.add(`<protocol id="draft"/>`, { plan: summary({ protocolId: "draft", expose: [api("/v1/draft")] }) });
    await h.registry.save({ xml: `<protocol id="draft"/>`, actor: { id: "alice", isAdmin: false, roles: [] } });

    assert.deepEqual(await h.mcp.describeTools(), []);
    await h.registry.enable("off", { id: "alice", isAdmin: false, roles: [] });
    assert.deepEqual((await h.mcp.describeTools()).map((tool) => tool.name), ["sales_summary"]);
  });

  test("同名 MCP 工具保存/激活被拒（CONFLICT），先到先得改为显式冲突", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary({ protocolId: "zeta" }));
    await assert.rejects(() => h.deploy(summary({ protocolId: "alpha", expose: [api("/v1/alpha"), mcp("sales_summary", "先到")] })), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "CONFLICT");
      assert.match((err as Error).message, /MCP 工具名「sales_summary」.*占用/);
      return true;
    });
    const tools = await h.mcp.describeTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0]?.description, "各大区销售汇总");
  });
});

describe("MCP：调用", () => {
  test("走与接口相同的执行路径：触发方式 mcp，返回 content、structuredContent 与 _meta", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary());
    h.executor.respond(() => okResult({ rows: { name: "rows", type: "table", value: table(ROWS) } }));
    const result = await h.mcp.invoke("sales_summary", { months: 3 }, asCaller("alice"));

    const call = h.executor.calls[0];
    assert.ok(call);
    assert.equal(call.trigger, "mcp");
    assert.deepEqual(call.inputs, { months: 3 });
    assert.deepEqual(call.principal, { kind: "caller", caller: caller("alice") });
    assert.equal(call.runId, "run-1");

    assert.deepEqual(result.structuredContent, { items: ROWS });
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify({ items: ROWS }) }]);
    assert.deepEqual(result._meta, { runId: "run-1", elapsedMs: 0, truncated: false });
  });

  test("_meta 里有运行号、耗时与是否截断", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary());
    h.executor.respond(() => {
      h.clock.advance(12);
      return okResult(
        { rows: { name: "rows", type: "table", value: table(ROWS) } },
        { stepMeta: { rows: { status: "ok", rows: 1, truncated: true, elapsedMs: 12, attempts: 1 } } },
      );
    });
    const result = await h.mcp.invoke("sales_summary", {}, asCaller("alice"));
    assert.deepEqual(result._meta, { runId: "run-1", elapsedMs: 12, truncated: true });
  });

  test("入参不合法：INPUT，写明是哪个入参；工具不存在：NOT_FOUND；没有调用者身份：FORBIDDEN", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary());
    await expectDspError(() => h.mcp.invoke("sales_summary", { months: 99 }, asCaller("alice")), "INPUT", /入参「months」超出取值范围/);
    await expectDspError(() => h.mcp.invoke("sales_summary", { nope: 1 }, asCaller("alice")), "INPUT", /未声明的入参「nope」/);
    await expectDspError(() => h.mcp.invoke("ghost", {}, asCaller("alice")), "NOT_FOUND", /MCP 工具「ghost」不存在/);
    await expectDspError(() => h.mcp.invoke("sales_summary", {}, { kind: "owner", ownerId: "alice" }), "FORBIDDEN", /调用者身份/);
    await expectDspError(() => h.mcp.invoke("sales_summary", [1] as unknown as Record<string, unknown>, asCaller("alice")), "INPUT", /工具入参必须是对象/);
    assert.equal(h.executor.calls.length, 0);
  });

  test("download 输出给出取文件的地址，文件归调用者；content 输出不经 MCP 返回", async () => {
    const h = createGatewayHarness();
    const ref = await h.ports.artifacts.put({ name: "trend.png", media: "image/png", content: new Uint8Array([1]), ttlMs: 60_000 });
    await h.deploy(
      summary({
        nodes: [makeStep("rows"), makeStep("chart")],
        outputs: [
          { name: "items", from: "rows", as: "inline" },
          { name: "chart", from: "chart.out", as: "download" },
          { name: "doc", from: "doc.out", as: "content" },
        ],
      }),
    );
    h.executor.respond(() => okResult({ rows: { name: "rows", type: "table", value: table(ROWS) }, "chart.out": { name: "out", type: "file", media: "image/png", value: ref } }));
    const result = await h.mcp.invoke("sales_summary", {}, asCaller("alice"));
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ["chart", "items"]);
    const chart = result.structuredContent.chart as { url: string; handle: string };
    assert.equal(chart.handle, ref.handle);
    assert.equal((await h.gateway.handle({ method: "GET", path: chart.url, query: {}, headers: {}, cookies: { dsp_session: "alice-token" } })).status, 200);
    assert.equal((await h.gateway.handle({ method: "GET", path: chart.url, query: {}, headers: {}, cookies: { dsp_session: "bob-token" } })).status, 403);
  });

  test("每次调用写入监控记录，触发方式 mcp；失败也记", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary());
    await h.mcp.invoke("sales_summary", {}, asCaller("bob"));
    h.executor.respond(() => {
      throw new Error("炸了");
    });
    await assert.rejects(h.mcp.invoke("sales_summary", {}, asCaller("bob")), /炸了/);
    const records = await h.records();
    assert.deepEqual(
      records.map((record) => [record.trigger, record.callerId, record.status, record.errorCode ?? null]),
      [
        ["mcp", "bob", "error", "INTERNAL"],
        ["mcp", "bob", "ok", null],
      ],
    );
  });
});

describe("MCP：描述辅助", () => {
  test("outputSchemaOf 按产物类型给出结构", () => {
    const plan = makePlan({
      nodes: [makeStep("t"), makeStep("x", "expr"), makeStep("f", "render", { outs: [{ name: "out", type: "file", media: "image/png" }] })],
      outputs: [
        { name: "a", from: "t", as: "inline" },
        { name: "b", from: "x", as: "inline" },
        { name: "c", from: "f.out", as: "inline" },
        { name: "d", from: "t", as: "download" },
      ],
    });
    const schema = outputSchemaOf(plan) as { properties: Record<string, { type?: string; items?: unknown }> };
    assert.deepEqual(Object.keys(schema.properties), ["a", "b", "c"]);
    assert.deepEqual(schema.properties.a, { type: "array", items: { type: "object" } });
    assert.deepEqual(schema.properties.b, {});
    assert.equal(schema.properties.c?.type, "object");
  });

  test("工具描述只含约定的字段", async () => {
    const h = createGatewayHarness();
    await h.deploy(summary());
    const tool: McpToolDescriptor | undefined = (await h.mcp.describeTools())[0];
    assert.deepEqual(Object.keys(tool ?? {}).sort(), ["annotations", "description", "inputSchema", "name", "outputSchema"]);
  });
});
