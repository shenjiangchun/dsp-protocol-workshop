/**
 * 协议化数据服务运行期入口：平台把这个包接进自己的服务时只需要这里的东西。
 *
 * 分四层，按需要取用：
 *   1. 协议：loadProtocol / validateAll / compileProtocol / computeFacts，以及编译器适配 compileXml、createCompiler
 *   2. 装配：createRuntime（注册表 + 网关 + 引擎 + 监控），端口契约在 src/platform/ports.ts 里声明；
 *      实现都在 src/platform/ 这一个目录里（内网对接只改它），由 createPlatform 按环境装配
 *   3. 入口：GatewayRequest → runtime.handle；MCP 用 runtime.mcpTools；定时用 runtime.runScheduled；调试用 runtime.runDebug
 *   4. 本机演示：startDemo 起一个 127.0.0.1 上的完整演示；内存端口在 platform/local/memory-ports.ts
 *
 * 导入这个模块没有副作用：不起服务、不读环境变量。
 */

export { VERSION } from "./core/version.ts";

// ───────────── 基础类型与错误 ─────────────

export type { Caller, FileRef, JsonValue, Limits, Principal, Product, ProductType, RiskLevel, StepMeta, Trigger } from "./core/types.ts";
export { DEFAULT_LIMITS, maxRisk } from "./core/types.ts";
export type { Column, ColumnType, Row, Table } from "./core/table.ts";
export { tableFromRows } from "./core/table.ts";
export { DspError, detailOf } from "./core/errors.ts";
export type { DspErrorCode, Issue } from "./core/errors.ts";

// ───────────── 协议：模型、加载、校验、编译、协议事实 ─────────────

export type {
  AggregateFunc, ApiDecl, BindingKind, BuiltinTool, ChooseBranch, ChooseNode, DeliverDecl, Effect, ErrorPolicy, ExecMode,
  ExposeDecl, FlowNode, FormulaOpDecl, HttpAuthDecl, HttpBodyDecl, HttpMethod, HttpRequestDecl, InputParam, IntentDecl, JoinKind, Masking,
  McpDecl, MetaDecl, NamedText, OnSemanticChange, OutputDecl, ParallelBranch, ParallelNode, ParamType, Policies, ProductDecl, Provenance,
  ProtocolCallDecl, ProtocolDoc, Rate, RepeatNode, ScheduleDecl, SemanticBinding, SheetDecl, SortKey, StepBody, StepInput, StepNode,
  TestExpect, TestCase, TruncatePolicy, WindowFunc,
} from "./protocol/model.ts";
export { BUILTIN_TOOLS, DSP_NAMESPACE, SCHEMA_VERSION, isBuiltinTool, parseDuration, parseRate } from "./protocol/model.ts";
export type { LoadResult } from "./protocol/load.ts";
export type { CheckEnv } from "./protocol/rules.ts";
export { loadProtocol } from "./protocol/load.ts";
export type { SqlRefs } from "./protocol/sqlrefs.ts";
export { extractSqlRefs } from "./protocol/sqlrefs.ts";
export type { SqlCompileOptions, SqlTemplateCheckOptions } from "./protocol/sql.ts";
export { checkSqlTemplate, compileSql } from "./protocol/sql.ts";
export type { ScopeNames } from "./protocol/exprcheck.ts";
export { compileExpression, compileTextTemplate, inputRefIssues } from "./protocol/exprcheck.ts";
export { validateAll } from "./protocol/validate.ts";
export { computeFacts, credentialRefs, expressionSources, resolvePolicies } from "./protocol/facts.ts";
export { compileProtocol, indexSteps, protocolErrors } from "./protocol/compile.ts";
export type {
  BodyPlan, ChoosePlan, ExposePlan, ForEachPlan, FormulaOpPlan, HttpRendered, InputParamPlan, InputType, OutputPlan, ParallelPlan, Plan,
  PlanNode, PlanStep, ProductPlan, ProtocolFacts, RepeatPlan, ResolvedPolicies, Scope, SortKeyPlan, TestCasePlan,
} from "./protocol/plan.ts";
export { planSteps } from "./protocol/plan.ts";

// ───────────── 端口契约：对接层与协议平台之间的接缝 ─────────────

export type {
  ArtifactStore, Authenticator, CachePort, ChatMessage, CompleteRequest, CompleteResult, CredentialPort, DataPermissionPort, DatasourceInfo,
  DatasourcePort, DownloadLink, DownloadLinks, Effect as PortEffect, FallbackInfo, HttpMethod as PortHttpMethod, HttpPort, LlmPort, LlmRequest, LlmResult, MessagesClient,
  ModelErrorKind, ModelGatewayFailure, OutboundPolicy, PermissionDecision, PermissionRequest, PortContext, PutArtifact, QueryPort, QueryRequest,
  QueryResult, RateDecision, RateLimiter, RenderPort, RenderRequest, RenderOutput, ResolvedCredential, SandboxPort, ScheduleLease, ScheduledJob,
  SchedulerPort, SemanticsPort, SheetSpec, TableMeta, ToolPorts,
} from "./platform/ports.ts";
export { presentedToken, SESSION_COOKIE } from "./platform/ports.ts";

// ───────────── 对接层：装配入口与全部实现 ─────────────
// 内网对接时只改 src/platform/ 这一个目录；协议平台的实现只引用上面的端口契约与这里的装配入口。

export {
  createAuthenticator,
  createFakeRuntimePorts,
  createFileArtifactStore,
  createGatewayLlmPort,
  createLocalFileParser,
  createMemoryArtifactStore,
  createMemoryCache,
  createMemoryScheduleLease,
  createMySqlScheduleLease,
  createMySqlStores,
  createNodeHttpPort,
  createNullScheduler,
  createOutboundAllowlist,
  createStaticAuthenticator,
  createTokenBucketRateLimiter,
  createMessagesClient,
  createPlatform,
  dspDdl,
  dspTableNames,
  gatewayEndpoint,
  isDate,
  MODEL_PROTOCOLS,
  ModelConfigError,
  ModelGatewayError,
  parseDelimited,
  parseFile,
  PLATFORM_ENV,
  platformOptionsFromEnv,
  resolveModelConfig,
  supportsFractionalSeconds,
  tableSuffix,
} from "./platform/index.ts";
export type {
  AgentCatalog, DialogueMode, DspTables, FakeRuntimePorts, FakeRuntimePortsOptions, FakeUser, FakeUsers, FileArtifactStore, FileArtifactStoreOptions,
  GatewayLlmPortOptions, LlmRoute, LlmStyle, MessagesClientOptions, ModelConfig, ModelConfigInput, ModelProtocol, MySqlStores, MySqlStoresOptions,
  NodeHttpPort, NodeHttpPortOptions, OutboundAllowlist, PlanCompiler, Platform, PlatformCli, PlatformMode, PlatformModel, PlatformOptions,
  PlatformPorts, StorageInfo,
} from "./platform/index.ts";

// ───────────── 运行期契约 ─────────────

export type {
  AuditEvent, CallRecord, CallStatus, CompileResult, Compiler, ExecutionRequest, ExecutionResult, ExecutionTrace, Executor, TestCaseResult,
  TestContext, TestReport, TestRunner,
} from "./runtime-contract.ts";
export { hashText } from "./runtime-contract.ts";

// ───────────── 工具与监控 ─────────────

export type { ToolsOptions } from "./tools/registry.ts";
export { createTools, TOOL_NAMES } from "./tools/registry.ts";
export type { CallQuery } from "./monitor/types.ts";
export type { BucketSize, StatsQuery, StatsResult } from "./monitor/stats.ts";
export { computeStats } from "./monitor/stats.ts";

// ───────────── 注册表与网关的类型 ─────────────

export type { Actor, ActivateOptions, ActivateResult, DisableResult, RollbackResult, SaveInput, SaveResult, ServiceRecord, VersionRecord } from "./registry/types.ts";
export type { GatewayErrorBody, GatewayRequest, GatewayResponse } from "./gateway/types.ts";
export { ERROR_STATUS } from "./gateway/types.ts";
export type { McpInvokeResult, McpToolDescriptor } from "./gateway/mcp.ts";

// ───────────── 装配 ─────────────

export type { CheckEnvSource } from "./adapters/compiler.ts";
export { compileXml, createCompiler } from "./adapters/compiler.ts";
export type { DebugInput, DebugResult, Runtime, RuntimeOptions, RuntimePorts, RuntimePolicy } from "./adapters/runtime.ts";
export { createRuntime } from "./adapters/runtime.ts";
export type { ScheduledRun } from "./adapters/schedule.ts";
export { DEMO_HOST } from "./adapters/http-server.ts";
export type { DemoServer } from "./adapters/http-server.ts";
export { closeServer, createHttpServer, startDemoServer } from "./adapters/http-server.ts";

// ───────────── cron：定时表达式的解析与下一次触发 ─────────────

export { CronError, isTimeZone, nextFire, parseCron } from "./protocol/cron.ts";
export type { CronSpec } from "./protocol/cron.ts";

// ───────────── 真调度器 ─────────────

export type { CronScheduler, CronSchedulerOptions, FireResult, SchedulerTimers } from "./adapters/cron-scheduler.ts";
export { createCronScheduler, nodeTimers } from "./adapters/cron-scheduler.ts";

// ───────────── 本机演示 ─────────────

export type { DemoHandle, DemoRuntimeOptions } from "./adapters/demo.ts";
export {
  createDemoRuntime,
  createDemoToolPorts,
  DEMO_ACCOUNTS,
  DEMO_ENV,
  DEMO_OWNER,
  DEMO_PORT,
  DEMO_TABLES,
  DEMO_XML,
  deployDemos,
  startDemo,
} from "./adapters/demo.ts";

// ───────────── 本机控制台（页面 + 页面接口 + MCP 的 HTTP 入口） ─────────────

export type { ConsoleHandle, ConsoleOptions } from "./adapters/console/index.ts";
export { createConsoleState, startConsole } from "./adapters/console/index.ts";
export { createConsoleGateway } from "./adapters/console/router.ts";
export type { ConsoleState } from "./adapters/console/state.ts";
export type { ConverseView, Draft, FinishView, Mods, ServiceDetail } from "./adapters/console/types.ts";
export { converse, fixTestCase, finish } from "./adapters/console/agent/index.ts";
export type { FixedCase } from "./adapters/console/agent/index.ts";
export { TEMPLATES } from "./adapters/console/agent/templates.ts";
export { handleMcp, PROTOCOL_VERSION } from "./adapters/console/mcp-http.ts";
