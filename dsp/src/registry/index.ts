/**
 * 注册表：服务与版本、激活资格、兼容性比较、保存与激活等操作。
 * 依赖方向：core、ports、protocol ← registry。不依赖 gateway、monitor、engine。
 */
export { actorOf, actorOfCaller } from "./types.ts";
export type {
  ActivateOptions,
  ActivateResult,
  Actor,
  AuditSink,
  DependentInfo,
  DisableResult,
  PendingUpgrade,
  RegistryOptions,
  RegistryStore,
  ResolvedVersion,
  RetestResult,
  ReviewRecord,
  RollbackResult,
  SaveInput,
  SaveResult,
  ScheduleExpose,
  ScheduledJobInfo,
  ServiceRecord,
  VersionRecord,
  VersionState,
} from "./types.ts";
export type { AuditEvent } from "../runtime-contract.ts";
export { createMemoryRegistryStore } from "./store.ts";
export { REVIEWER_ROLE, decide, secondPersonReasons } from "./gate.ts";
export type { GateDecision, GateEnv } from "./gate.ts";
export { compare, isRequired } from "./compat.ts";
export type { CompareResult } from "./compat.ts";
export { Registry } from "./registry.ts";
