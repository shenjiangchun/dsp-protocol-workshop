/**
 * 注册表的类型：服务、版本、存储端口、各种操作的返回值。
 */
import type { DspErrorCode, Issue } from "../core/errors.ts";
import type { Caller, JsonValue, Principal } from "../core/types.ts";
import type { ScheduledJob, SchedulerPort } from "../platform/ports.ts";
import type { ExposePlan, Plan } from "../protocol/plan.ts";
import type { AuditEvent, Compiler, TestRunner } from "../runtime-contract.ts";

/** 发起操作的人。接口与 MCP 的调用者、定时触发的负责人都可以折算成它。 */
export interface Actor {
  id: string;
  isAdmin: boolean;
  roles: string[];
}

/** 把运行身份折算成操作人：定时触发没有角色，也不是管理员。 */
export function actorOf(principal: Principal): Actor {
  if (principal.kind === "caller") {
    return { id: principal.caller.id, isAdmin: principal.caller.isAdmin, roles: [...principal.caller.roles] };
  }
  return { id: principal.ownerId, isAdmin: false, roles: [] };
}

/** 调用者折算成操作人。 */
export function actorOfCaller(caller: Caller): Actor {
  return { id: caller.id, isAdmin: caller.isAdmin, roles: [...caller.roles] };
}

/**
 * 版本的状态。draft 是从未激活过的草稿，内容可以被新草稿覆盖；
 * active 是当前生效版本；retired 是激活过、后来被换下的版本。后两者内容不可变。
 */
export type VersionState = "draft" | "active" | "retired";

export interface ServiceRecord {
  id: string;
  name: string;
  /** 展示名覆盖（重命名时写入；不覆盖协议 meta.name，升级保存后保留）。 */
  displayName?: string;
  ownerId: string;
  /** 当前生效版本号；从未激活时为空。 */
  activeVersion?: number;
  /** 切换前的上一生效版本（决策 D170）：一键回退 = 撤销上次发布，默认回到它。 */
  activeBefore?: number;
  /** 禁用后对外不可调用，版本与定义都保留。 */
  enabled: boolean;
  /** 别名到版本号。stable 始终指向当前生效版本。 */
  alias: Record<string, number>;
  /** 修订号，条件写入用。每次写入加一。 */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** 第二人激活时写入的评审记录，绑定协议内容哈希。 */
export interface ReviewRecord {
  reviewerId: string;
  contentHash: string;
  at: string;
}

/** 不兼容的升级被拦下后的标记：测试与资格都已通过，等负责人显式确认。 */
export interface PendingUpgrade {
  breaking: string[];
  at: string;
  by: string;
  contentHash: string;
}

export interface VersionRecord {
  serviceId: string;
  version: number;
  xml: string;
  contentHash: string;
  state: VersionState;
  /** 零编译错误且协议事实允许激活。 */
  activatable: boolean;
  /** 编译错误，以及协议事实里“不能激活”的原因。 */
  issues: Issue[];
  createdBy: string;
  createdAt: string;
  plan?: Plan;
  review?: ReviewRecord;
  pending?: PendingUpgrade;
  /** 编译告警，不阻断。 */
  warnings?: Issue[];
}

/**
 * 注册表存储端口。
 *
 * - `putService` 是修订号条件写入：读出的记录修订号为 N，改完后以 N 为条件写回，不符返回 false；
 *   成功后修订号变为 N+1。新建时条件为 0。
 * - `putVersion` 的版本号只增：新版本号必须大于已有版本；已存在的版本里，草稿可以被覆盖，
 *   激活过的版本只允许改状态、评审与待确认标记（`state`、`review`、`pending`），内容不可变。
 *   不满足时抛 DspError（CONFLICT 或 NOT_FOUND）。
 * - `transaction` 里的写入要么全部生效，要么全部不生效。
 */
export interface RegistryStore {
  getService(id: string): Promise<ServiceRecord | undefined>;
  putService(rec: ServiceRecord, expectedRevision: number): Promise<boolean>;
  listServices(): Promise<ServiceRecord[]>;
  putVersion(rec: VersionRecord): Promise<void>;
  getVersion(serviceId: string, version: number): Promise<VersionRecord | undefined>;
  listVersions(serviceId: string): Promise<VersionRecord[]>;
  /** 删除整个服务（含全部版本）。 */
  deleteService(id: string): Promise<void>;
  /** 删除一个版本（生效版本不允许删除，由注册表把关）。 */
  deleteVersion(serviceId: string, version: number): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}

export interface SaveInput {
  xml: string;
  actor: Actor;
  /** 协议解析不出 id 时用的服务标识；与协议 id 同时给出且不一致会报错。 */
  serviceId?: string;
}

export interface SaveResult {
  serviceId: string;
  version: number;
  activatable: boolean;
  issues: Issue[];
  warnings: Issue[];
}

/** 依赖方：生效版本的计划里有 protocol 步骤调用了目标服务。 */
export interface DependentInfo {
  serviceId: string;
  name: string;
  version: number;
  enabled: boolean;
}

/** 不兼容切换之后，依赖方重跑验收用例的结果。 */
export interface RetestResult {
  serviceId: string;
  ok: boolean;
  failures: string[];
}

export type ActivateResult =
  | {
      switched: true;
      version: number;
      /** 切换前的生效版本；首次激活时为空。 */
      previousVersion?: number;
      /** 与切换前的生效版本是否兼容。 */
      compatible: boolean;
      /** 要切换的就是当前生效版本，什么都没做。 */
      alreadyActive?: boolean;
      dependents: DependentInfo[];
      /** 不兼容切换后重跑了验收用例的依赖方。 */
      retested: RetestResult[];
    }
  | {
      /** 不兼容且未显式确认：不切换，当前生效版本不动。 */
      switched: false;
      version: number;
      reason: "incompatible";
      breaking: string[];
    };

export interface DisableResult {
  service: ServiceRecord;
  dependents: DependentInfo[];
}

export interface DeleteServiceResult {
  serviceId: string;
  name: string;
}

export interface DeleteVersionResult {
  serviceId: string;
  version: number;
}

export interface RollbackResult {
  version: number;
  previousVersion: number;
  dependents: DependentInfo[];
}

/** 解析出的可调用版本。 */
export interface ResolvedVersion {
  service: ServiceRecord;
  version: VersionRecord;
  plan: Plan;
  /** 经别名解析时的别名。 */
  alias?: string;
}

/** 审计事件的接收端。写入失败必须抛出，调用方据此拒绝操作。 */
export interface AuditSink {
  audit(event: AuditEvent): void | Promise<void>;
}

export interface ActivateOptions {
  /** 显式确认接受破坏性变更。不兼容的版本只有带上它才会切换。 */
  acceptBreaking?: boolean;
  /**
   * 调用方确认过的内容哈希（页面上看过的那一版）。草稿会被重新保存：同一个版本号、内容换了。
   * 带上它，内容变了就报 CONFLICT，不会激活一份调用方没看过的协议。
   */
  expectedHash?: string;
}

export type ScheduleExpose = Extract<ExposePlan, { kind: "schedule" }>;

/** 交给装配层构造定时任务的信息。 */
export interface ScheduledJobInfo {
  serviceId: string;
  version: number;
  ownerId: string;
  plan: Plan;
  expose: ScheduleExpose;
}

export interface RegistryOptions {
  store: RegistryStore;
  compiler: Compiler;
  /** 跑验收用例（经引擎，调试模式）。缺失时激活一律因为没有用例被拒。 */
  runTests?: TestRunner;
  now?: () => Date;
  /** 审计事件的接收端。缺省记在内存里，用 Registry.auditLog() 读出。 */
  audit?: AuditSink;
  /** 脚本沙箱是否已通过隔离验证，默认 false。 */
  sandboxVerified?: boolean;
  /** 候选版本覆盖（决策 D173）：依赖候选预跑时把候选版本临时指给跟随生效版本的引用。结构化声明，实现由装配层注入。 */
  catalog?: {
    setCandidate(serviceId: string, plan: Plan, version: number): void;
    clearCandidate(serviceId: string): void;
  };
  /** 定时触发：激活与启用时登记，禁用与切换时取消。缺省不登记。 */
  schedule?: { port: SchedulerPort; buildJob: (info: ScheduledJobInfo) => ScheduledJob };
}

/** 注册表对外抛出的错误码。 */
export type RegistryErrorCode = Extract<
  DspErrorCode,
  "INPUT" | "NOT_FOUND" | "FORBIDDEN" | "CONFLICT" | "SEMANTIC" | "INTERNAL"
>;

export type { AuditEvent, JsonValue };
