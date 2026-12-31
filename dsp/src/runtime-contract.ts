/**
 * 运行期的注入契约。
 *
 * 协议的编译与执行由 src/protocol 与 src/engine 实现；注册表、网关、监控只认这里声明的类型，
 * 在装配（createRuntime）时把具体实现注入进来。跨模块共用的两类事实（调用记录、审计事件）
 * 与几个纯函数也放在这里，registry、gateway、monitor 因此不必互相引用。
 */
import { createHash } from "node:crypto";
import type { DspErrorCode, Issue } from "./core/errors.ts";
import type { JsonValue, Principal, Product, ProductType, StepMeta, Trigger } from "./core/types.ts";
import type { ErrorShape, RunEvent } from "./engine/types.ts";
import type { Plan, PlanStep } from "./protocol/plan.ts";

export type { Principal, Product, StepMeta, Trigger };

// ───────────── 协议编译器 ─────────────

export interface CompileResult {
  /** 协议根元素的 id，也就是服务的标识。连根元素都没解析出来时为空。 */
  protocolId?: string;
  /** meta 里的名称。 */
  name?: string;
  /** 零错误时的编译计划；有错误时可以没有。 */
  plan?: Plan;
  errors: Issue[];
  warnings: Issue[];
}

/** 协议编译器。同步或异步都可以。 */
export interface Compiler {
  compile(xml: string): CompileResult | Promise<CompileResult>;
}

// ───────────── 执行引擎 ─────────────

export interface ExecutionRequest {
  plan: Plan;
  /** 校验后的入参，按入参名。 */
  inputs: Record<string, unknown>;
  principal: Principal;
  trigger: Trigger;
  runId: string;
  requestId?: string;
  signal?: AbortSignal;
  /** 调试模式：不推送、不写审计，每步保留样本。 */
  debug?: boolean;
  /** 放行 effect="write" 的请求：接口、MCP、定时调用为 true；调试默认不给。 */
  allowWrites?: boolean;
  /** 写替身（决策 D168）：验收期间的 write 请求记下而不外发，真实提交恒为 0。 */
  stubWrites?: boolean;
  onEvent?: (event: RunEvent) => void;
}

export interface ExecutionTrace {
  status: string;
  elapsedMs: number;
  /** 运行没有成功结束时的错误。stepId 是出错的步骤。 */
  error?: ErrorShape & { stepId?: string };
  dbCalls: number;
  httpCalls: number;
  /** 写替身（决策 D168）记下的 write 请求：只在 stubWrites 打开时有；不含真实外发。 */
  stubbedWrites?: Array<{ method: string; url: string; body?: string }>;
}

export interface ExecutionResult {
  /**
   * 产物，按引用名索引：主产物是步骤名，具名产物是 `步骤名.产物名`。
   * 网关按 outputs 的 from 取产物；取不到时退一步按输出名取。
   */
  outputs: Record<string, Product>;
  stepMeta: Record<string, StepMeta>;
  trace: ExecutionTrace;
}

export type Executor = (req: ExecutionRequest) => Promise<ExecutionResult>;

// ───────────── 验收用例 ─────────────

export interface TestCaseResult {
  name: string;
  ok: boolean;
  message?: string;
}

export interface TestReport {
  ok: boolean;
  results: TestCaseResult[];
}

export interface TestContext {
  serviceId: string;
  version: number;
  ownerId: string;
}

/** 跑一个计划的全部验收用例（经引擎，调试模式）。由装配层用执行器实现。 */
export type TestRunner = (plan: Plan, context: TestContext) => Promise<TestReport>;

// ───────────── 调用记录与审计事件 ─────────────

export type CallStatus = "ok" | "error" | "cancelled";

/** 一次对外调用的记录。不含任何产物的原始行，也不含凭据。 */
export interface CallRecord {
  runId: string;
  serviceId: string;
  version: number;
  /** 触发方式。调试运行不写调用记录，这里不会出现 debug。 */
  trigger: Trigger;
  /** 调用者标识：接口与 MCP 是调用者 id，定时是负责人 id，匿名为 anonymous。 */
  callerId: string;
  status: CallStatus;
  /** ISO 时间。 */
  startedAt: string;
  endedAt: string;
  elapsedMs: number;
  /** 每步的运行信息。 */
  steps: Record<string, StepMeta>;
  dbCalls: number;
  httpCalls: number;
  errorCode?: DspErrorCode;
  /** 命中结果缓存时为 true。 */
  cached?: boolean;
  /** 被另一个服务经 protocol 步骤调用时，调用方服务的标识。 */
  callerServiceId?: string;
}

export type AuditType = "save" | "activate" | "upgrade" | "rollback" | "disable" | "enable" | "delete" | "rename";

/** 审计事件：只追加，不修改。写入失败时拒绝操作。 */
export interface AuditEvent {
  type: AuditType;
  serviceId: string;
  version?: number;
  actorId: string;
  /** ISO 时间。 */
  at: string;
  detail?: JsonValue;
}

// ───────────── 共用的纯函数 ─────────────

/** 文本的内容哈希（SHA-256，十六进制）。评审绑定它，缓存的键也用它。 */
export function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 把诊断数据转成可放进 Issue.detail 的纯 JSON 值：去掉 undefined 与函数。 */
export function jsonDetail(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value === undefined ? null : value)) as JsonValue;
}

const TEXT_RENDER_TARGETS = new Set(["md", "html", "txt", "csv", "jsonl"]);
const TOOL_DEFAULT_TYPE: Readonly<Record<string, ProductType>> = {
  sql: "table",
  formula: "table",
  expr: "json",
  http: "json",
  llm: "text",
  protocol: "json",
  script: "json",
};

/** 一个步骤主产物的类型：声明的 out 优先，否则按工具推断。 */
export function productTypeOfStep(step: PlanStep): ProductType | undefined {
  if (step.tool === "render") {
    return step.body.kind === "render" && TEXT_RENDER_TARGETS.has(step.body.to) ? "text" : "file";
  }
  return TOOL_DEFAULT_TYPE[step.tool];
}

/**
 * 按引用名（`步骤名`、`步骤名.产物名`、`inputs.入参名`）取产物的类型与媒体类型。
 * 判断不出来时对应字段为空。
 */
export function describeProduct(plan: Plan, ref: string): { type?: ProductType; media?: string } {
  if (ref.startsWith("inputs.")) {
    const param = plan.inputs.find((p) => p.name === ref.slice("inputs.".length));
    return { type: param === undefined ? undefined : param.type === "file" ? "table" : "json" };
  }
  const dot = ref.indexOf(".");
  const step = plan.stepIndex[dot > 0 ? ref.slice(0, dot) : ref];
  if (step === undefined) return {};
  const out = dot > 0 ? step.outs.find((o) => o.name === ref.slice(dot + 1)) : step.outs[0];
  return { type: out?.type ?? productTypeOfStep(step), media: out?.media };
}
