// 运行期测试共用的替身与夹具：假的编译器、假的执行器，以及计划、服务记录、版本记录的构造器。
// 假编译器按 XML 文本查表；没登记的文本只从根元素取 id、从 meta 取 name，配一个空计划。
// 假执行器默认按步骤的工具给出空产物，测试用 respond 换成自己的结果。

import assert from "node:assert/strict";
import { createFakeRuntimePorts } from "../src/platform/local/memory-ports.ts";
import type { FakeUsers } from "../src/platform/local/memory-ports.ts";
import type { Issue } from "../src/core/errors.ts";
import type { Table } from "../src/core/table.ts";
import type { Caller, Product, StepMeta } from "../src/core/types.ts";
import { Gateway } from "../src/gateway/handler.ts";
import { McpTools } from "../src/gateway/mcp.ts";
import type { EnumValuesProvider, GatewayOutput, GatewayRequest, GatewayResponse, PlatformPolicy } from "../src/gateway/types.ts";
import type {
  BodyPlan,
  ExposePlan,
  InputParamPlan,
  InputType,
  OutputPlan,
  Plan,
  PlanNode,
  PlanStep,
  ProductPlan,
  ProtocolFacts,
  ResolvedPolicies,
  TestCasePlan,
} from "../src/protocol/plan.ts";
import { Registry } from "../src/registry/registry.ts";
import type { ServiceRecord, VersionRecord } from "../src/registry/types.ts";
import type { CallRecord, CompileResult, Compiler, ExecutionRequest, ExecutionResult, Executor } from "../src/runtime-contract.ts";
import { hashText, productTypeOfStep } from "../src/runtime-contract.ts";

export const T0 = "2026-12-01T00:00:00.000Z";

export const caller = (id: string, extra: Partial<Caller> = {}): Caller => ({
  id,
  roles: [],
  isAdmin: false,
  credentials: {},
  ...extra,
});

export const actor = (id: string, extra: { isAdmin?: boolean; roles?: string[] } = {}) => ({
  id,
  isAdmin: extra.isAdmin ?? false,
  roles: extra.roles ?? [],
});

export const ALICE = actor("alice");
export const BOB = actor("bob");
export const ADMIN = actor("root", { isAdmin: true });
export const REVIEWER = actor("reviewer", { roles: ["dsp-reviewer"] });

export function makeFacts(over: Partial<ProtocolFacts> = {}): ProtocolFacts {
  return {
    risk: "low",
    usesScript: false,
    usesSecretCred: false,
    usesCallerCred: false,
    usesLlm: false,
    hasWrite: false,
    anonymous: false,
    dependsOnCaller: false,
    nondeterministic: false,
    mcpEligible: true,
    mcpIneligibleReasons: [],
    activation: "self",
    activationReasons: [],
    warnings: [],
    ...over,
  };
}

export function makePolicies(over: Partial<ResolvedPolicies> = {}): ResolvedPolicies {
  return {
    timeoutMs: 60_000,
    maxRows: 10_000,
    maxDbCalls: 8,
    maxHttpCalls: 16,
    maxNodes: 40,
    maxConcurrency: 8,
    masking: "inherit",
    onSemanticChange: "flag",
    tz: "Asia/Shanghai",
    ...over,
  };
}

export function makeParam(name: string, type: InputType = "string", extra: Partial<InputParamPlan> = {}): InputParamPlan {
  return { name, type, required: false, multiple: false, ...extra };
}

export function testCase(name = "默认用例"): TestCasePlan {
  return { name, with: [], expects: [] };
}

/** 造一个步骤。tool 决定默认的步骤体；extra.body 可以整体替换步骤体。 */
export function makeStep(id: string, tool = "sql", extra: Partial<PlanStep> = {}): PlanStep {
  const { body: bodyOverride, ...rest } = extra;
  const body = stepBody(tool, extra.outs, bodyOverride);
  return { kind: "step", id, tool, from: [], path: `flow/step[@id='${id}']`, retry: 0, retryOn: [], onError: "abort", ins: [], outs: [], ...rest, body };
}

function stepBody(tool: string, outs: ProductPlan[] | undefined, override: BodyPlan | undefined): BodyPlan {
  if (override !== undefined) return override;
  switch (tool) {
    case "sql":
      return { kind: "sql", renderSql: () => "SELECT 1", dialect: "mysql", datasource: "dw", maxRows: 100, onTruncate: "error", tables: [], columns: {} };
    case "formula":
      return { kind: "formula", ops: [] };
    case "expr":
      return { kind: "expr", expr: () => ({}) };
    case "protocol":
      return { kind: "protocol", call: { id: "dep" }, renderArgs: () => ({}) };
    case "script":
      return { kind: "script", lang: "javascript", code: "return 1", capabilities: [], libs: [] };
    case "http":
      return { kind: "http", render: () => ({ method: "GET", url: "https://api.example.com/", headers: {}, effect: "read" }), effect: "read" };
    case "llm":
      return { kind: "llm", renderPrompt: () => "hi" };
    default:
      return { kind: "render", to: fileOutput(outs) ? "xlsx" : "md", options: {} };
  }
}

function fileOutput(outs: ProductPlan[] | undefined): boolean {
  return outs !== undefined && outs.some((out) => out.type === "file");
}

/** 造一个计划。stepIndex 由 nodes 推出来，tests 默认带一个用例。 */
export function makePlan(over: Partial<Plan> = {}): Plan {
  const nodes = over.nodes ?? [makeStep("rows")];
  const stepIndex: Record<string, PlanStep> = {};
  const walk = (list: PlanNode[]): void => {
    for (const node of list) {
      if (node.kind === "step") stepIndex[node.id] = node;
      else if (node.kind === "choose") {
        node.branches.forEach((branch) => walk(branch.body));
        if (node.otherwise) walk(node.otherwise);
      } else if (node.kind === "parallel") node.branches.forEach((branch) => walk(branch.body));
      else walk(node.body);
    }
  };
  walk(nodes);
  return {
    protocolId: "demo",
    inputs: [],
    nodes,
    outputs: [{ name: "items", from: "rows", as: "inline" }],
    expose: [],
    policies: makePolicies(),
    facts: makeFacts(),
    tests: [testCase()],
    ...over,
    stepIndex,
  };
}

export const api = (path: string, extra: Partial<Extract<ExposePlan, { kind: "api" }>> = {}): Extract<ExposePlan, { kind: "api" }> => ({
  kind: "api",
  method: "GET",
  path,
  auth: "sso",
  ...extra,
});

export const mcp = (tool: string, description = "演示工具"): Extract<ExposePlan, { kind: "mcp" }> => ({
  kind: "mcp",
  tool,
  description,
});

/** 每个计划配一段互不相同的 XML，内容哈希才会不同。 */
export function xmlOf(protocolId: string, tag: string): string {
  return `<protocol id="${protocolId}" data-tag="${tag}"/>`;
}

export function makeService(over: Partial<ServiceRecord> = {}): ServiceRecord {
  return { id: "demo", name: "演示服务", ownerId: "alice", enabled: true, alias: {}, revision: 1, createdAt: T0, updatedAt: T0, ...over };
}

export function makeVersion(over: Partial<VersionRecord> = {}): VersionRecord {
  const plan = over.plan ?? makePlan();
  const xml = over.xml ?? xmlOf(plan.protocolId, "1");
  return {
    serviceId: "demo",
    version: 1,
    xml,
    contentHash: hashText(xml),
    state: "draft",
    activatable: true,
    issues: [],
    createdBy: "alice",
    createdAt: T0,
    plan,
    ...over,
  };
}

export function table(rows: Record<string, unknown>[], columns?: string[]): Table {
  const names = columns ?? [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return {
    columns: names.map((name) => ({ name, type: "string" as const })),
    rows,
  };
}

export const EMPTY_TABLE: Table = table([]);

/** 从 XML 文本里取根元素的 id 与 meta 的 name，取不到就是 undefined。 */
function scan(xml: string): { protocolId: string | undefined; name: string | undefined } {
  return {
    protocolId: /<protocol\b[^>]*\bid="([^"]+)"/.exec(xml)?.[1],
    name: /<meta\b[^>]*\bname="([^"]+)"/.exec(xml)?.[1],
  };
}

export class FakeCompiler implements Compiler {
  private readonly entries = new Map<string, CompileResult>();

  /** 登记一段 XML 的编译结果。没给的 id 与 name 从 XML 文本里取。 */
  add(xml: string, result: Partial<CompileResult> = {}): this {
    this.entries.set(xml, { ...scan(xml), errors: [], warnings: [], ...result });
    return this;
  }

  compile(xml: string): CompileResult {
    const hit = this.entries.get(xml);
    if (hit !== undefined) return hit;
    const { protocolId, name } = scan(xml);
    if (protocolId === undefined) {
      return { errors: [{ code: "XML_PARSE", message: "根元素缺少 id", path: "/protocol[1]" }], warnings: [] };
    }
    return { protocolId, name, plan: makePlan({ protocolId }), errors: [], warnings: [] };
  }
}

export function okResult(outputs: Record<string, Product>, over: Partial<ExecutionResult> = {}): ExecutionResult {
  const stepMeta: Record<string, StepMeta> = {};
  for (const name of Object.keys(outputs)) {
    const stepId = name.split(".")[0] ?? name;
    const value = outputs[name]?.value;
    const rows = Array.isArray((value as { rows?: unknown } | undefined)?.rows) ? ((value as { rows: unknown[] }).rows.length) : null;
    stepMeta[stepId] = { status: "ok", rows: outputs[name]?.type === "table" ? rows : null, truncated: false, elapsedMs: 1, attempts: 1 };
  }
  return { outputs, stepMeta, trace: { status: "ok", elapsedMs: 1, dbCalls: 1, httpCalls: 0 }, ...over };
}

function defaultResult(req: ExecutionRequest): ExecutionResult {
  const outputs: Record<string, Product> = {};
  for (const step of Object.values(req.plan.stepIndex)) {
    const type = productTypeOfStep(step) ?? "json";
    const out = step.outs[0];
    const value = type === "table" ? EMPTY_TABLE : type === "text" ? "" : {};
    outputs[step.id] = { name: step.id, type, media: out?.media, value };
    if (out !== undefined) outputs[`${step.id}.${out.name}`] = { name: out.name, type: out.type ?? type, media: out.media, value };
  }
  return okResult(outputs);
}

export type Responder = (req: ExecutionRequest) => ExecutionResult | Promise<ExecutionResult>;

export interface FakeExecutor extends Executor {
  /** 收到的全部执行请求。 */
  readonly calls: readonly ExecutionRequest[];
  /** 换掉执行结果；传 undefined 恢复默认。 */
  respond(responder: Responder | undefined): void;
}

export function createFakeExecutor(responder?: Responder): FakeExecutor {
  const calls: ExecutionRequest[] = [];
  let current = responder;
  return Object.assign(
    async (req: ExecutionRequest): Promise<ExecutionResult> => {
      calls.push(req);
      return current === undefined ? defaultResult(req) : current(req);
    },
    {
      calls,
      respond(next: Responder | undefined): void {
        current = next;
      },
    },
  );
}

/** 断言一个 promise 以指定错误码的 DspError 拒绝，并返回它。 */
export async function expectDspError(run: () => Promise<unknown>, code: string, message?: RegExp): Promise<DspErrorLike> {
  try {
    await run();
  } catch (err) {
    const dsp = err as DspErrorLike;
    assert.equal(dsp.code, code, `错误码应是 ${code}，实际 ${(dsp as DspErrorLike).code}：${String(dsp.message)}`);
    if (message !== undefined) assert.match(String(dsp.message), message);
    return dsp;
  }
  throw new assert.AssertionError({ message: `应当以 ${code} 拒绝，但没有抛错` });
}

export interface DspErrorLike {
  code: string;
  message: string;
  hint?: string;
  path?: string;
  stepId?: string;
  detail?: unknown;
}

export const issue = (message: string, over: Partial<Issue> = {}): Issue => ({ code: "SEMANTIC", message, ...over });

// ───────────── 网关与 MCP 测试的夹具 ─────────────

/** 可拨动的时钟：默认是上海时间 2026-12-26 10:00。 */
export function createClock(start = "2026-12-26T02:00:00.000Z"): { now: () => Date; advance(deltaMs: number): void } {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms),
    advance(deltaMs) {
      ms += deltaMs;
    },
  };
}

/** 可登录的用户：令牌是“用户名-token”。 */
export const GATEWAY_USERS: FakeUsers = {
  alice: { token: "alice-token", roles: [], isAdmin: false },
  bob: { token: "bob-token", roles: ["sales"], isAdmin: false },
  root: { token: "root-token", roles: [], isAdmin: true },
};

export type GatewayUser = "alice" | "bob" | "root";

export interface GatewayHarnessOptions {
  anonymousAllowed?: boolean;
  users?: FakeUsers;
  enumValues?: EnumValuesProvider;
  downloadTtlMs?: number;
}

/** 注册表、网关、MCP 与全部内存端口凑在一起，共用一个时钟；运行号是 run-1、run-2…… */
export function createGatewayHarness(options: GatewayHarnessOptions = {}) {
  const clock = createClock();
  const ports = createFakeRuntimePorts({ users: options.users ?? GATEWAY_USERS, now: clock.now });
  const compiler = new FakeCompiler();
  const executor = createFakeExecutor();
  let seq = 0;
  const registry = new Registry({
    store: ports.registryStore,
    compiler,
    audit: ports.recorder,
    now: clock.now,
    runTests: async (plan) => ({ ok: true, results: plan.tests.map((testCase) => ({ name: testCase.name, ok: true })) }),
  });
  const gateway = new Gateway({
    registry,
    executor,
    auth: ports.authenticator,
    rateLimiter: ports.rateLimiter,
    cache: ports.cache,
    artifacts: ports.artifacts,
    enumValues: options.enumValues,
    now: clock.now,
    runId: () => `run-${++seq}`,
    policy: { anonymousAllowed: options.anonymousAllowed ?? false },
    recorder: ports.recorder,
    downloadTtlMs: options.downloadTtlMs,
  });
  const mcp = new McpTools(gateway);
  /**
   * 保存并激活一个计划（版本 1）。owner 是保存人（也就是负责人）；须第二人激活的版本用 activator 激活，默认还是 owner。
   */
  const deploy = async (plan: Plan, owner: ReturnType<typeof actor> = ALICE, tag = "1", activator: ReturnType<typeof actor> = owner): Promise<string> => {
    const xml = xmlOf(plan.protocolId, tag);
    compiler.add(xml, { plan });
    await registry.save({ xml, actor: owner });
    await registry.activate(plan.protocolId, 1, activator);
    return plan.protocolId;
  };
  /** 等记录器把队列写完，再取出全部调用记录。 */
  const records = async (): Promise<CallRecord[]> => {
    await ports.recorder.flush();
    return ports.monitorStore.query({ limit: 1000 });
  };
  return { clock, ports, compiler, executor, registry, gateway, mcp, deploy, records };
}

export type GatewayHarness = ReturnType<typeof createGatewayHarness>;

const cookiesOf = (user: GatewayUser | undefined): Record<string, string> => (user === undefined ? {} : { dsp_session: `${user}-token` });

export function get(path: string, user?: GatewayUser, extra: Partial<GatewayRequest> = {}): GatewayRequest {
  return { method: "GET", path, query: {}, headers: {}, cookies: cookiesOf(user), ...extra };
}

export function post(path: string, body: unknown, user?: GatewayUser, extra: Partial<GatewayRequest> = {}): GatewayRequest {
  return { method: "POST", path, query: {}, headers: {}, cookies: cookiesOf(user), body, ...extra };
}

export function textOf(body: string | Uint8Array | ((out: { write(chunk: string | Uint8Array): void; end(): void }) => void)): string {
  return typeof body === "string" ? body : body instanceof Uint8Array ? Buffer.from(body).toString("utf8") : "";
}

export interface JsonBody {
  [key: string]: unknown;
  error?: { code: string; message: string; hint?: string; stepId?: string; path?: string };
}

export function jsonOf(res: GatewayOutput): JsonBody {
  const body = typeof res.body === "string" ? res.body : res.body instanceof Uint8Array ? Buffer.from(res.body).toString("utf8") : "";
  return JSON.parse(body) as JsonBody;
}

/** 一个典型的 JSON 接口服务：入参 months（整数，默认 12）与 region（枚举），输出 items。 */
export function salesPlan(over: Partial<Plan> = {}): Plan {
  return makePlan({
    protocolId: "sales",
    inputs: [makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { source: "d.region.code" })],
    nodes: [makeStep("rows")],
    outputs: [{ name: "items", from: "rows", as: "inline" }],
    expose: [api("/v1/sales", { rate: { count: 3, windowMs: 60_000 } })],
    ...over,
  });
}

/** 把 `a=1&b=2&b=3` 解析成网关请求的查询串：同名多次出现时是数组。 */
export function queryOf(text: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of new URLSearchParams(text).entries()) {
    const current = out[key];
    if (current === undefined) out[key] = value;
    else if (Array.isArray(current)) current.push(value);
    else out[key] = [current, value];
  }
  return out;
}

/** GET 请求：路径后面可以直接带查询串。 */
export function getq(pathAndQuery: string, user?: GatewayUser, extra: Partial<GatewayRequest> = {}): GatewayRequest {
  const [path = "/", queryString = ""] = pathAndQuery.split("?", 2) as [string, string | undefined];
  return get(path, user, { ...extra, query: { ...queryOf(queryString ?? ""), ...extra.query } });
}
