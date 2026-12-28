// 协议编译：校验通过的模型 + 校验环境 → 执行计划。激活时编译一次，之后每次调用直接用计划，不重新解析 XML。
//
//   compileProtocol(doc, env)   先做完整校验（validateAll），有错误即抛 DspError（detail.issues 带全部问题）；没有错误产出计划
//
// 计划里的表达式、SQL 模板、文本模板都是编译好的函数；formula 的算子保留声明形式，由 formula 模块在运行时执行。
// 本文件不依赖引擎、工具与注册表：那些模块只认 plan.ts 里的类型。

import { DspError, type Issue } from "../core/errors.ts";
import type { JsonValue } from "../core/types.ts";
import { compileBody, type CompileContext } from "./compile-body.ts";
import { value as compileValue, expression } from "./compile-body.ts";
import { controlScope, stepIdsIn } from "./exprcheck.ts";
import { computeFacts, resolvePolicies } from "./facts.ts";
import { flowEntries, type StepEntry } from "./graph.ts";
import type { FlowNode, ProtocolDoc } from "./model.ts";
import type { ExposePlan, InputParamPlan, OutputPlan, Plan, PlanNode, PlanStep, TestCasePlan } from "./plan.ts";
import type { CheckEnv } from "./rules.ts";
import { validateAll } from "./validate.ts";

/** 校验或编译发现问题时抛出的错误：第一条问题的位置与提示，detail.issues 带全部问题。 */
export function protocolErrors(errors: readonly Issue[]): DspError {
  const first = errors[0] ?? { code: "SEMANTIC" as const, message: "协议有问题", hint: "按问题列表修正后重新提交" };
  const more = errors.slice(1, 4).map((issue) => `${issue.path ?? issue.code}：${issue.message}`);
  return new DspError({
    code: first.code,
    message: errors.length <= 1 ? `协议有问题：${first.message}` : `协议有 ${errors.length} 处问题，第一处：${first.message}`,
    hint: more.length === 0 ? first.hint : `${first.hint ?? ""}；另有：${more.join("；")}`,
    path: first.path,
    stepId: first.stepId,
    line: first.line,
    column: first.column,
    detail: { issues: JSON.parse(JSON.stringify(errors)) as JsonValue },
  });
}

// ───────────── 编排 ─────────────

/** 编译编排时的游标：全部步骤的位置（文档顺序），以及已经走过的步骤数。 */
interface Cursor {
  entries: readonly StepEntry[];
  seen: number;
}

function at(node: { path: string; line: number }, stepId?: string): { path: string; line: number; stepId?: string } {
  return { path: node.path, line: node.line, stepId };
}

/** 一段顺序执行的节点列表。chain 是从外到内包着它的控制结构与分支，用来决定控制结构的位置上能看见哪些步骤。 */
function compileList(list: readonly FlowNode[], chain: readonly object[], cursor: Cursor, ctx: CompileContext): PlanNode[] {
  const out: PlanNode[] = [];
  const { entries } = cursor;
  for (const node of list) {
    if (node.kind === "step") {
      const entry = entries[cursor.seen];
      cursor.seen += 1;
      if (entry === undefined) continue;
      out.push(compileStep(node, entry, ctx));
    } else if (node.kind === "choose") {
      const outer = [...chain, node];
      const plan: Extract<PlanNode, { kind: "choose" }> = {
        kind: "choose",
        path: node.path,
        branches: node.branches.map((branch) => ({
          test: expression(branch.test, controlScope(entries, outer, cursor.seen), at({ path: `${branch.path}/test`, line: branch.line }), "when 的条件", ctx),
          body: compileList(branch.body, [...outer, branch], cursor, ctx),
        })),
      };
      if (node.otherwise !== undefined) plan.otherwise = compileList(node.otherwise, [...outer, node.otherwise], cursor, ctx);
      out.push(plan);
    } else if (node.kind === "parallel") {
      out.push({
        kind: "parallel",
        path: node.path,
        branches: node.branches.map((branch) => ({ name: branch.name, body: compileList(branch.body, [...chain, node, branch], cursor, ctx) })),
      });
    } else if (node.kind === "forEach") {
      // over 在进入循环前求值：能看到此前可见的步骤。
      const over = expression(node.over, controlScope(entries, chain, cursor.seen), at(node), "forEach 的 over", ctx);
      out.push({ kind: "forEach", over, maxIterations: node.maxIterations, concurrency: node.concurrency, body: compileList(node.body, [...chain, node], cursor, ctx), path: node.path });
    } else {
      // until 在每轮结束时求值：还能看到循环体内的步骤与 i。
      const inner = [...chain, node];
      const until = expression(node.until, controlScope(entries, inner, cursor.seen, [...stepIdsIn(node.body), "i"]), at(node), "repeat 的 until", ctx);
      out.push({ kind: "repeat", until, maxIterations: node.maxIterations, body: compileList(node.body, inner, cursor, ctx), path: node.path });
    }
  }
  return out;
}

function compileStep(step: Extract<FlowNode, { kind: "step" }>, entry: StepEntry, ctx: CompileContext): PlanStep {
  const { body, outs } = compileBody(step, entry, ctx);
  const plan: PlanStep = {
    kind: "step",
    id: step.id,
    tool: step.tool,
    from: [...step.from],
    path: step.path,
    retry: step.retry,
    retryOn: [...step.retryOn],
    onError: step.onError,
    ins: step.ins.map(({ name, from }) => ({ name, from })),
    outs,
    body,
  };
  if (step.timeoutMs !== undefined) plan.timeoutMs = step.timeoutMs;
  if (step.fallback !== undefined) plan.fallback = step.fallback;
  return plan;
}

/** 全部步骤按步骤名索引。互斥分支里的同名步骤只留第一个（它们的产物声明一致已由校验保证）。 */
export function indexSteps(nodes: readonly PlanNode[]): Record<string, PlanStep> {
  const index: Record<string, PlanStep> = {};
  const walk = (list: readonly PlanNode[]): void => {
    for (const node of list) {
      if (node.kind === "step") {
        if (!Object.hasOwn(index, node.id)) index[node.id] = node;
      } else if (node.kind === "parallel" || node.kind === "choose") {
        for (const branch of node.branches) walk(branch.body);
        if (node.kind === "choose" && node.otherwise !== undefined) walk(node.otherwise);
      } else walk(node.body);
    }
  };
  walk(nodes);
  return index;
}

// ───────────── 入参、输出、触发方式、验收用例 ─────────────

function compileInputs(doc: ProtocolDoc): InputParamPlan[] {
  return doc.inputs.map((param): InputParamPlan => {
    const plan: InputParamPlan = { name: param.name, type: param.type, required: param.required, multiple: param.multiple };
    if (param.label !== undefined) plan.label = param.label;
    if (param.default !== undefined) plan.defaultValue = param.default;
    if (param.range !== undefined) plan.range = param.range;
    if (param.source !== undefined) plan.source = param.source;
    if (param.accept !== undefined) plan.accept = [...param.accept];
    if (param.fields !== undefined) plan.fields = { ...param.fields };
    return plan;
  });
}

function compileOutputs(doc: ProtocolDoc): OutputPlan[] {
  return doc.outputs.map((output): OutputPlan => {
    const plan: OutputPlan = { name: output.name, from: output.from, as: output.as };
    if (output.filename !== undefined) plan.filename = output.filename;
    if (output.ttlMs !== undefined) plan.ttlMs = output.ttlMs;
    return plan;
  });
}

function compileExpose(doc: ProtocolDoc, ctx: CompileContext): ExposePlan[] {
  const out: ExposePlan[] = [];
  for (const trigger of doc.expose) {
    if (trigger.kind === "api") {
      const plan: Extract<ExposePlan, { kind: "api" }> = { kind: "api", method: trigger.method, path: trigger.urlPath, auth: trigger.auth };
      if (trigger.scopes !== undefined) plan.scopes = [...trigger.scopes];
      if (trigger.rate !== undefined) plan.rate = { count: trigger.rate.count, windowMs: trigger.rate.windowMs };
      if (trigger.returns !== undefined) plan.returns = trigger.returns;
      out.push(plan);
    } else if (trigger.kind === "mcp") {
      out.push(trigger.description === undefined ? { kind: "mcp", tool: trigger.tool } : { kind: "mcp", tool: trigger.tool, description: trigger.description });
    } else if (trigger.kind === "event") {
      // 事件触发的固定入参在触发时求值，那时没有步骤产物，作用域里只有 ctx；事件载荷由入口按入参名并入。
      const scope = { names: new Set(["ctx"]), rowFields: false };
      const args = trigger.args.map((arg) => {
        const fn = compileValue(arg.value, scope, at(arg), `事件入参 ${arg.name}`, ctx);
        return { name: arg.name, value: (given: Record<string, unknown> = {}) => fn({ ctx: { now: new Date().toISOString(), tz: ctx.policies.tz }, ...given }) };
      });
      out.push({ kind: "event", topic: trigger.topic, args });
    } else {
      // 定时入参在触发时求值，那时没有步骤产物，作用域里只有 ctx（当前时间与时区）。
      const tz = trigger.tz === undefined ? ctx.policies.tz : trigger.tz;
      const scope = { names: new Set(["ctx"]), rowFields: false };
      const args = trigger.args.map((arg) => {
        const fn = compileValue(arg.value, scope, at(arg), `定时入参 ${arg.name}`, ctx);
        return { name: arg.name, value: (given: Record<string, unknown> = {}) => fn({ ctx: { now: new Date().toISOString(), tz }, ...given }) };
      });
      const plan: Extract<ExposePlan, { kind: "schedule" }> = { kind: "schedule", cron: trigger.cron, tz, args };
      if (trigger.deliver !== undefined) {
        const { url, method, cred, body } = trigger.deliver;
        const refs = trigger.deliver.with;
        plan.deliver = refs === undefined ? { url, method, cred } : { url, method, cred, with: [...refs] };
        if (body !== undefined) plan.deliver.body = body;
      }
      out.push(plan);
    }
  }
  return out;
}

function compileTests(doc: ProtocolDoc): TestCasePlan[] {
  return doc.tests.map((testCase) => ({
    name: testCase.name,
    ...(testCase.label === undefined ? {} : { label: testCase.label }),
    with: testCase.with.map(({ name, value }) => ({ name, value })),
    expects: testCase.expects.map((expect) => {
      const plan: TestCasePlan["expects"][number] = { from: expect.from };
      if (expect.rowsMin !== undefined) plan.rowsMin = expect.rowsMin;
      if (expect.rowsMax !== undefined) plan.rowsMax = expect.rowsMax;
      if (expect.field !== undefined) plan.field = expect.field;
      if (expect.between !== undefined) plan.between = [expect.between[0], expect.between[1]];
      if (expect.equals !== undefined) plan.equals = expect.equals;
      if (expect.hash !== undefined) plan.hash = expect.hash;
      return plan;
    }),
  }));
}

// ───────────── 入口 ─────────────

/**
 * 编译一份协议。先做完整校验，有错误即抛 DspError（第一条问题的位置与提示，detail.issues 带全部问题）。
 * 校验通过后一定得到计划：正文里再出的问题（SQL 模板、模板语法）同样以这种方式抛出。
 */
export function compileProtocol(doc: ProtocolDoc, env: CheckEnv): Plan {
  const validation = validateAll(doc, env);
  if (!validation.ok) throw protocolErrors(validation.errors);
  const policies = resolvePolicies(doc);
  const ctx: CompileContext = { doc, env, policies, sqlInputs: doc.inputs.map((param) => ({ name: param.name, type: param.type })), issues: [] };
  const nodes = compileList(doc.flow, [], { entries: flowEntries(doc), seen: 0 }, ctx);
  const expose = compileExpose(doc, ctx);
  if (ctx.issues.length > 0) throw protocolErrors(ctx.issues);
  return {
    protocolId: doc.id,
    inputs: compileInputs(doc),
    nodes,
    outputs: compileOutputs(doc),
    expose,
    policies,
    facts: computeFacts(doc, env, validation.warnings),
    tests: compileTests(doc),
    stepIndex: indexSteps(nodes),
  };
}
