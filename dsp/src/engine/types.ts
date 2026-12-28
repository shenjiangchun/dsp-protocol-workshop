/**
 * 引擎对外暴露给工具的契约。工具只认这里：拿到编译好的步骤节点、入参、绑定好的依赖产物和运行上下文。
 */
import type { StepMeta, Limits, Principal, Trigger } from "../core/types.ts";
import type { ToolPorts } from "../platform/ports.ts";
import type { ExprFn, Plan, PlanStep, Scope } from "../protocol/plan.ts";

export type LogLevel = "info" | "warn" | "error";

export interface LogEvent {
  level: LogLevel;
  message: string;
  stepId?: string;
  /** 诊断数据。不得含凭据与敏感字段的原始值。 */
  data?: unknown;
}

export interface ErrorShape {
  code: string;
  message: string;
  hint?: string;
  path?: string;
}

/** 运行事件，按发生顺序回调，供调试界面实时显示。 */
export type RunEvent =
  | { type: "run.start"; runId: string; protocolId: string; trigger: Trigger; at: number }
  | { type: "step.start"; stepId: string; tool: string; attempt: number; at: number }
  | { type: "step.end"; stepId: string; tool: string; meta: StepMeta; at: number; sample?: Record<string, unknown>[] }
  | { type: "step.error"; stepId: string; tool: string; error: ErrorShape; at: number }
  | {
      type: "run.end";
      runId: string;
      status: "ok" | "error" | "cancelled";
      elapsedMs: number;
      at: number;
      error?: ErrorShape;
    };

/** 一次运行内的上下文。 */
export interface Runtime {
  readonly runId: string;
  readonly requestId: string;
  readonly trigger: Trigger;
  readonly principal: Principal;
  readonly plan: Plan;
  readonly ports: ToolPorts;
  /** 协议声明与平台策略取更严者之后的结果。 */
  readonly limits: Limits;
  readonly tz: string;
  readonly signal: AbortSignal;
  /** 调试模式：不推送、不写审计，每步保留样本。 */
  readonly debug: boolean;
  /** 是否放行 effect="write" 的请求（接口调用放行；调试与验收须显式允许）。 */
  readonly allowWrites: boolean;
  readonly inputs: Record<string, unknown>;
  now(): Date;
  log(level: LogLevel, message: string, data?: unknown): void;
  emit(event: RunEvent): void;
  /** 编译并缓存一个表达式。给需要运行期求值的工具用，例如模板。 */
  expr(source: string): ExprFn;
  /** 调用另一个协议：用同一个执行器，主体沿用当前主体。深度与环在编译期已检查，这里只计数。 */
  callProtocol(args: { id: string; version?: number; alias?: string; args: Record<string, unknown> }): Promise<Record<string, unknown>>;
  /** 记一次数据源调用、一次出站调用；超过上限抛 DspError（LIMIT）。 */
  countDbCall(): void;
  countHttpCall(): void;
  /** 核算一个产物是否超限（行数、单元格、字节）。超限抛 DspError（LIMIT）。 */
  account(product: unknown): void;
  /** 取某个引用的运行信息；不存在返回 undefined。 */
  metaOf(ref: string): StepMeta | undefined;
  /** 某个引用的产物是否带截断标记。 */
  isTruncated(ref: string): boolean;
  /** 仅测试环境：跳过数据权限校验。 */
  readonly devNoPermissionCheck: boolean;
}

export interface ResolvedRef {
  value: unknown;
  truncated: boolean;
}

export interface ToolCall {
  stepId: string;
  node: PlanStep;
  inputs: Record<string, unknown>;
  /** 依赖的产物：按依赖名的最后一段绑定（`base.items` 绑定为 `items`）。表格产物的值是 Table。 */
  bindings: Record<string, unknown>;
  /** 表达式作用域：入参、依赖（表格是行数组）、ctx、循环里的 item 与 i。工具里的编译函数都用它求值。 */
  scope: Scope;
  /** 按引用名取产物（`步骤名`、`步骤名.产物名`、`inputs.入参名`）。用于 join、union、sheets 这类按名字引用的地方。 */
  resolve(ref: string): ResolvedRef | undefined;
  rt: Runtime;
}

export interface ToolResult {
  /** 产物名 → 值。表格是 Table，文本是 string，文件是 FileRef，其余是 JSON 值。 */
  products: Record<string, unknown>;
  /** 主产物是否被截断（且步骤允许）。 */
  truncated?: boolean;
}

export interface Tool {
  name: string;
  run(call: ToolCall): Promise<ToolResult>;
}

/** 按名字取工具。 */
export interface ToolLookup {
  get(name: string): Tool | undefined;
}

/** 表达式编译器：协议编译与引擎共用同一个。 */
export interface ExpressionRuntime {
  compile(source: string): ExprFn;
}
