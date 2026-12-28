// 调度器：按声明顺序遍历计划节点。
// - 步骤在 from 的依赖全部出结果后才执行；没有依赖或依赖已满足的步骤并发执行，
//   同时在跑的步骤数不超过 limits.maxConcurrency，就绪的步骤按声明顺序启动。
// - 控制结构到达时求值：choose 只走一个分支；parallel 的分支并发；forEach 与 repeat 逐项、逐轮执行循环体，
//   循环体内的步骤每轮重新执行，循环结束后每个产物是各轮的值组成的数组。
// - 每个步骤外面包一层：节点数、事件、超时、重试、失败策略、上限核算、运行信息、取消。
//
// execute 对任何结局都返回结果（ok、error、cancelled），不拒绝；错误写在 trace.error 里。

import { performance } from "node:perf_hooks";
import { DspError } from "../core/errors.ts";
import type { Product, StepMeta } from "../core/types.ts";
import { planSteps } from "../protocol/plan.ts";
import type { ForEachPlan, Plan, PlanNode, PlanStep, ProductPlan } from "../protocol/plan.ts";
import { FEWER_STEPS_HINT, Gate, armRun, armStep, buildLimits, isTable, limitError } from "./limits.ts";
import {
  Frame,
  LoopAccumulator,
  createRuntime,
  createState,
  evaluate,
  findProduct,
  findRef,
  isInputRef,
  isTruthy,
  lastSegment,
  mergeFrame,
  productKey,
  productNames,
  resolveOutputs,
  scopeForStep,
} from "./runtime.ts";
import type { ExecOptions, ExecResult, RunState } from "./runtime.ts";
import { buildTrace, dspError, internalError, outcomeOf, recordStepEnd, retryCategories, toDspError, toErrorShape } from "./trace.ts";
import type { ResolvedRef, RunEvent, ToolCall } from "./types.ts";

export type { ExecOptions, ExecResult } from "./runtime.ts";

/** 调试模式下每个步骤保留的样本行数上限。 */
export const SAMPLE_ROWS = 100;

/** 内部哨兵：运行已在收尾，各层调度看到它就直接退出。不会离开 execute。 */
const STOP = Symbol("dsp.engine.stop");

interface Ctx {
  state: RunState;
  frame: Frame;
  gate: Gate;
  /** 被某个步骤的 fallback 引用的步骤：不在正常流程里执行，只在该步骤失败时执行。 */
  fallbackOnly: ReadonlySet<string>;
}

// ───────────── 入口 ─────────────

export async function execute(opts: ExecOptions): Promise<ExecResult> {
  const startedPerf = performance.now();
  const now = opts.now ?? ((): Date => new Date());
  const state = createState(opts, buildLimits(opts.plan, opts.platformLimits), now, execute);
  const startedAt = now();
  const totalMs = state.limits.timeoutMs;
  // 根控制器：取消信号与整次运行的总超时都走它。被中止后在跑的步骤收到中止，不再启动新步骤。
  const abort = armRun(
    state.root,
    opts.signal,
    totalMs,
    () => state.root.abort(new DspError({ code: "TIMEOUT", message: `整次运行超过时限 ${totalMs} 毫秒` })),
  );
  const ctx: Ctx = { state, frame: new Frame(null), gate: new Gate(state.limits.maxConcurrency), fallbackOnly: fallbackTargets(state.plan) };
  state.emit({ type: "run.start", runId: state.runId, protocolId: state.plan.protocolId, trigger: state.trigger, at: startedAt.getTime() });
  try {
    if (!state.root.signal.aborted) await runList(ctx, state.plan.nodes);
  } catch (err) {
    // 控制结构求值抛出的错误会走到这里；fail 会保留 DspError 的错误码，其余的算引擎自身的错误。
    if (err !== STOP) fail(ctx, err);
  } finally {
    abort.dispose();
  }
  const endedAt = now();
  const elapsedMs = Math.round(performance.now() - startedPerf);
  let outputs: ExecResult["outputs"] = {};
  if (state.failure === undefined && !state.root.signal.aborted) {
    try {
      outputs = resolveOutputs(state, ctx.frame);
    } catch (err) {
      fail(ctx, err);
    }
  }
  const { status, error } = outcomeOf(state.failure, state.root.signal.aborted, abort.cause(), totalMs);
  const trace = buildTrace({
    runId: state.runId,
    protocolId: state.plan.protocolId,
    trigger: state.trigger,
    principal: state.principal,
    status,
    startedAt,
    endedAt,
    elapsedMs,
    steps: ctx.frame.metas,
    dbCalls: state.calls.dbCalls,
    httpCalls: state.calls.httpCalls,
    error,
    samples: state.samples,
    debug: state.debug,
  });
  const end: RunEvent = { type: "run.end", runId: state.runId, status, elapsedMs, at: endedAt.getTime() };
  if (error !== undefined) end.error = error;
  state.emit(end);
  return { outputs, stepMeta: Object.fromEntries(ctx.frame.metas), trace };
}

/** 记下导致整次运行失败的第一个错误，并中止根控制器：在跑的步骤收到中止，不再启动新步骤。 */
function fail(ctx: Ctx, err: unknown): void {
  const state = ctx.state;
  if (state.root.signal.aborted) return;
  const error = err instanceof DspError ? err : internalError(err);
  state.failure = error;
  state.root.abort(error);
}

/** 记为失败并退出各层调度。 */
function fatal(ctx: Ctx, err: DspError): never {
  fail(ctx, err);
  throw STOP;
}

function check(ctx: Ctx): void {
  if (ctx.state.root.signal.aborted) throw STOP;
}

/** 被某个步骤的 fallback 引用的步骤。 */
function fallbackTargets(plan: Plan): Set<string> {
  return new Set(planSteps(plan.nodes).flatMap((step) => (step.fallback === undefined ? [] : [step.fallback])));
}

// ───────────── 列表调度 ─────────────

function dependenciesOf(node: PlanStep): string[] {
  return [...node.from, ...node.ins.map((input) => input.from)];
}

/** 还没有结果的依赖；全部就绪时返回 undefined。 */
function missingDeps(ctx: Ctx, node: PlanStep): string[] | undefined {
  const missing: string[] = [];
  for (const ref of dependenciesOf(node)) {
    if (isInputRef(ref)) continue;
    if (findProduct(ctx.frame, productKey(ctx.state.plan, ref)) === undefined) missing.push(ref);
  }
  return missing.length > 0 ? missing : undefined;
}

/** 启动一个步骤；依赖没有全部出结果时不启动，返回 false。onSettled 在步骤落定后调用，用来重试等待中的步骤。 */
function launch(ctx: Ctx, node: PlanStep, running: Array<Promise<void>>, onSettled: () => void): boolean {
  if (missingDeps(ctx, node) !== undefined) return false;
  running.push(runStepTask(ctx, node, onSettled));
  return true;
}

/** 把等待中的步骤按声明顺序再试一遍；仍然没有结果的继续等。 */
function retryDeferred(ctx: Ctx, deferred: PlanStep[], running: Array<Promise<void>>, onSettled: () => void): void {
  if (ctx.state.root.signal.aborted) return;
  const rest: PlanStep[] = [];
  for (const node of deferred) {
    if (!launch(ctx, node, running, onSettled)) rest.push(node);
  }
  deferred.length = 0;
  deferred.push(...rest);
}

/** 等一组并发任务全部落定（parallel 的分支、forEach 的轮次）。 */
async function join(ctx: Ctx, tasks: Array<Promise<void>>): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const result of results) {
    if (result.status === "rejected" && result.reason !== STOP) fail(ctx, result.reason);
  }
  check(ctx);
}

/** 等本列表里在跑的步骤全部落定，包括等待期间新启动的。 */
async function settle(ctx: Ctx, running: Array<Promise<void>>): Promise<void> {
  while (running.length > 0) await join(ctx, running.splice(0, running.length));
  check(ctx);
}

/**
 * 顺序执行一段节点列表。步骤一到就启动（依赖没好的先等，依赖一出结果就启动，不等没有依赖关系的步骤）；
 * 控制结构到达时先等本列表里在跑的步骤出结果再求值；
 * 依赖声明在后面的步骤（例如依赖后面循环累积出来的产物）在列表末尾再启动。
 */
async function runList(ctx: Ctx, nodes: PlanNode[]): Promise<void> {
  const running: Array<Promise<void>> = [];
  const deferred: PlanStep[] = [];
  const retry = (): void => retryDeferred(ctx, deferred, running, retry);
  for (const node of nodes) {
    check(ctx);
    if (node.kind === "step") {
      if (!ctx.fallbackOnly.has(node.id) && !launch(ctx, node, running, retry)) deferred.push(node);
      continue;
    }
    await settle(ctx, running);
    await runControl(ctx, node);
    retry();
  }
  // 每个步骤落定时都会重试等待者。等在跑的步骤全部落定后还有等不到依赖的，说明它在这条执行路径上根本没有结果。
  await settle(ctx, running);
  if (deferred.length > 0) missingDependency(ctx, deferred[0]);
}

function missingDependency(ctx: Ctx, node: PlanStep | undefined): never {
  const missing = node === undefined ? [] : (missingDeps(ctx, node) ?? []);
  fatal(
    ctx,
    dspError(
      "SEMANTIC",
      `步骤 "${node?.id ?? ""}" 依赖的 ${missing.map((ref) => `"${ref}"`).join("、")} 没有结果`,
      "依赖要声明在前面，并且在与本步骤相同的执行路径上（例如同一个 choose 分支）",
      { stepId: node?.id, path: node?.path },
    ),
  );
}

/** 作为一个并发任务运行一个步骤：拿到并发名额后才真正开始。 */
async function runStepTask(ctx: Ctx, node: PlanStep, onSettled: () => void): Promise<void> {
  try {
    await ctx.gate.acquire();
    try {
      check(ctx);
      await runStep(ctx, node);
    } finally {
      ctx.gate.release();
    }
  } catch (err) {
    if (err !== STOP) fail(ctx, err);
  } finally {
    // 落定后立刻重试等待中的步骤：它的产物可能正是别人在等的。
    onSettled();
  }
}

// ───────────── 控制结构 ─────────────

/** 在子帧里运行一段节点列表，结束后把产物与运行信息写回当前帧。 */
async function runBody(ctx: Ctx, nodes: PlanNode[]): Promise<void> {
  const frame = new Frame(ctx.frame);
  await runList({ ...ctx, frame }, nodes);
  mergeFrame(ctx.frame, frame);
}

/** 循环体里各步骤声明的产物键。循环一次都没跑时它们是空数组，依赖它们的步骤照常进行。 */
function declaredKeys(nodes: PlanNode[]): string[] {
  return planSteps(nodes).flatMap((step) => productNames(step.outs).map((name) => `${step.id}.${name}`));
}

/** forEach 的 over：表格取行数组，列表原样，空值为空；其余报 SEMANTIC。 */
function itemsOf(ctx: Ctx, node: ForEachPlan, over: unknown): unknown[] {
  if (over === null || over === undefined) return [];
  if (isTable(over)) return over.rows;
  if (Array.isArray(over)) return over;
  return fatal(ctx, dspError("SEMANTIC", "forEach 的 over 必须是表格或列表", "over 写一个产出表格的步骤名，或一个返回列表的表达式", { path: node.path }));
}

async function runControl(ctx: Ctx, node: Exclude<PlanNode, PlanStep>): Promise<void> {
  const { state } = ctx;
  switch (node.kind) {
    case "choose": {
      // 按顺序取第一个 test 为真的分支，都没有则走 otherwise；只执行选中的那一段。
      let chosen: PlanNode[] | undefined;
      for (const branch of node.branches) {
        if (isTruthy(evaluate(branch.test, state, ctx.frame, node.path))) {
          chosen = branch.body;
          break;
        }
      }
      await runBody(ctx, chosen ?? node.otherwise ?? []);
      return;
    }
    case "parallel": {
      // 各分支在各自的子帧里并发执行，全部落定后把产物写回；有分支失败则整次运行失败。
      const frames = node.branches.map(() => new Frame(ctx.frame));
      await join(
        ctx,
        node.branches.map((branch, index) => {
          const frame = frames[index];
          return frame === undefined ? Promise.resolve() : runList({ ...ctx, frame }, branch.body);
        }),
      );
      for (const frame of frames) {
        if (frame !== undefined) mergeFrame(ctx.frame, frame);
      }
      return;
    }
    case "forEach": {
      const items = itemsOf(ctx, node, evaluate(node.over, state, ctx.frame, node.path));
      if (items.length > node.maxIterations) {
        fatal(ctx, limitError(`forEach 的项数 ${items.length} 超过最大次数 ${node.maxIterations}`, "减少循环的项数：先在数据源侧过滤或聚合", { path: node.path }));
      }
      // 并发度取节点的 concurrency 与运行上限的较小者；轮次按序号启动，所以每一轮什么时候开始是确定的。
      const width = Math.max(1, Math.min(Math.floor(node.concurrency), state.limits.maxConcurrency));
      const accumulator = new LoopAccumulator();
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < items.length && !state.root.signal.aborted) {
          const index = next++;
          const frame = new Frame(ctx.frame, { item: items[index], i: index });
          await runList({ ...ctx, frame }, node.body);
          accumulator.add(index, frame);
        }
      };
      await join(ctx, Array.from({ length: Math.min(width, items.length) }, () => worker()));
      accumulator.commit(ctx.frame, next, declaredKeys(node.body));
      return;
    }
    case "repeat": {
      const accumulator = new LoopAccumulator();
      let rounds = 0;
      // 先执行一轮再判断 until；轮数超过 maxIterations 仍不为真则报 LIMIT。
      for (let round = 0; ; round++) {
        if (round >= node.maxIterations) {
          fatal(ctx, limitError(`repeat 执行了 ${round} 轮后 until 仍不为真，超过最大轮数 ${node.maxIterations}`, "检查 until 引用的步骤是否每轮都在更新，或减少轮数", { path: node.path }));
        }
        check(ctx);
        const frame = new Frame(ctx.frame, { item: undefined, i: round });
        await runList({ ...ctx, frame }, node.body);
        accumulator.add(round, frame);
        rounds = round + 1;
        if (isTruthy(evaluate(node.until, state, frame, node.path))) break;
      }
      accumulator.commit(ctx.frame, rounds, declaredKeys(node.body));
      return;
    }
  }
}

// ───────────── 步骤 ─────────────

/** 依赖的产物按引用名的最后一段绑定；ins 按 name 绑定。表格产物的值是 Table。 */
function bindingsFor(ctx: Ctx, node: PlanStep): Record<string, unknown> {
  const bindings: Record<string, unknown> = {};
  for (const ref of dependenciesOf(node)) {
    const product = findRef(ctx.state, ctx.frame, ref);
    if (product !== undefined) bindings[lastSegment(ref)] = product.value;
  }
  for (const input of node.ins) {
    const product = findRef(ctx.state, ctx.frame, input.from);
    if (product !== undefined) bindings[input.name] = product.value;
  }
  return bindings;
}

function resolveRef(ctx: Ctx, ref: string): ResolvedRef | undefined {
  const product = findRef(ctx.state, ctx.frame, ref);
  return product === undefined ? undefined : { value: product.value, truncated: product.truncated };
}

function positiveOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 备用步骤以原步骤的身份执行：产物记在原步骤名下，失败时不再走它自己的失败策略。 */
interface FallbackAlias {
  storeAs: string;
  outs: ProductPlan[];
}

/**
 * 一个步骤的完整包装：节点数、事件、超时、重试、失败策略、上限核算、运行信息。
 * alias 存在时是在执行备用步骤。
 */
async function runStep(ctx: Ctx, node: PlanStep, alias?: FallbackAlias): Promise<void> {
  const { state } = ctx;
  const storeAs = alias?.storeAs ?? node.id;
  const names = productNames(alias?.outs ?? node.outs);
  const where = { stepId: node.id, path: node.path };
  if (state.nodes + 1 > state.limits.maxNodes) {
    recordStepEnd(state, ctx.frame.metas, node, { status: "failed", rows: null, truncated: false, elapsedMs: 0, attempts: 0 });
    throw limitError(
      `步骤数超过上限："${node.id}" 是第 ${state.nodes + 1} 个要执行的步骤，上限 ${state.limits.maxNodes} 个（循环展开后计数）`,
      FEWER_STEPS_HINT,
      where,
    );
  }
  state.nodes++;
  const tool = state.options.tools.get(node.tool);
  const timeoutMs = positiveOr(node.timeoutMs, state.limits.timeoutMs);
  const maxAttempts = Math.max(1, Math.floor(node.retry) + 1);
  const startedPerf = performance.now();
  const metaOf = (status: StepMeta["status"], rows: number | null, truncated: boolean, attempt: number): StepMeta => ({
    status,
    rows,
    truncated,
    elapsedMs: Math.round(performance.now() - startedPerf),
    attempts: attempt,
  });
  for (let attempt = 1; ; attempt++) {
    state.emit({ type: "step.start", stepId: node.id, tool: node.tool, attempt, at: state.now().getTime() });
    // 步骤级的控制器：步骤超时与整次运行的中止都经由它传给工具（rt.signal）。
    const arm = armStep(state.root.signal, timeoutMs, where);
    try {
      const call: ToolCall = {
        stepId: node.id,
        node,
        inputs: state.inputs,
        bindings: bindingsFor(ctx, node),
        scope: scopeForStep(state, ctx.frame, node),
        resolve: (ref) => resolveRef(ctx, ref),
        rt: createRuntime(state, { signal: arm.signal, frame: ctx.frame, stepId: node.id, path: node.path }),
      };
      const work =
        tool === undefined
          ? Promise.reject(dspError("TOOL", `工具 "${node.tool}" 未登记`, "把 tool 写成已登记的工具名", where))
          : Promise.resolve().then(() => tool.run(call));
      // 结果由下面的 race 接收；迟到的失败没有人接收，先挂一个空处理，避免变成未处理的拒绝。
      work.catch(() => undefined);
      const result = await Promise.race([work, arm.aborted]);
      const truncated = result.truncated === true;
      const products = result.products ?? {};
      let rows: number | null = null;
      let sample: Record<string, unknown>[] | undefined;
      // 只收声明的产物；表格交给核算，截断标记记在表格产物上。
      for (const name of names) {
        const value = products[name];
        if (isTable(value)) {
          state.accountant.account(value, truncated, where);
          if (rows === null) {
            rows = value.rows.length;
            if (state.debug) sample = value.rows.slice(0, SAMPLE_ROWS);
          }
        }
        ctx.frame.products.set(`${storeAs}.${name}`, { value, truncated: truncated && isTable(value) });
      }
      recordStepEnd(state, ctx.frame.metas, node, metaOf("ok", rows, truncated, attempt), sample);
      return;
    } catch (err) {
      // 被整次运行的中止连带停下的步骤不算它自己的失败：不发 step.error，不走失败策略。
      if (!arm.timedOut() && state.root.signal.aborted) {
        recordStepEnd(state, ctx.frame.metas, node, metaOf("failed", null, false, attempt));
        throw STOP;
      }
      const error = arm.timedOut() ? arm.timeoutError : toDspError(err, where);
      state.emit({ type: "step.error", stepId: node.id, tool: node.tool, error: toErrorShape(error), at: state.now().getTime() });
      // 上限错误原样抛出：不重试，也不走失败策略。
      if (error.code === "LIMIT") {
        recordStepEnd(state, ctx.frame.metas, node, metaOf("failed", null, false, attempt));
        throw error;
      }
      if (attempt < maxAttempts && retryCategories(error).some((category) => node.retryOn.includes(category))) continue;
      const policy = alias === undefined ? node.onError : "abort";
      if (policy === "skip") {
        // 跳过：每个产物置为 null，运行信息记为 skipped，继续往下走。
        for (const name of names) ctx.frame.products.set(`${storeAs}.${name}`, { value: null, truncated: false });
        recordStepEnd(state, ctx.frame.metas, node, metaOf("skipped", null, false, attempt));
        return;
      }
      recordStepEnd(state, ctx.frame.metas, node, metaOf("failed", null, false, attempt));
      if (policy === "fallback") {
        await runFallback(ctx, node);
        return;
      }
      throw error;
    } finally {
      arm.dispose();
    }
  }
}

/** 执行 node.fallback 指向的步骤。它必须声明与当前步骤相同的产物；仍失败则整次运行失败。 */
async function runFallback(ctx: Ctx, node: PlanStep): Promise<void> {
  const target = node.fallback === undefined ? undefined : ctx.state.plan.stepIndex[node.fallback];
  const where = { stepId: node.id, path: node.path };
  if (target === undefined) {
    fatal(ctx, dspError("SEMANTIC", `步骤 "${node.id}" 的备用步骤 "${node.fallback ?? ""}" 不存在`, "fallback 要指向一个声明了相同产物的步骤", where));
  }
  const expected = productNames(node.outs);
  const actual = productNames(target.outs);
  if (expected.join(",") !== actual.join(",")) {
    const message = `备用步骤 "${target.id}" 声明的产物（${actual.join("、")}）与步骤 "${node.id}"（${expected.join("、")}）不一致`;
    fatal(ctx, dspError("SEMANTIC", message, "备用步骤要与原步骤声明相同的产物", where));
  }
  await runStep(ctx, target, { storeAs: node.id, outs: node.outs });
}
