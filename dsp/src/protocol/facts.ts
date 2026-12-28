// 协议事实与运行策略：由协议内容与校验环境推导。激活资格、MCP 资格、能不能缓存都从这里读，不散落在各个模块里。
//
//   resolvePolicies(doc)            协议声明的运行策略，没声明的取平台默认值（运行期再与平台策略取更严者，见 engine/limits.ts）
//   computeFacts(doc, env, warnings) 风险等级、用到了什么能力、是否依赖调用者身份、MCP 资格、谁能激活

import type { Issue } from "../core/errors.ts";
import { DEFAULT_LIMITS } from "../core/types.ts";
import { callsFunction, references, templateExpressions } from "./exprcheck.ts";
import { allSteps } from "./graph.ts";
import { makeIssue } from "./model.ts";
import type { FlowNode, ProtocolDoc, StepNode } from "./model.ts";
import type { ProtocolFacts, ResolvedPolicies } from "./plan.ts";
import { protocolRisk, type CheckEnv } from "./rules.ts";

/** 默认时区：协议没写 tz 时用它。 */
export const DEFAULT_TZ = "Asia/Shanghai";

/** MCP 只接收只读的这四种工具的服务（决策 D30）。 */
const MCP_TOOLS: ReadonlySet<string> = new Set(["sql", "formula", "expr", "render"]);

/** 协议声明的运行策略，缺的项不占键，运行期与平台策略取更严者时按默认值处理（见 engine/limits.ts）。 */
export function resolvePolicies(doc: ProtocolDoc): ResolvedPolicies {
  const declared = doc.policies;
  const policies: ResolvedPolicies = {
    timeoutMs: declared.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
    maxRows: declared.maxRows ?? DEFAULT_LIMITS.maxRowsPerSource,
    maxDbCalls: declared.maxDbCalls ?? DEFAULT_LIMITS.maxDbCalls,
    maxHttpCalls: declared.maxHttpCalls ?? DEFAULT_LIMITS.maxHttpCalls,
    maxNodes: declared.maxNodes ?? DEFAULT_LIMITS.maxNodes,
    maxConcurrency: declared.maxConcurrency ?? DEFAULT_LIMITS.maxConcurrency,
    masking: declared.masking,
    onSemanticChange: declared.onSemanticChange,
    tz: declared.tz === undefined || declared.tz === "" ? DEFAULT_TZ : declared.tz,
  };
  if (declared.cacheTtlMs !== undefined) policies.cacheTtlMs = declared.cacheTtlMs;
  if (declared.llmCallsPerDay !== undefined) policies.llmCallsPerDay = declared.llmCallsPerDay;
  if (declared.llmTokensPerDay !== undefined) policies.llmTokensPerDay = declared.llmTokensPerDay;
  return policies;
}

// ───────────── 表达式与凭据的收集 ─────────────

/** 协议里全部会被求值的表达式：控制结构的条件、expr、formula 的行内表达式，以及各处模板里的 {{ }}。 */
export function expressionSources(doc: ProtocolDoc): string[] {
  const out: string[] = [];
  const templates = (texts: readonly string[]): void => {
    for (const text of texts) out.push(...templateExpressions(text));
  };
  const visit = (nodes: FlowNode[]): void => {
    for (const node of nodes) {
      if (node.kind === "step") {
        visitBody(node, out, templates);
      } else if (node.kind === "choose") {
        for (const branch of node.branches) {
          out.push(branch.test);
          visit(branch.body);
        }
        if (node.otherwise !== undefined) visit(node.otherwise);
      } else if (node.kind === "parallel") {
        for (const branch of node.branches) visit(branch.body);
      } else if (node.kind === "forEach") {
        out.push(node.over);
        visit(node.body);
      } else {
        out.push(node.until);
        visit(node.body);
      }
    }
  };
  visit(doc.flow);
  for (const trigger of doc.expose) {
    if (trigger.kind !== "schedule") continue;
    for (const arg of trigger.args) templates([arg.value]);
  }
  return out;
}

function visitBody(step: StepNode, out: string[], templates: (texts: readonly string[]) => void): void {
  const body = step.body;
  if (body.kind === "expr") {
    out.push(body.expr);
  } else if (body.kind === "formula") {
    for (const op of body.ops) {
      if (op.op === "filter") out.push(op.where);
      else if (op.op === "derive" && op.func === undefined) out.push(op.expr);
    }
  } else if (body.kind === "sql") {
    templates([body.sql]);
  } else if (body.kind === "render") {
    if (body.template !== undefined) templates([body.template]);
  } else if (body.kind === "http") {
    templates([body.request.url, ...body.request.params.map((param) => param.value), ...body.request.headers.map((header) => header.value)]);
    if (body.body !== undefined) templates([body.body.text]);
  } else if (body.kind === "llm") {
    templates([body.prompt]);
  } else if (body.kind === "protocol") {
    for (const arg of body.args) {
      out.push(arg.value);
      templates([arg.value]);
    }
  }
}

/** 协议里用到的全部凭据引用：http 步骤的 auth 与定时推送的 deliver。 */
export function credentialRefs(doc: ProtocolDoc): string[] {
  const creds: string[] = [];
  for (const step of allSteps(doc)) {
    if (step.body.kind === "http" && step.body.auth !== undefined) creds.push(step.body.auth.cred);
  }
  for (const trigger of doc.expose) {
    if (trigger.kind === "schedule" && trigger.deliver !== undefined) creds.push(trigger.deliver.cred);
  }
  return creds;
}

/** 是否有表达式引用了某个成员路径（如 ctx.caller、ctx.now）。语法错误时当作没有引用：这些问题由校验报告。 */
function anyReference(sources: readonly string[], path: string): boolean {
  return sources.some((source) => {
    try {
      return references(source, path);
    } catch {
      return false;
    }
  });
}

/** 是否用了相对时间（periodStart、periodEnd）。<query> 的 <range> 转写后也是这两个函数。 */
function anyPeriod(sources: readonly string[]): boolean {
  return sources.some((source) => callsFunction(source, "periodStart") || callsFunction(source, "periodEnd"));
}

// ───────────── 协议事实 ─────────────

/**
 * 由协议内容推导出的事实。warnings 是校验给出的告警，原样带上，激活界面一并展示。
 */
export function computeFacts(doc: ProtocolDoc, env: CheckEnv, warnings: readonly Issue[] = []): ProtocolFacts {
  const steps = allSteps(doc);
  const creds = credentialRefs(doc);
  const usesSecretCred = creds.some((cred) => cred.startsWith("secret:"));
  const usesCallerCred = creds.some((cred) => cred.startsWith("caller:"));
  const usesScript = steps.some((step) => step.body.kind === "script");
  const usesLlm = steps.some((step) => step.tool === "llm");
  const hasWrite = steps.some((step) => step.body.kind === "http" && step.body.request.effect === "write");
  const anonymous = doc.expose.some((trigger) => trigger.kind === "api" && trigger.auth === "none");
  const sources = expressionSources(doc);
  // 依赖调用者身份：转发调用者凭据，或表达式里用到 ctx.caller。数据权限是逐表放行或拒绝，不改变内容，所以不算。
  const dependsOnCaller = usesCallerCred || anyReference(sources, "ctx.caller");
  // 引用了时钟或请求号：同样的入参两次结果不同，不能缓存。
  const nondeterministic = anyReference(sources, "ctx.now") || anyReference(sources, "ctx.requestId");
  // 相对时间只在跨期时才变：可以缓存，但缓存键要带上当天（见网关）。
  const relativePeriod = !nondeterministic && anyPeriod(sources);
  const risk = protocolRisk(doc, env);

  // MCP 资格：只读的 sql、formula、expr、render，没有写操作，输出不是 content。
  const mcpIneligibleReasons: string[] = [];
  for (const step of steps) {
    if (!MCP_TOOLS.has(step.tool)) mcpIneligibleReasons.push(`步骤 "${step.id}" 用的是 ${step.tool}，MCP 只接收只读的 sql、formula、expr、render 服务`);
  }
  for (const output of doc.outputs) {
    if (output.as === "content") mcpIneligibleReasons.push(`输出 "${output.name}" 是 content（作为响应体原样返回），MCP 只接收 inline 与 download`);
  }
  if (hasWrite) mcpIneligibleReasons.push('含 effect="write" 的写操作');

  // 激活资格（决策 D27、D31、D66、D132）。
  const forceReview = [...new Set(steps.filter((step) => step.tool === "sql" && step.datasource !== undefined && env.datasources.get(step.datasource)?.forceReview === true).map((step) => step.datasource ?? ""))];
  const second: string[] = [];
  if (risk === "confidential") second.push("密级为机密");
  if (anonymous) second.push("含匿名接口");
  if (usesScript) second.push("含脚本");
  if (usesSecretCred) second.push("含密钥凭据");
  if (usesCallerCred) second.push("含调用者凭据（Cookie 透传）");
  if (usesLlm) second.push("含大模型");
  if (hasWrite) second.push("含写操作（effect=\"write\"）");
  for (const datasource of forceReview) second.push(`数据源 "${datasource}" 被标记为强制评审`);
  const activation: ProtocolFacts["activation"] = second.length === 0 ? "self" : "second-person";
  const activationReasons = [...second];

  return {
    risk,
    usesScript,
    usesSecretCred,
    usesCallerCred,
    usesLlm,
    hasWrite,
    anonymous,
    dependsOnCaller,
    nondeterministic,
    ...(relativePeriod ? { relativePeriod: true } : {}),
    mcpEligible: mcpIneligibleReasons.length === 0,
    mcpIneligibleReasons,
    activation,
    activationReasons,
    warnings: [...warnings, ...cacheTtlWarnings(doc, resolvePolicies(doc).cacheTtlMs, dependsOnCaller, nondeterministic)],
  };
}

/**
 * 配了缓存时长却缓存不了的：不拦（协议照常运行），但要说出来，别让用户以为缓存生效了。
 * 判断与网关算缓存键的那一条一致（见 gateway/handler.ts 的 cacheKeyFor）。
 */
function cacheTtlWarnings(doc: ProtocolDoc, ttlMs: number | undefined, dependsOnCaller: boolean, nondeterministic: boolean): Issue[] {
  if (ttlMs === undefined || ttlMs <= 0) return [];
  const where = { path: doc.policies.path };
  if (nondeterministic) {
    return [makeIssue("SEMANTIC", "CACHE_INEFFECTIVE", "协议配了缓存时长（cacheTtl），但表达式里引用了时钟 ctx.now 或请求号 ctx.requestId，结果缓存不会生效",
      "“今年”“当月”这类时间限定改成相对时间表达式，例如 dateFormat(periodStart(\"year\", 1, 0, false), \"YYYY\")；确实每次都要现算的，去掉 cacheTtl", where)];
  }
  if (dependsOnCaller) {
    return [makeIssue("SEMANTIC", "CACHE_INEFFECTIVE", "协议配了缓存时长（cacheTtl），但结果依赖调用者身份（ctx.caller 或调用者凭据），结果缓存不会生效", "按调用者区分的结果不适合缓存：去掉 cacheTtl", where)];
  }
  if (doc.outputs.some((output) => output.as === "download")) {
    return [makeIssue("SEMANTIC", "CACHE_INEFFECTIVE", "协议配了缓存时长（cacheTtl），但有下载类输出（as=\"download\"），下载不进结果缓存", "去掉 cacheTtl", where)];
  }
  return [];
}
