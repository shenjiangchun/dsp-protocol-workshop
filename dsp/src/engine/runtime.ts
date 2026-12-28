// 一次运行的上下文：运行选项、产物库、运行信息、表达式作用域、计数器、事件、表达式缓存、子协议调用、输出解析。
//
// 产物库按“步骤名.产物名”存，每个产物带截断标记。作用域按帧（Frame）分层：一个帧对应一段顺序执行的节点列表，
// 控制结构的分支、循环的每一轮各开一个子帧，子帧能看见外层帧的产物；循环结束时把各轮子帧的产物并成数组写回外层帧。
// 表格产物在产物库、绑定与 resolve 里是 Table 对象，在表达式作用域里是行数组。

import { DspError } from "../core/errors.ts";
import type { DspErrorCode } from "../core/errors.ts";
import type { Limits, Principal, Product, ProductType, StepMeta, Trigger } from "../core/types.ts";
import type { ToolPorts } from "../platform/ports.ts";
import type { ExprFn, Plan, PlanStep, ProductPlan, Scope } from "../protocol/plan.ts";
import { CallCounter, MemoryAccountant, isTable } from "./limits.ts";
import { aggregateMetas, dspError, toDspError } from "./trace.ts";
import type { RunTrace, Where } from "./trace.ts";
import type { ExpressionRuntime, LogEvent, LogLevel, RunEvent, Runtime, ToolLookup } from "./types.ts";
import { callProtocol } from "./call.ts";
import type { ProtocolRunInfo } from "./call.ts";

const INPUT_PREFIX = "inputs.";
const DEFAULT_TZ = "Asia/Shanghai";
const MAX_LOGS = 200;


export interface ExecOptions {
  plan: Plan;
  tools: ToolLookup;
  /** 用它实现 Runtime.expr：按源码编译并缓存。 */
  expression: ExpressionRuntime;
  ports: ToolPorts;
  inputs: Record<string, unknown>;
  principal: Principal;
  trigger: Trigger;
  runId: string;
  requestId?: string;
  /** 默认 () => new Date()。 */
  now?: () => Date;
  /** 取消信号。与整次运行的总超时共用一个根控制器。 */
  signal?: AbortSignal;
  /** 调试模式：step.end 带样本，轨迹保留样本。 */
  debug?: boolean;
  /** 平台策略；与协议的 policies 取更严者。 */
  platformLimits?: Partial<Limits>;
  devNoPermissionCheck?: boolean;
  /** 被调用时的深度。根运行为 0。 */
  depth?: number;
  /** 子协议调用用；没有则调用报 TOOL。 */
  lookupProtocol?: (ref: { id: string; version?: number; alias?: string }) => Plan | undefined;
  /** 子协议的一次运行结束时回调，成败都调；调试模式不回调。装配层用它给被调服务记一条带调用方的调用记录。 */
  onProtocolRun?: (info: ProtocolRunInfo) => void;
  onEvent?: (event: RunEvent) => void;
  /** 是否放行 effect="write" 的请求：接口、MCP、定时调用放行；调试与验收默认不放行，须显式给。 */
  allowWrites?: boolean;
}


export interface ExecResult {
  /** 只含 plan.outputs 声明的输出，按 from 解析。运行没有成功时为空对象。 */
  outputs: Record<string, Product>;
  /** 每个步骤的运行信息，按步骤名。 */
  stepMeta: Record<string, StepMeta>;
  trace: RunTrace;
}

export type RunExecutor = (opts: ExecOptions) => Promise<ExecResult>;

/** 产物库里的一个产物：值与截断标记。 */
export type StoredProduct = { value: unknown; truncated: boolean };

/** 一段顺序执行的节点列表的产物与运行信息。 */
export class Frame {
  readonly products = new Map<string, StoredProduct>();
  readonly metas = new Map<string, StepMeta>();
  readonly parent: Frame | null;
  /** 循环变量：当前项与序号（从 0 开始）。不在循环里时为 undefined。 */
  readonly vars: { item: unknown; i: number } | undefined;

  constructor(parent: Frame | null, vars?: { item: unknown; i: number }) {
    this.parent = parent;
    this.vars = vars;
  }
}

/** 一次运行的共享状态。由 executor 创建，工具通过 Runtime 看到它的一部分。 */
export interface RunState {
  readonly plan: Plan;
  readonly limits: Limits;
  readonly inputs: Record<string, unknown>;
  readonly principal: Principal;
  readonly trigger: Trigger;
  readonly runId: string;
  readonly requestId: string;
  readonly tz: string;
  readonly debug: boolean;
  readonly devNoPermissionCheck: boolean;
  readonly ports: ToolPorts;
  readonly now: () => Date;
  readonly options: ExecOptions;
  readonly execute: RunExecutor;
  /** 被调用时的深度：根运行为 0。 */
  readonly depth: number;
  /** 根控制器：取消信号与整次运行的总超时都经由它传给每个步骤。 */
  readonly root: AbortController;
  readonly accountant: MemoryAccountant;
  readonly calls: CallCounter;
  readonly exprCache: Map<string, ExprFn>;
  readonly logs: LogEvent[];
  /** 仅调试模式：每个表格步骤的样本（前 100 行）。 */
  readonly samples: Record<string, Record<string, unknown>[]>;
  readonly emit: (event: RunEvent) => void;
  readonly log: (level: LogLevel, message: string, stepId?: string, data?: unknown) => void;
  /** ctx.caller：主体是调用者时的身份（不含凭据），否则为 null。 */
  readonly caller: { id: string; roles: string[]; isAdmin: boolean } | null;
  /** 已启动的步骤数（循环展开后计数）与子协议调用序号。 */
  nodes: number;
  callSeq: number;
  /** 导致整次运行失败的第一个错误。 */
  failure: DspError | undefined;
}

export function createState(opts: ExecOptions, limits: Limits, now: () => Date, execute: RunExecutor): RunState {
  const principal = opts.principal;
  const caller =
    principal.kind === "caller"
      ? { id: principal.caller.id, roles: [...principal.caller.roles], isAdmin: principal.caller.isAdmin }
      : null;
  const logs: LogEvent[] = [];
  const log: RunState["log"] = (level, message, stepId, data) => {
    // 最多留最近 MAX_LOGS 条：循环很长、工具很啰嗦时也不撑大内存。
    if (logs.length >= MAX_LOGS) logs.shift();
    logs.push({ level, message, stepId, data });
  };
  const sink = opts.onEvent;
  const emit: RunState["emit"] = (event) => {
    if (sink === undefined) return;
    try {
      sink(event);
    } catch (err) {
      // 调试界面的回调出错不能拖垮运行。
      log("error", "事件回调抛出了错误", undefined, { message: err instanceof Error ? err.message : String(err) });
    }
  };
  return {
    plan: opts.plan, limits, inputs: opts.inputs ?? {}, principal, trigger: opts.trigger,
    runId: opts.runId, requestId: opts.requestId ?? "", tz: opts.plan.policies?.tz || DEFAULT_TZ,
    debug: opts.debug === true, devNoPermissionCheck: opts.devNoPermissionCheck === true, ports: opts.ports,
    now, options: opts, execute, depth: opts.depth ?? 0, root: new AbortController(),
    accountant: new MemoryAccountant(limits), calls: new CallCounter(limits), exprCache: new Map<string, ExprFn>(),
    logs, samples: {}, emit, log, caller, nodes: 0, callSeq: 0, failure: undefined,
  };
}

/** 工具看到的 Runtime 绑定到一次尝试：这一步的中止信号、所在的帧、步骤与路径。 */
export interface RuntimeBinding {
  signal: AbortSignal;
  frame: Frame;
  stepId: string;
  path: string;
}

export function createRuntime(state: RunState, binding: RuntimeBinding): Runtime {
  const { runId, requestId, trigger, principal, plan, ports, limits, tz, debug, inputs, devNoPermissionCheck } = state;
  const where = (): Where => ({ stepId: binding.stepId, path: binding.path });
  return {
    runId, requestId, trigger, principal, plan, ports, limits, tz, debug, inputs, devNoPermissionCheck,
    allowWrites: state.options.allowWrites === true,
    signal: binding.signal,
    now: () => state.now(),
    log: (level, message, data) => state.log(level, message, binding.stepId, data),
    emit: (event) => state.emit(event),
    expr: (source) => {
      let compiled = state.exprCache.get(source);
      if (compiled === undefined) {
        compiled = state.options.expression.compile(source);
        state.exprCache.set(source, compiled);
      }
      return compiled;
    },
    callProtocol: (args) => callProtocol(state, binding, args),
    countDbCall: () => state.calls.countDbCall(where()),
    countHttpCall: () => state.calls.countHttpCall(where()),
    account: (product) => state.accountant.account(product, false, where()),
    metaOf: (ref) => metaOf(binding.frame, ref),
    isTruncated: (ref) => findRef(state, binding.frame, ref)?.truncated ?? false,
  };
}

// ───────────── 引用与产物库 ─────────────

export function isInputRef(ref: string): boolean {
  return ref.startsWith(INPUT_PREFIX);
}

/** 引用名的根：步骤名（`base.items` 的根是 `base`）。 */
export function rootOf(ref: string): string {
  const at = ref.indexOf(".");
  return at < 0 ? ref : ref.slice(0, at);
}

/** 引用名的最后一段：依赖按它绑定（`base.items` 绑定为 `items`，`inputs.roster` 绑定为 `roster`）。 */
export function lastSegment(ref: string): string {
  const at = ref.lastIndexOf(".");
  return at < 0 ? ref : ref.slice(at + 1);
}

/** 步骤声明的产物名；没有声明 outs 时固定为 `out`。 */
export function productNames(outs: readonly ProductPlan[]): string[] {
  return outs.length > 0 ? outs.map((out) => out.name) : ["out"];
}

/** 主产物名：声明的第一个产物；没有声明 outs 时为 `out`。 */
export function mainProductName(step: PlanStep | undefined): string {
  return step !== undefined && step.outs.length > 0 ? (step.outs[0]?.name ?? "out") : "out";
}

/** 引用名 → 产物库的键。没带产物名的引用指向主产物。 */
export function productKey(plan: Plan, ref: string): string {
  return ref.includes(".") ? ref : `${ref}.${mainProductName(plan.stepIndex[ref])}`;
}

/** 按产物库的键取产物，沿帧链向外找。没有返回 undefined。 */
export function findProduct(frame: Frame, key: string): StoredProduct | undefined {
  for (let f: Frame | null = frame; f !== null; f = f.parent) {
    const found = f.products.get(key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 按引用名取产物（`步骤名`、`步骤名.产物名`、`inputs.入参名`）。不存在返回 undefined。 */
export function findRef(state: RunState, frame: Frame, ref: string): StoredProduct | undefined {
  if (isInputRef(ref)) {
    const name = ref.slice(INPUT_PREFIX.length);
    return Object.hasOwn(state.inputs, name) ? { value: state.inputs[name], truncated: false } : undefined;
  }
  return findProduct(frame, productKey(state.plan, ref));
}

/** 把子帧里产出的产物与运行信息写回外层帧（choose 的分支、parallel 的分支）。 */
export function mergeFrame(target: Frame, source: Frame): void {
  for (const [key, product] of source.products) target.products.set(key, product);
  for (const [id, meta] of source.metas) target.metas.set(id, meta);
}

/** 循环的累积器：每轮一个子帧。循环结束后每个产物是各轮的值组成的数组，没有产出的轮次对应 null。 */
export class LoopAccumulator {
  private readonly rounds = new Map<number, Frame>();

  add(index: number, frame: Frame): void {
    this.rounds.set(index, frame);
  }

  /** declaredKeys：循环体里各步骤声明的产物键。循环一次都没跑时它们是空数组，依赖它们的步骤照常进行。 */
  commit(target: Frame, count: number, declaredKeys: readonly string[]): void {
    const keys = new Set<string>(declaredKeys);
    for (const frame of this.rounds.values()) {
      for (const key of frame.products.keys()) keys.add(key);
    }
    for (const key of keys) {
      const list: Array<StoredProduct | undefined> = new Array(count);
      for (const [index, frame] of this.rounds) list[index] = frame.products.get(key);
      target.products.set(key, {
        value: list.map((product) => (product === undefined || product.value === undefined ? null : product.value)),
        truncated: list.some((product) => product?.truncated === true),
      });
    }
    const metas = new Map<string, StepMeta[]>();
    for (const frame of this.rounds.values()) {
      for (const [id, meta] of frame.metas) {
        const list = metas.get(id);
        if (list !== undefined) list.push(meta);
        else metas.set(id, [meta]);
      }
    }
    for (const [id, list] of metas) target.metas.set(id, aggregateMetas(list));
  }
}

// ───────────── 表达式作用域 ─────────────

/** 作用域里的取值：表格给行数组，其余给值本身。 */
export function scopeValue(value: unknown): unknown {
  return isTable(value) ? value.rows : value;
}

/** 表达式里的“为真”：null、undefined、false、十进制零、空串为假，其余为真。 */
export function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  switch (typeof value) {
    case "string":
      return value !== "";
    case "number":
      return value !== 0 && !Number.isNaN(value);
    case "bigint":
      return value !== 0n;
    case "object":
      return !isDecimalZero(value);
    default:
      return true;
  }
}

/** 十进制定点数由表达式模块提供。这里按形状判断是否为零（isZero 或 toNumber），不依赖它的实现。 */
function isDecimalZero(value: object): boolean {
  const candidate = value as { isZero?: () => unknown; toNumber?: () => unknown };
  try {
    if (typeof candidate.isZero === "function") return candidate.isZero() === true;
    if (typeof candidate.toNumber === "function") return candidate.toNumber() === 0;
  } catch {
    return false;
  }
  return false;
}

export function metaOf(frame: Frame, ref: string): StepMeta | undefined {
  const id = rootOf(ref);
  for (let f: Frame | null = frame; f !== null; f = f.parent) {
    const meta = f.metas.get(id);
    if (meta !== undefined) return meta;
  }
  return undefined;
}

/** 帧链里每个根步骤名下的全部产物。外层先收集，内层覆盖同名产物。 */
function collectProducts(frame: Frame): Map<string, Map<string, StoredProduct>> {
  const chain: Frame[] = [];
  for (let f: Frame | null = frame; f !== null; f = f.parent) chain.push(f);
  const roots = new Map<string, Map<string, StoredProduct>>();
  for (let k = chain.length - 1; k >= 0; k--) {
    const current = chain[k];
    if (current === undefined) continue;
    for (const [key, product] of current.products) {
      const dot = key.indexOf(".");
      if (dot < 0) continue;
      const root = key.slice(0, dot);
      let products = roots.get(root);
      if (products === undefined) {
        products = new Map();
        roots.set(root, products);
      }
      products.set(key.slice(dot + 1), product);
    }
  }
  return roots;
}

/** 根步骤名在作用域里的值：只有一个产物时是值本身（表格为行数组）；多个产物时是“产物名 → 值”的对象。 */
function rootValue(products: Map<string, StoredProduct>): unknown {
  if (products.size === 1) {
    for (const product of products.values()) return scopeValue(product.value);
  }
  const out: Record<string, unknown> = {};
  for (const [name, product] of products) out[name] = scopeValue(product.value);
  return out;
}

/** ctx：运行号、请求号、时区、当前时间、调用者身份（不含凭据）、按引用取运行信息。 */
function buildCtx(state: RunState, frame: Frame): Record<string, unknown> {
  const base = { runId: state.runId, requestId: state.requestId, tz: state.tz, now: state.now().toISOString(), caller: state.caller };
  return { ...base, meta: (ref: string): StepMeta | undefined => metaOf(frame, ref) };
}

/** 补上每一层作用域都有的名字：inputs、ctx，以及最内层循环的 item 与 i。 */
function finishScope(state: RunState, frame: Frame, scope: Scope): Scope {
  scope.inputs = state.inputs;
  scope.ctx = buildCtx(state, frame);
  for (let f: Frame | null = frame; f !== null; f = f.parent) {
    if (f.vars !== undefined) {
      scope.item = f.vars.item;
      scope.i = f.vars.i;
      break;
    }
  }
  return scope;
}

/** 控制结构求值用的作用域：到达这里时已出结果的全部步骤。 */
export function frameScope(state: RunState, frame: Frame): Scope {
  const scope: Scope = {};
  const roots = collectProducts(frame);
  for (const [root, products] of roots) scope[root] = rootValue(products);
  return finishScope(state, frame, scope);
}

/** 步骤的作用域：入参、每个依赖的根步骤名、ins 的名字、ctx、循环变量。 */
export function scopeForStep(state: RunState, frame: Frame, node: PlanStep): Scope {
  const scope: Scope = {};
  const roots = collectProducts(frame);
  for (const ref of node.from) {
    if (isInputRef(ref)) continue;
    const root = rootOf(ref);
    const products = roots.get(root);
    if (products !== undefined && !(root in scope)) scope[root] = rootValue(products);
  }
  for (const input of node.ins) {
    const product = findRef(state, frame, input.from);
    if (product !== undefined) scope[input.name] = scopeValue(product.value);
  }
  return finishScope(state, frame, scope);
}

/** 控制结构里的表达式求值出错时，归一成带路径的 DspError。 */
export function evaluate(fn: ExprFn, state: RunState, frame: Frame, path: string | undefined): unknown {
  try {
    return fn(frameScope(state, frame));
  } catch (err) {
    throw toDspError(err, { path });
  }
}

// ───────────── 输出 ─────────────

/** 产物类型：声明的优先；没有声明时按值的形状推断（表格、字符串、产物库引用，其余算 JSON）。 */
function productType(declared: ProductType | undefined, value: unknown): ProductType {
  if (declared !== undefined) return declared;
  if (isTable(value)) return "table";
  if (typeof value === "string") return "text";
  if (typeof value === "object" && value !== null && typeof (value as { handle?: unknown }).handle === "string") return "file";
  return "json";
}

/** 引用名指向的产物声明（类型与媒体类型）。 */
function declaredProduct(plan: Plan, ref: string): ProductPlan | undefined {
  if (isInputRef(ref)) return undefined;
  const dot = ref.indexOf(".");
  const step = plan.stepIndex[dot < 0 ? ref : ref.slice(0, dot)];
  if (step === undefined) return undefined;
  const name = dot < 0 ? (productNames(step.outs)[0] ?? "out") : ref.slice(dot + 1);
  return step.outs.find((out) => out.name === name);
}

/** 解析 plan.outputs 声明的输出。引用的产物不存在时抛 NOT_FOUND。 */
export function resolveOutputs(state: RunState, frame: Frame): Record<string, Product> {
  const outputs: Record<string, Product> = {};
  for (const output of state.plan.outputs) {
    const product = findRef(state, frame, output.from);
    if (product === undefined) {
      throw dspError(
        "NOT_FOUND",
        `输出 "${output.name}" 引用的 "${output.from}" 没有产物`,
        "确认 from 指向的步骤在这条执行路径上会运行，并且声明了同名产物",
        { path: `outputs/output[@name='${output.name}']` },
      );
    }
    const declared = declaredProduct(state.plan, output.from);
    const out: Product = { name: output.name, type: productType(declared?.type, product.value), value: product.value };
    if (declared?.media !== undefined) out.media = declared.media;
    outputs[output.name] = out;
  }
  return outputs;
}
