// 工具测试共用的替身：假运行时与假端口、步骤节点、断言辅助。
// 假端口把收到的请求记下来，并能模拟截断、超时、拒绝等情形。全部在内存里完成，不联网。

import assert from "node:assert/strict";
import { DspError, type DspErrorCode } from "../src/core/errors.ts";
import { tableFromRows, type Table } from "../src/core/table.ts";
import { DEFAULT_LIMITS, type FileRef, type Limits, type Principal } from "../src/core/types.ts";
import type { LogEvent, ResolvedRef, RunEvent, Runtime, ToolCall } from "../src/engine/types.ts";
import type {
  ArtifactStore,
  CredentialPort,
  DataPermissionPort,
  Effect,
  HttpPort,
  LlmPort,
  LlmRequest,
  LlmResult,
  OutboundPolicy,
  OutboundRequest,
  OutboundResponse,
  PermissionDecision,
  PermissionRequest,
  PortContext,
  PutArtifact,
  QueryPort,
  QueryRequest,
  QueryResult,
  RenderOutput,
  RenderPort,
  RenderRequest,
  ResolvedCredential,
  SandboxPort,
  SandboxRequest,
  SqlRewriteDecision,
  SqlRewriteRequest,
  ToolPorts,
} from "../src/platform/ports.ts";
import type { BodyPlan, Plan, PlanStep, ProductPlan, Scope } from "../src/protocol/plan.ts";

// ───────────── 夹具 ─────────────

export const callerPrincipal: Principal = {
  kind: "caller",
  caller: { id: "u-1", roles: ["analyst"], isAdmin: false, credentials: {} },
};
export const ownerPrincipal: Principal = { kind: "owner", ownerId: "owner-1" };

export const ordersTable: Table = tableFromRows([
  { id: 1, region: "east", amount: 120 },
  { id: 2, region: "east", amount: 80 },
  { id: 3, region: "west", amount: 60 },
]);
export const targetsTable: Table = tableFromRows([
  { region: "east", target: 200 },
  { region: "west", target: 50 },
]);

/** n 行的表格，只有 id 一列（1 到 n）。 */
export function rowsTable(n: number): Table {
  return tableFromRows(Array.from({ length: n }, (_, index) => ({ id: index + 1 })));
}

export function fileRef(name = "out.bin", media = "application/octet-stream"): FileRef {
  return { handle: `handle-${name}`, name, media, size: 3 };
}

/** 假的凭据值。测试据此断言：请求头里有它们，任何错误信息里没有它们。 */
export const SECRET_VALUES = ["s3cret-bearer-value", "s3cret-header-value", "s3cret-cookie-value"] as const;

/** 断言一段文本或一个可序列化的值里没有任何凭据的值。 */
export function assertNoCredentialLeak(value: unknown): void {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  for (const secret of SECRET_VALUES) {
    assert.ok(!text.includes(secret), `不应出现凭据的值：${secret}`);
  }
}

/** 把错误的全部文本（问题、原因、堆栈）合成一段，用来检查有没有泄露。 */
export function errorText(error: unknown): string {
  if (!(error instanceof DspError)) return String(error);
  return `${JSON.stringify(error.toIssue())}\n${error.message}\n${String(error.cause ?? "")}\n${error.stack ?? ""}`;
}

export function timeoutError(): Error {
  const error = new Error("operation timed out");
  error.name = "TimeoutError";
  return error;
}

export function connectionError(code = "ECONNREFUSED"): Error {
  return Object.assign(new Error("connect failed"), { code });
}

// ───────────── 假端口 ─────────────

export class FakeQueryPort implements QueryPort {
  readonly calls: QueryRequest[] = [];
  /** 按请求返回结果，或者抛错来模拟超时、失败。 */
  respond: (req: QueryRequest) => QueryResult = () => ({ table: tableFromRows([]), elapsedMs: 0 });

  async query(req: QueryRequest): Promise<QueryResult> {
    this.calls.push(req);
    return this.respond(req);
  }
}

/** 按语句里出现的表名返回对应表格的假查询端口；都不匹配时返回空表格。 */
export function queryWithTables(tables: Record<string, Table>): FakeQueryPort {
  const port = new FakeQueryPort();
  port.respond = (req) => {
    const hit = Object.entries(tables).find(([name]) => req.sql.includes(name));
    return { table: hit === undefined ? tableFromRows([]) : hit[1], elapsedMs: 1 };
  };
  return port;
}

export class FakePermissionPort implements DataPermissionPort {
  readonly calls: PermissionRequest[] = [];
  /** 被拒绝的表 → 原因；写 true 表示没有原因。 */
  denied: Record<string, string | true> = {};
  /** 不给出判定的表。 */
  silent: string[] = [];
  /** 设置后端口抛出这个错误。 */
  failure: unknown = undefined;
  /** 设置后走 authorizeSql（平台 SQL 重写入口）；不设置时该方法是 undefined，sql 工具回退到表级 check。 */
  authorizeSql?: (req: SqlRewriteRequest) => Promise<SqlRewriteDecision>;

  async check(req: PermissionRequest): Promise<PermissionDecision[]> {
    this.calls.push(req);
    if (this.failure !== undefined) throw this.failure;
    return req.tables
      .filter(({ table }) => !this.silent.includes(table))
      .map(({ table }) => {
        const reason = this.denied[table];
        if (reason === undefined) return { table, allowed: true };
        return reason === true ? { table, allowed: false } : { table, allowed: false, reason };
      });
  }
}

export class FakeCredentialPort implements CredentialPort {
  readonly calls: Array<{ ref: string; context: PortContext | undefined }> = [];
  credentials: Record<string, ResolvedCredential | null> = {
    "secret:TOKEN": { kind: "bearer", value: SECRET_VALUES[0] },
    "secret:KEY": { kind: "header", name: "X-Api-Key", value: SECRET_VALUES[1] },
    "caller:cookie": { kind: "cookie", name: "SSO_SESSION", value: SECRET_VALUES[2] },
  };
  failure: unknown = undefined;

  async resolve(ref: string, context: PortContext): Promise<ResolvedCredential | null> {
    this.calls.push({ ref, context });
    if (this.failure !== undefined) throw this.failure;
    return this.credentials[ref] ?? null;
  }
}

export class FakeOutboundPolicy implements OutboundPolicy {
  allowed = true;
  reason: string | undefined = undefined;
  readonly calls: Array<{ url: URL; effect: Effect }> = [];

  check(url: URL, effect: Effect): { allowed: boolean; reason?: string } {
    this.calls.push({ url, effect });
    return { allowed: this.allowed, reason: this.reason };
  }
}

export class FakeHttpPort implements HttpPort {
  readonly sent: OutboundRequest[] = [];
  response: OutboundResponse = { status: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}' };
  failure: unknown = undefined;

  async send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    if (this.failure !== undefined) throw this.failure;
    return this.response;
  }
}

export class FakeSandboxPort implements SandboxPort {
  available = true;
  result: unknown = { out: "done" };
  failure: unknown = undefined;
  readonly calls: SandboxRequest[] = [];

  isAvailable(lang: string): boolean {
    return this.available && lang === "javascript";
  }

  async run(req: SandboxRequest): Promise<unknown> {
    this.calls.push(req);
    if (this.failure !== undefined) throw this.failure;
    return this.result;
  }
}

export class FakeLlmPort implements LlmPort {
  available = true;
  result: LlmResult = { text: "解读文字", tokensIn: 12, tokensOut: 6 };
  failure: unknown = undefined;
  readonly calls: LlmRequest[] = [];

  isAvailable(): boolean {
    return this.available;
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls.push(req);
    if (this.failure !== undefined) throw this.failure;
    return this.result;
  }
}

export class FakeRenderPort implements RenderPort {
  targetsList: string[] = ["xlsx", "png", "svg", "pdf", "docx"];
  output: RenderOutput = { media: "application/octet-stream", bytes: new Uint8Array([1, 2, 3]) };
  failure: unknown = undefined;
  readonly calls: RenderRequest[] = [];

  targets(): string[] {
    return this.targetsList;
  }

  async render(req: RenderRequest): Promise<RenderOutput> {
    this.calls.push(req);
    if (this.failure !== undefined) throw this.failure;
    return this.output;
  }
}

export class FakeArtifactStore implements ArtifactStore {
  readonly puts: PutArtifact[] = [];
  /** 设置后 put 返回它（用来模拟不合规的返回值）。 */
  override: unknown = undefined;
  failure: unknown = undefined;

  async put(req: PutArtifact): Promise<FileRef> {
    this.puts.push(req);
    if (this.failure !== undefined) throw this.failure;
    if (this.override !== undefined) return this.override as FileRef;
    const size = typeof req.content === "string" ? req.content.length : req.content.byteLength;
    return { handle: `handle-${String(this.puts.length)}`, name: req.name, media: req.media, size };
  }

  async get(): Promise<string | Uint8Array> {
    throw new Error("工具测试不读取产物");
  }
}

// ───────────── 假运行时 ─────────────

const TEST_PLAN: Plan = {
  protocolId: "test.tools",
  inputs: [],
  nodes: [],
  outputs: [],
  expose: [],
  policies: {
    timeoutMs: 30_000,
    maxRows: 10_000,
    maxDbCalls: 8,
    maxHttpCalls: 16,
    maxNodes: 40,
    maxConcurrency: 4,
    masking: "inherit",
    onSemanticChange: "flag",
    tz: "Asia/Shanghai",
  },
  facts: {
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
  },
  tests: [],
  stepIndex: {},
};

export interface RuntimeOptions {
  /** 替换端口；写 null 表示没有这个端口。没写的端口用默认的假实现。 */
  ports?: { [K in keyof ToolPorts]?: ToolPorts[K] | null };
  principal?: Principal;
  limits?: Partial<Limits>;
  /** 覆盖计划里的策略（llm 每日配额这类）。 */
  policies?: Partial<Plan["policies"]>;
  /** 覆盖计划里的协议 id（配额计数按它分键）。 */
  protocolId?: string;
  /** 覆盖运行期的写操作放行开关（默认放行，接口调用的口径）。 */
  allowWrites?: boolean;
  /** 测试环境：跳过数据权限校验。 */
  devNoPermissionCheck?: boolean;
  /** 带截断标记的引用。 */
  truncated?: string[];
  /** 被调协议的返回值；写 error 时 callProtocol 抛出它。 */
  protocolOutput?: Record<string, unknown>;
  protocolError?: unknown;
  signal?: AbortSignal;
}

export interface FakeRuntime extends Runtime {
  readonly logs: LogEvent[];
  readonly events: RunEvent[];
  readonly protocolCalls: Array<{ id: string; version?: number; alias?: string; args: Record<string, unknown> }>;
  /** 数据源调用次数（countDbCall 每调一次加一）。 */
  dbCalls: number;
  /** 出站调用次数（countHttpCall 每调一次加一）。 */
  httpCalls: number;
}

/** 造一个假运行时：端口齐全且都放行，主体是调用者。 */
export function makeRuntime(options: RuntimeOptions = {}): FakeRuntime {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const fakes: ToolPorts = {
    query: new FakeQueryPort(),
    sandbox: new FakeSandboxPort(),
    http: new FakeHttpPort(),
    outbound: new FakeOutboundPolicy(),
    credentials: new FakeCredentialPort(),
    render: new FakeRenderPort(),
    artifacts: new FakeArtifactStore(),
    llm: new FakeLlmPort(),
    permission: new FakePermissionPort(),
  };
  // 默认端口里没有的（例如 semantics）也可以通过 ports 传进来。
  const names = new Set<string>([...Object.keys(fakes), ...Object.keys(options.ports ?? {})]);
  const ports: ToolPorts = {};
  const override = options.ports;
  for (const name of names) {
    const chosen =
      override !== undefined && Object.hasOwn(override, name)
        ? (override as Record<string, unknown>)[name]
        : (fakes as Record<string, unknown>)[name];
    if (chosen !== null && chosen !== undefined) (ports as Record<string, unknown>)[name] = chosen;
  }

  const truncated = new Set(options.truncated ?? []);
  const logs: LogEvent[] = [];
  const events: RunEvent[] = [];
  const protocolCalls: FakeRuntime["protocolCalls"] = [];
  const counters = { db: 0, http: 0 };
  const rt: FakeRuntime = {
    runId: "run-1",
    requestId: "req-1",
    trigger: "api",
    principal: options.principal ?? callerPrincipal,
    plan: { ...TEST_PLAN, ...(options.protocolId === undefined ? {} : { protocolId: options.protocolId }), policies: { ...TEST_PLAN.policies, ...options.policies } },
    ports,
    limits,
    tz: "Asia/Shanghai",
    signal: options.signal ?? new AbortController().signal,
    debug: false,
    allowWrites: options.allowWrites ?? true,
    inputs: {},
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    log(level, message, data) {
      logs.push({ level, message, data });
    },
    emit(event) {
      events.push(event);
    },
    expr() {
      throw new Error("测试运行时没有表达式编译器");
    },
    async callProtocol(args) {
      protocolCalls.push(args);
      if (options.protocolError !== undefined) throw options.protocolError;
      return options.protocolOutput ?? {};
    },
    countDbCall() {
      counters.db += 1;
      rt.dbCalls = counters.db;
      if (counters.db > limits.maxDbCalls) throw new DspError({ code: "LIMIT", message: "数据源调用次数超过上限" });
    },
    countHttpCall() {
      counters.http += 1;
      rt.httpCalls = counters.http;
      if (counters.http > limits.maxHttpCalls) throw new DspError({ code: "LIMIT", message: "出站调用次数超过上限" });
    },
    account() {},
    metaOf() {
      return undefined;
    },
    isTruncated(ref) {
      return truncated.has(ref);
    },
    devNoPermissionCheck: options.devNoPermissionCheck ?? false,
    logs,
    events,
    protocolCalls,
    dbCalls: 0,
    httpCalls: 0,
  };
  return rt;
}

// ───────────── 步骤与调用 ─────────────

/** 造一个步骤节点。id 默认是“工具名 + Step”，path 按它生成。 */
export function makeStep(tool: string, body: BodyPlan, extra: Partial<PlanStep> = {}): PlanStep {
  const id = extra.id ?? `${tool}Step`;
  return {
    kind: "step",
    id,
    tool,
    from: [],
    retry: 0,
    retryOn: [],
    onError: "abort",
    ins: [],
    outs: [],
    body,
    ...extra,
    path: extra.path ?? `flow/step[@id='${id}']`,
  };
}

/** 造一个产物声明。 */
export function out(name: string, type?: ProductPlan["type"], media?: string): ProductPlan {
  return media === undefined ? { name, type } : { name, type, media };
}

export interface CallOptions {
  inputs?: Record<string, unknown>;
  bindings?: Record<string, unknown>;
  /** 追加到作用域里的内容（默认作用域是入参与绑定的合并）。 */
  scope?: Scope;
  /** 能被 resolve 取到的引用 → 值。 */
  refs?: Record<string, unknown>;
  /** 带截断标记的引用：resolve 的结果与 rt.isTruncated 都会反映。 */
  truncated?: string[];
  rt?: Runtime;
  /** 替换 resolve；默认实现按 refs、bindings、inputs 解析。 */
  resolve?: (ref: string) => ResolvedRef | undefined;
}

/** 造一次工具调用。 */
export function makeCall(step: PlanStep, options: CallOptions = {}): ToolCall {
  const rt = options.rt ?? makeRuntime();
  const inputs = options.inputs ?? {};
  const bindings = options.bindings ?? {};
  const refs = options.refs ?? {};
  const truncated = new Set(options.truncated ?? []);
  const scope: Scope = { ...inputs, ...bindings, ...(options.scope ?? {}) };
  const fallback = (ref: string): ResolvedRef | undefined => {
    const name = ref.slice(ref.lastIndexOf(".") + 1);
    let value: unknown;
    if (Object.hasOwn(refs, ref)) value = refs[ref];
    else if (Object.hasOwn(bindings, name)) value = bindings[name];
    else if (ref.startsWith("inputs.") && Object.hasOwn(inputs, name)) value = inputs[name];
    else return undefined;
    return { value, truncated: truncated.has(ref) || rt.isTruncated(ref) };
  };
  return { stepId: step.id, node: step, inputs, bindings, scope, resolve: options.resolve ?? fallback, rt };
}

// ───────────── 断言辅助 ─────────────

/**
 * 执行 fn，断言它抛出指定错误码的 DspError，返回这个错误供进一步断言。
 * check 用来追加断言，例如信息匹配、detail。位置与修复提示用 assertLocated 单独断言
 * （原样透传的 DspError 不带这些，所以不在这里统一要求）。
 */
export async function expectDsp(
  fn: () => unknown | Promise<unknown>,
  code: DspErrorCode,
  check?: (error: DspError) => void,
): Promise<DspError> {
  let rejected: unknown = undefined;
  let thrown = false;
  try {
    await fn();
  } catch (error) {
    rejected = error;
    thrown = true;
  }
  assert.ok(thrown, `应抛出 DspError（${code}），但代码正常返回了`);
  assert.ok(rejected instanceof DspError, `应抛出 DspError（${code}），实际为：${String(rejected)}`);
  assert.equal(rejected.code, code, `错误码应为 ${code}，实际信息：${rejected.message}`);
  check?.(rejected);
  return rejected;
}

/** 断言错误带步骤标识、协议路径与修复提示，且不含任何凭据的值。 */
export function assertLocated(error: DspError, step: PlanStep): void {
  assert.equal(error.stepId, step.id);
  assert.equal(error.path, step.path);
  assert.ok(error.hint !== undefined && error.hint.length > 0, "错误应带修复提示");
  assertNoCredentialLeak(errorText(error));
}
