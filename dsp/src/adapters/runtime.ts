/**
 * 装配：把注册表、网关、监控与引擎接成一个可用的运行期。这里只做接线。
 *
 * - 执行器：把网关与注册表的执行请求翻成引擎的运行选项（工具登记表、表达式编译器、端口、协议嵌套调用的计划快照），
 *   产物按 outputs 的 from 重新索引，嵌在产物里的文件登记给本次的调用者。
 * - 验收用例与定时触发交给注册表；调试运行不经注册表，编译后直接跑一遍。
 * 平台的存储、鉴权、产物库由调用方经端口注入；本机演示用 memory-ports 里的假实现（见 demo.ts）。
 */
import type { Issue } from "../core/errors.ts";
import type { Caller, FileRef, Limits, Principal, Product, StepMeta } from "../core/types.ts";
import { execute } from "../engine/executor.ts";
import type { RunEvent, ToolLookup } from "../engine/types.ts";
import { compileExpr } from "../expr/compile.ts";
import { Gateway } from "../gateway/handler.ts";
import { isFileRef } from "../gateway/deliver.ts";
import { validateInputs } from "../gateway/inputs.ts";
import type { FileUpload, ValidateOptions } from "../gateway/inputs.ts";
import type { FileRegistry } from "../gateway/deliver.ts";
import { DEFAULT_UPLOAD_MAX_BYTES } from "../gateway/upload.ts";
import { McpTools } from "../gateway/mcp.ts";
import type { EnumValuesProvider, GatewayOutput, GatewayRequest, GatewayResponse, PlatformPolicy } from "../gateway/types.ts";
import { DEFAULT_DOWNLOAD_TTL_MS, isErrorCode } from "../gateway/types.ts";
import type { AuditQuery } from "../monitor/types.ts";
import type { CallQuery, MonitorStore, Recorder } from "../monitor/types.ts";
import { collectStats } from "../monitor/collect.ts";
import type { StatsQuery, StatsResult } from "../monitor/stats.ts";
import type { ArtifactStore, Authenticator, CachePort, JobStore, RateLimiter, SchedulerPort, ToolPorts } from "../platform/ports.ts";
import type { OutboundRequest, OutboundResponse } from "../platform/ports.ts";
import type { ProtocolRunInfo } from "../engine/call.ts";
import type { Plan } from "../protocol/plan.ts";
import { Registry } from "../registry/registry.ts";
import type { ActivateOptions, ActivateResult, Actor, DisableResult, RegistryStore, RollbackResult, SaveInput, SaveResult, ServiceRecord } from "../registry/types.ts";
import { createTools } from "../tools/registry.ts";
import type { ToolsOptions } from "../tools/registry.ts";
import type { AuditEvent, CallRecord, CallStatus, Compiler, ExecutionRequest, ExecutionResult, ExecutionTrace, Executor } from "../runtime-contract.ts";
import { createPlanCatalog } from "./plan-catalog.ts";
import type { PlanCatalog } from "./plan-catalog.ts";
import { createTestRunner } from "./acceptance.ts";
import { createScheduler } from "./schedule.ts";
import type { ScheduledRun } from "./schedule.ts";

/** 运行期要接的平台端口。 */
export interface RuntimePorts {
  registryStore: RegistryStore;
  monitorStore: MonitorStore;
  cache: CachePort;
  rateLimiter: RateLimiter;
  auth: Authenticator;
  artifacts: ArtifactStore;
  /** 异步任务（Prefer: respond-async）的保管处：内存或 MySQL。 */
  jobStore: JobStore;
  scheduler: SchedulerPort;
  /** 调用记录与审计事件的记录器：给网关记调用，给注册表写审计。 */
  recorder: Recorder;
  /** 工具运行时的端口：数据源查询、数据权限、沙箱、出站、凭据、渲染、大模型、语义层。 */
  tools?: ToolPorts;
}

/** 平台策略：入站访问的开关，加上上限、沙箱、下载有效期这些装配层的选项。 */
export interface RuntimePolicy extends PlatformPolicy {
  /** 脚本沙箱是否已通过隔离验证；默认否，含脚本的协议不能激活。 */
  sandboxVerified?: boolean;
  /** 平台上限；协议声明只能更严。 */
  platformLimits?: Partial<Limits>;
  /** 仅测试环境：跳过数据权限校验。 */
  devNoPermissionCheck?: boolean;
  /** 下载链接的默认有效期，默认 24 小时。 */
  downloadTtlMs?: number;
  /** 定时触发前校验负责人是否仍然有效；不给就一律有效。 */
  isOwnerValid?: (ownerId: string) => Promise<boolean>;
}

export interface RuntimeOptions {
  ports: RuntimePorts;
  /** 协议编译器。 */
  compiler: Compiler;
  policy: RuntimePolicy;
  /** 工具登记表。给出 toolsOptions 时按它用 createTools 现装；都不给用默认登记表。 */
  tools?: ToolLookup;
  toolsOptions?: ToolsOptions;
  /** 枚举候选值的提供者：问语义层。 */
  enumValues?: EnumValuesProvider;
  now?: () => Date;
  runId?: () => string;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；下载与交付地址带上它。 */
  basePath?: string;
}

export interface DebugInput {
  xml: string;
  /** 调用方给的原始入参，尚未校验。 */
  inputs?: Record<string, unknown>;
  /** 以谁的身份运行；默认是负责人 debug。 */
  principal?: Principal;
  signal?: AbortSignal;
  /** 运行事件，按发生顺序回调，供调试界面实时显示。 */
  onEvent?: (event: RunEvent) => void;
  /** 调试时放行 effect="write" 的请求；默认不放行（调试跑的是真请求，写操作要显式开）。 */
  allowWrites?: boolean;
}

export interface DebugResult {
  protocolId?: string;
  /** 编译错误或入参校验的问题；status 不是 invalid 时为空数组。 */
  issues: Issue[];
  warnings: Issue[];
  /** invalid：编译或入参校验没过，没有运行。其余来自轨迹。 */
  status: "invalid" | "ok" | "error" | "cancelled";
  /** 校验后的入参。 */
  inputs: Record<string, unknown>;
  outputs: Record<string, Product>;
  stepMeta: Record<string, StepMeta>;
  trace?: ExecutionTrace;
}

export interface Runtime {
  readonly ports: RuntimePorts;
  readonly registry: Registry;
  readonly gateway: Gateway;
  readonly executor: Executor;
  readonly recorder: Recorder;
  /** MCP 工具的描述与调用。 */
  readonly mcpTools: McpTools;
  save(input: SaveInput): Promise<SaveResult>;
  activate(serviceId: string, version: number, actor: Actor, options?: ActivateOptions): Promise<ActivateResult>;
  disable(serviceId: string, actor: Actor): Promise<DisableResult>;
  enable(serviceId: string, actor: Actor): Promise<ServiceRecord>;
  rollback(serviceId: string, actor: Actor): Promise<RollbackResult>;
  /** 网关：处理一次接口请求。 */
  handle(req: GatewayRequest): Promise<GatewayOutput>;
  /** 调试运行：一段协议 XML 加入参，不经注册表、不写调用记录。被调的协议取注册表里已激活的版本。 */
  runDebug(input: DebugInput): Promise<DebugResult>;
  /** 立刻触发一个服务当前生效版本的某个 schedule 暴露，用来验证配置；平时由调度器触发。 */
  runScheduled(serviceId: string, index?: number): Promise<ScheduledRun>;
  /** 定时任务对账：按注册表里现在的状态登记或取消任务。多节点时每个节点启动时与周期性地调用。 */
  syncSchedule(): Promise<{ registered: string[]; cancelled: string[] }>;
  /** 取调用记录（先等记录器把队列写完）。 */
  calls(query?: CallQuery): Promise<CallRecord[]>;
  stats(query: StatsQuery): Promise<StatsResult>;
  audit(query?: AuditQuery): Promise<AuditEvent[]>;
}

/** 统计时最多读多少条记录。 */
export const STATS_QUERY_LIMIT = 100_000;

const EXPRESSION = { compile: compileExpr };
const NO_STEPS: Record<string, StepMeta> = {};

/** 运行身份折算成产物拥有者：接口与 MCP 是调用者，定时与调试是负责人。 */
export function ownerIdOf(principal: Principal): string {
  return principal.kind === "caller" ? principal.caller.id : principal.ownerId;
}

/**
 * 引擎的产物按输出名索引，网关按 outputs 的 from 取。先按 from 索引，from 没占用的输出名也留一份，
 * 这样输出名与别的输出的 from 撞名时也各取各的。
 */
export function indexByReference(outputs: Record<string, Product>, plan: Plan): Record<string, Product> {
  const out: Record<string, Product> = {};
  for (const output of plan.outputs) {
    const product = outputs[output.name];
    if (product !== undefined) out[output.from] = product;
  }
  for (const output of plan.outputs) {
    const product = outputs[output.name];
    if (product !== undefined && out[output.name] === undefined) out[output.name] = product;
  }
  return out;
}

/** 找出产物值里全部的文件引用：顶层、表格的行、嵌套的对象与数组。 */
export function collectFileRefs(value: unknown, found: FileRef[], depth = 0): void {
  if (depth > 6 || typeof value !== "object" || value === null) return;
  if (isFileRef(value)) {
    found.push(value);
    return;
  }
  for (const item of Array.isArray(value) ? value : Object.values(value)) collectFileRefs(item, found, depth + 1);
}

/** 执行器要用的东西。files 把文件登记给某个拥有者（网关的产物拥有者登记）。 */
export interface ExecutorParts {
  tools: ToolLookup;
  ports: ToolPorts;
  policy: RuntimePolicy;
  catalog: PlanCatalog;
  now: () => Date;
  registerFile(ref: FileRef, ownerId: string, ttlMs: number, now: Date): void;
  downloadTtlMs: number;
  /** 向监控追加一条调用记录；给了才给被嵌套调用的服务记调用。 */
  note?: (record: CallRecord) => void;
}

/** 被嵌套调用的服务的一次运行，折算成调用记录：触发方式与调用者沿用调用方的，并标明调用方服务。 */
function nestedRecord(req: ExecutionRequest, info: ProtocolRunInfo): CallRecord {
  const { trace } = info.result;
  const status: CallStatus = trace.status === "ok" ? "ok" : trace.status === "cancelled" ? "cancelled" : "error";
  const record: CallRecord = {
    runId: info.runId,
    serviceId: info.plan.protocolId,
    version: info.plan.version ?? 0,
    trigger: req.trigger,
    callerId: ownerIdOf(req.principal),
    status,
    startedAt: trace.startedAt,
    endedAt: trace.endedAt,
    elapsedMs: trace.elapsedMs,
    steps: status === "ok" ? info.result.stepMeta : {},
    dbCalls: trace.dbCalls,
    httpCalls: trace.httpCalls,
    callerServiceId: req.plan.protocolId,
  };
  if (trace.error !== undefined && isErrorCode(trace.error.code)) record.errorCode = trace.error.code;
  return record;
}

/**
 * 写替身（决策 D168）：stubWrites 打开时，effect 为 write 的出站请求记下而不外发，返回一个成功响应。
 * 读请求原样走真实端口。保证验收、回退验证等流程的真实提交恒为 0。
 */
function withWriteStub(ports: ToolPorts, records: Array<{ method: string; url: string; body?: string }>): ToolPorts {
  const http = ports.http;
  if (http === undefined) return ports;
  return {
    ...ports,
    http: {
      send: async (req: OutboundRequest): Promise<OutboundResponse> => {
        if (req.effect === "write") {
          records.push({ method: req.method, url: req.url, ...(req.body === undefined ? {} : { body: req.body.text }) });
          return { status: 200, headers: { "content-type": "application/json" }, body: "{}" };
        }
        return await http.send(req);
      },
    },
  };
}

/** 执行器：刷新计划快照 → 引擎运行 → 产物按引用名重新索引 → 嵌在产物里的文件登记给本次的调用者。 */
export function createExecutor(parts: ExecutorParts): Executor {
  return async (req: ExecutionRequest): Promise<ExecutionResult> => {
    await parts.catalog.refresh();
    const stubbed: Array<{ method: string; url: string; body?: string }> = [];
    const runPorts = req.stubWrites === true ? withWriteStub(parts.ports, stubbed) : parts.ports;
    const result = await execute({
      plan: req.plan,
      tools: parts.tools,
      expression: EXPRESSION,
      ports: runPorts,
      inputs: req.inputs,
      principal: req.principal,
      trigger: req.trigger,
      runId: req.runId,
      requestId: req.requestId,
      now: parts.now,
      signal: req.signal,
      debug: req.debug,
      allowWrites: req.allowWrites,
      platformLimits: parts.policy.platformLimits,
      devNoPermissionCheck: parts.policy.devNoPermissionCheck,
      lookupProtocol: parts.catalog.lookup,
      onProtocolRun: parts.note === undefined ? undefined : (info) => parts.note?.(nestedRecord(req, info)),
      onEvent: req.onEvent,
    });
    const outputs = indexByReference(result.outputs, req.plan);
    // 接了产物库才可能有文件。顶层的文件输出网关交付时会再登记一次，带上它自己的有效期。
    if (parts.ports.artifacts !== undefined) {
      const found: FileRef[] = [];
      for (const product of Object.values(outputs)) collectFileRefs(product.value, found);
      const ownerId = ownerIdOf(req.principal);
      for (const ref of found) parts.registerFile(ref, ownerId, parts.downloadTtlMs, parts.now());
    }
    const trace = stubbed.length === 0 ? result.trace : { ...result.trace, stubbedWrites: stubbed };
    return { outputs, stepMeta: result.stepMeta, trace };
  };
}

/** 按句柄取上传的文件；给了调用方时只有上传者与管理员取得到。 */
async function loadUploadIn(store: ArtifactStore, files: Pick<FileRegistry, "lookup">, handle: string, now: Date, caller?: Caller): Promise<FileUpload | undefined> {
  const owned = files.lookup(handle, now);
  if (owned === undefined || (caller !== undefined && !caller.isAdmin && caller.id !== owned.ownerId)) return undefined;
  const content = await store.get({ handle: owned.handle, name: owned.name, media: owned.media, size: owned.size });
  return { name: owned.name, media: owned.media, content: typeof content === "string" ? new TextEncoder().encode(content) : content };
}

/** 装配一个运行期。 */
export function createRuntime(options: RuntimeOptions): Runtime {
  const { ports, policy } = options;
  const now = options.now ?? ((): Date => new Date());
  const tools = options.tools ?? createTools(options.toolsOptions);
  const downloadTtlMs = policy.downloadTtlMs ?? DEFAULT_DOWNLOAD_TTL_MS;
  // 工具运行时的端口：调用方给的工具端口，加上产物库——渲染出文件、把响应体存成文件都要往里放
  const given: ToolPorts = ports.tools ?? {};
  const toolPorts: ToolPorts = { artifacts: given.artifacts ?? ports.artifacts, ...given };
  // 验收用例也要能校验文件入参（用例里用 data URL 或 base64 给文件）：与网关共用同一个解析器
  const validate: Omit<ValidateOptions, "timeZone"> = {
    enumValues: options.enumValues,
    now,
    files: toolPorts.files === undefined ? undefined : { parser: toolPorts.files, maxBytes: DEFAULT_UPLOAD_MAX_BYTES, load: (handle) => loadUploadIn(ports.artifacts, gateway.files, handle, now()) },
  };

  // 下面几件东西互相引用（注册表的验收用例要执行器，执行器登记文件要网关，定时触发要注册表），
  // 所以都用闭包接线，等全部建好之后再对外使用。
  let registry: Registry;
  let gateway: Gateway;
  // 候选覆盖（决策 D173）要同时交给执行器与注册表，先建好再分别接线。
  const catalog = createPlanCatalog({
    listServices: () => registry.listServices(),
    listVersions: (serviceId) => registry.listVersions(serviceId),
  });
  const executor = createExecutor({
    tools,
    ports: toolPorts,
    policy,
    now,
    downloadTtlMs,
    catalog,
    registerFile: (ref, ownerId, ttlMs, at) => {
      gateway.files.register(ref, ownerId, ttlMs, at);
    },
    note: (record) => gateway.note(record),
  });
  const scheduler = createScheduler({
    resolveActive: (serviceId) => registry.resolveActive(serviceId),
    newRunId: () => gateway.newRunId(),
    note: (record) => gateway.note(record),
    executor,
    isOwnerValid: policy.isOwnerValid,
    inputs: validate,
    now,
  });
  registry = new Registry({
    store: ports.registryStore,
    compiler: options.compiler,
    runTests: createTestRunner({ executor, inputs: validate }),
    now,
    audit: ports.recorder,
    sandboxVerified: policy.sandboxVerified,
    schedule: { port: ports.scheduler, buildJob: scheduler.buildJob },
    // 依赖候选预跑（决策 D173）：注册表把候选版本临时指给跟随生效版本的引用。
    catalog,
  });
  gateway = new Gateway({
    registry,
    executor,
    auth: ports.auth,
    rateLimiter: ports.rateLimiter,
    cache: ports.cache,
    artifacts: ports.artifacts,
    jobStore: ports.jobStore,
    enumValues: options.enumValues,
    now,
    runId: options.runId,
    policy: { anonymousAllowed: policy.anonymousAllowed, anonymousRate: policy.anonymousRate },
    recorder: ports.recorder,
    downloadTtlMs,
    basePath: options.basePath ?? "",
    // 文件入参：工具端口里给了文件解析器才启用
    files: toolPorts.files === undefined ? undefined : { parser: toolPorts.files },
  });

  async function runDebug(input: DebugInput): Promise<DebugResult> {
    const compiled = await options.compiler.compile(input.xml);
    const result: DebugResult = { protocolId: compiled.protocolId, issues: compiled.errors, warnings: compiled.warnings, status: "invalid", inputs: {}, outputs: {}, stepMeta: {} };
    if (compiled.errors.length > 0 || compiled.plan === undefined) return result;
    const plan = compiled.plan;
    const validation = await validateInputs(plan.inputs, input.inputs ?? {}, { ...validate, timeZone: plan.policies.tz });
    if (!validation.ok) {
      result.issues = validation.issues;
      return result;
    }
    result.inputs = validation.values;
    let run: ExecutionResult;
    try {
      run = await executor({
        plan,
        inputs: validation.values,
        principal: input.principal ?? { kind: "owner", ownerId: "debug" },
        trigger: "debug",
        runId: gateway.newRunId(),
        signal: input.signal,
        debug: true,
        allowWrites: input.allowWrites,
        onEvent: input.onEvent,
      });
    } catch (err) {
      result.status = "error";
      result.issues = [{ code: "INTERNAL", message: `调试运行抛出了错误：${err instanceof Error ? err.message : String(err)}` }];
      return result;
    }
    const { status, error } = run.trace;
    result.outputs = status === "ok" ? run.outputs : {};
    result.stepMeta = status === "ok" ? run.stepMeta : NO_STEPS;
    result.trace = run.trace;
    result.status = status === "ok" || status === "cancelled" ? status : "error";
    if (error !== undefined) {
      result.issues = [{ code: isErrorCode(error.code) ? error.code : "INTERNAL", message: error.message, hint: error.hint, path: error.path, stepId: error.stepId }];
    }
    return result;
  }

  return {
    ports,
    registry,
    gateway,
    executor,
    recorder: ports.recorder,
    mcpTools: new McpTools(gateway),
    save: (input) => registry.save(input),
    activate: (serviceId, version, actor, actOptions) => registry.activate(serviceId, version, actor, actOptions),
    disable: (serviceId, actor) => registry.disable(serviceId, actor),
    enable: (serviceId, actor) => registry.enable(serviceId, actor),
    rollback: (serviceId, actor) => registry.rollback(serviceId, actor),
    handle: (req) => gateway.handle(req),
    runDebug,
    runScheduled: (serviceId, index) => scheduler.run(serviceId, index),
    syncSchedule: () => registry.syncSchedule(),
    async calls(query: CallQuery = {}) {
      await ports.recorder.flush();
      return ports.monitorStore.query(query);
    },
    async stats(query: StatsQuery) {
      await ports.recorder.flush();
      // 记录可能比一次读取的上限多（30 天、90 天这种大范围）：按时间窗分段读，不截断
      return collectStats(ports.monitorStore, query, { limit: STATS_QUERY_LIMIT });
    },
    audit: (query) => ports.monitorStore.listAudit(query),
  };
}
