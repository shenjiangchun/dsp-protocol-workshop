// keel 内核的公开入口。接入方只需要这一个文件：路由、存储接口、会话接口与运行作用域。
export { ALLOWED_TRANSITIONS, CommandError, STATUS_EVENT, TERMINAL_STATUSES, canTransition, isCommandError } from "./command/types.ts";
export type {
  CancelReceipt,
  CommandErrorCode,
  CommandEvent,
  CommandEventType,
  CommandInput,
  CommandRecord,
  CommandSource,
  CommandStatus,
  DeliveryMode,
  DispatchReceipt,
  SessionControlState,
  Subject,
} from "./command/types.ts";
export { MemoryCommandStore } from "./command/memory-store.ts";
export type { CommandStore, StatusChange, StatusCommit, StatusEventInput } from "./command/store.ts";
export { EventHub } from "./events/hub.ts";
export type { EventHubOptions, EventListener } from "./events/hub.ts";
export { RunRegistry } from "./run/registry.ts";
export type { RunHandle } from "./run/registry.ts";
export { currentRunScope, requireRunScope, runWithScope } from "./run/scope.ts";
export type { RunMode, RunScope } from "./run/scope.ts";
export { SessionInboxRegistry } from "./session/inbox.ts";
export type { InboxLimits } from "./session/inbox.ts";
export type { AgentSessionLike, RunOutcome, RunOutcomeKind, SessionQueueInput, SessionRunInput, SteerDisposition } from "./session/session-like.ts";
export { CommandRouter } from "./router.ts";
export type { TransitionNote } from "./router.ts";
export type { RouterDependencies } from "./router/context.ts";

// 三级恢复链
export { classifyFailure, createFailureClassifier, errorMessage, failureText, shouldFallback } from "./recovery/classify.ts";
export type { FailureClass, FailureClassifier, FailureKind, FailureRule } from "./recovery/classify.ts";
export { DEFAULT_STALL_CONFIG, guardAssistantStream, installStallGuard, streamInterruptedMessage, stallTimeoutMessage } from "./recovery/stall-guard.ts";
export type { ModelRuntimeLike, StallConfig, StallGuardOptions, StallNote, StallNoteKind } from "./recovery/stall-guard.ts";
export {
  CONTEXT_MARGIN_TOKENS,
  MAX_MODEL_FALLBACKS,
  modelKey,
  rankCandidates,
  runWithModelFallback,
  switchNotice,
} from "./recovery/fallback.ts";
export type { FallbackHost, FallbackModel, FallbackNotice, FallbackOptions } from "./recovery/fallback.ts";
export { FAILURE_ERROR_CODES, classifyRunOutcome } from "./recovery/outcome.ts";
export type { AbortReason, OutcomeInput } from "./recovery/outcome.ts";

// 工具门禁
export { isPermissionMode, needsApproval } from "./gate/policy.ts";
export type { PermissionMode, ToolDescriptor, ToolEffect, ToolPermissionState } from "./gate/policy.ts";
export {
  MAX_INVALIDATION_RETRIES,
  REVIEW_LIMITS,
  ReviewController,
  TOOL_REVIEW_POLICY_VERSION,
  canonicalJson,
  hashOf,
} from "./gate/review.ts";
export type {
  Authorization,
  AuthorizeInput,
  ReviewDecision,
  ReviewDependencies,
  ReviewEvidence,
  ReviewRecord,
  ReviewStatus,
} from "./gate/review.ts";
export { activeToolNames } from "./gate/capabilities.ts";
export type { CapabilityOptions } from "./gate/capabilities.ts";
export { FAILURE_KINDS } from "./recovery/classify.ts";
export { DECLINED_REASON, createToolCallGuard } from "./gate/bridge.ts";
export type { ToolCallDecision, ToolCallEvent, ToolCallGuardDependencies, ToolCallHandler, ValidationResult } from "./gate/bridge.ts";

// 显式加载计划
export { DEFAULT_SKILL_BUDGET, budgetSkills, resolvePlan, skillsSection } from "./load/plan.ts";
export type { BudgetedSkills, Planned, ResolvedPlan, SkillBudget, SkillSummary } from "./load/plan.ts";

// 扩展宿主：契约、签名、登记表、按加载计划发现
export { ExtensionRegistry, assertNoToolClash, extensionSignature, loadExtensions, verifyExtension } from "./load/extensions.ts";
export type { Extension, ExtensionCheck, ExtensionTool, PlannedExtension, VerifiedExtension } from "./load/extensions.ts";

// 接 pi-coding-agent
export { createKernelServices, openSession } from "./pi/bootstrap.ts";
export type { KernelServices, KernelServicesOptions, OpenSessionOptions } from "./pi/bootstrap.ts";
export { SessionWrapper } from "./pi/wrapper.ts";
export type { SessionFallbackOptions, WrapperOptions } from "./pi/wrapper.ts";
export { TOOL_GATE_EXTENSION_ID, toolGateExtension } from "./pi/gate-extension.ts";
export { toToolDefinitions, validateToolInput } from "./pi/tools.ts";
export type { PlatformTool } from "./pi/tools.ts";

// 自动化入口与只读路径
export { automationCommand, automationKey } from "./automation.ts";
export type { AutomationTrigger } from "./automation.ts";
export { projectSession } from "./read/snapshot.ts";
export type { CommandView, SessionProjection } from "./read/snapshot.ts";

// 接平台：按远端资料 A–J 写的适配器
export {
  API_BY_PROTOCOL,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MODELS,
  GATEWAY_PROVIDER_ID,
  MODEL_ALIASES,
  gatewayFallbackCandidates,
  pickProtocolBaseUrl,
  readGatewayEnv,
  registerGateway,
  resolveModelAlias,
  toProviderConfig,
} from "./platform/gateway.ts";
export type { GatewayModelSpec, GatewayProtocol, GatewaySettings, GatewayOverrides } from "./platform/gateway.ts";
export { PLATFORM_FAILURE_RULES } from "./platform/failures.ts";
export { McpBridge, READONLY_MCP_TOOLS, SEMANTIC_TOOL_SOURCES, delegationHeaders } from "./platform/mcp-tools.ts";
export type { McpBridgeOptions, McpServerSpec } from "./platform/mcp-tools.ts";
export { REVIEW_RESOURCE_TYPE, reviewAuditor } from "./platform/audit.ts";
export type { AuditLogAppender, AuditLogInput } from "./platform/audit.ts";
export { keelTables, MySqlCommandStore } from "./platform/mysql-command-store.ts";
export type { KeelTables } from "./platform/mysql-command-store.ts";
export { ensureKeelTables, keelDdl, needsLegacyDdl } from "./platform/ddl.ts";
export type { DdlExecutor, KeelDdlOptions } from "./platform/ddl.ts";
export { scopeSubject } from "./gate/review.ts";
export type { RunDelegation } from "./run/scope.ts";
