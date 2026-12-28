/**
 * 视图模型：把运行期的协议文档、计划事实、调试结果折算成页面直接渲染的 JSON。
 * 只读，不改任何运行期状态。
 */
import type { Issue } from "../../core/errors.ts";
import type { Product } from "../../core/types.ts";
import type { ExecutionTrace } from "../../runtime-contract.ts";
import type { ProtocolFacts } from "../../protocol/plan.ts";
import { parseCron } from "../../protocol/cron.ts";
import { loadProtocol } from "../../protocol/load.ts";
import type {
  FlowNode, FormulaOpDecl, InputParam, OutputDecl, ProtocolDoc, StepBody, StepNode, TestCase,
} from "../../protocol/model.ts";
import type { ExposeDecl } from "../../protocol/model.ts";
import type { DebugResult } from "../runtime.ts";
import type {
  DebugStep, DebugView, ExposeView, FactsView, InputView, IssueView, OutputSample, OutputView, PreviewView, StepLayer, StepView,
  TestCaseView,
} from "./types.ts";

export const RISK_NAME: Readonly<Record<string, string>> = { low: "低敏", internal: "内部", secret: "秘密", confidential: "机密" };

export const ERROR_LABEL: Readonly<Record<string, string>> = {
  XML_PARSE: "XML 语法错误", SCHEMA: "结构不合规", SEMANTIC: "语义问题", EXPR: "表达式错误", SQL: "SQL 渲染或约束", INPUT: "入参不合法",
  AUTH: "未登录", FORBIDDEN: "无权限", RATE: "超过限流", NOT_FOUND: "不存在", CONFLICT: "状态冲突", TOOL: "工具执行失败", TIMEOUT: "超时",
  TRUNCATED: "结果被截断", LIMIT: "超过上限", INTERNAL: "内部错误", cancelled: "已取消", ok: "成功", error: "失败",
};

export function issueView(issue: Issue): IssueView {
  const view: IssueView = { code: issue.code, message: issue.message };
  if (issue.hint !== undefined) view.hint = issue.hint;
  if (issue.path !== undefined) view.path = issue.path;
  if (issue.stepId !== undefined) view.stepId = issue.stepId;
  if (issue.line !== undefined) view.line = issue.line;
  return view;
}

const duration = (ms: number): string => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`);

// ───────────── 协议文档 → 各段视图 ─────────────

export function inputsView(doc: ProtocolDoc): InputView[] {
  return doc.inputs.map((param: InputParam): InputView => {
    const view: InputView = { name: param.name, type: param.type, required: param.required, multiple: param.multiple, line: param.line };
    if (param.label !== undefined) view.label = param.label;
    if (param.default !== undefined) view.default = param.default;
    if (param.range !== undefined) view.range = param.range;
    if (param.source !== undefined) view.source = param.source;
    if (param.accept !== undefined) view.accept = [...param.accept];
    if (param.fields !== undefined) view.fields = { ...param.fields };
    return view;
  });
}

export function opText(op: FormulaOpDecl): string {
  switch (op.op) {
    case "select":
      return `select ${op.cols.map((col) => (col.as === undefined ? col.name : `${col.name} as ${col.as}`)).join(", ")}`;
    case "filter":
      return `filter ${op.where}`;
    case "derive": {
      if (op.func === undefined) return `${op.name} = ${op.expr}`;
      const parts = [op.expr];
      if (op.partitionBy !== undefined && op.partitionBy.length > 0) parts.push(`partition by ${op.partitionBy.join(", ")}`);
      if (op.orderBy !== undefined && op.orderBy.length > 0) parts.push(`order by ${op.orderBy.map((key) => `${key.field} ${key.desc ? "desc" : "asc"}`).join(", ")}`);
      if (op.offset !== undefined) parts.push(`offset ${op.offset}`);
      return `${op.name} = ${op.func}(${parts.filter((part) => part !== "").join("; ")})`;
    }
    case "join":
      return `join ${op.left} with ${op.right} on ${op.on.join(", ")} (${op.type})`;
    case "aggregate":
      return `aggregate by ${op.by.join(", ")}: ${op.columns.map((col) => `${col.func}(${col.field ?? "*"}) as ${col.as}`).join(", ")}`;
    case "sort":
      return `sort ${op.by.map((key) => `${key.field} ${key.desc ? "desc" : "asc"}`).join(", ")}`;
    case "pivot":
      return `pivot rows ${op.rows.join(", ")} columns ${op.columns} value ${op.value} (${op.agg})`;
    case "unpivot":
      return `unpivot ${op.columns.join(", ")} into ${op.name}, ${op.value}`;
    case "limit":
      return `limit ${op.count}${op.offset === undefined ? "" : ` offset ${op.offset}`}`;
    case "union":
      return `union ${op.with.join(", ")}`;
    case "unnest":
      return `unnest${op.field === undefined ? "" : ` ${op.field}`}`;
  }
}

const OP_NAME: Readonly<Record<FormulaOpDecl["op"], string>> = {
  select: "选取列", filter: "筛选", derive: "派生", join: "关联", aggregate: "汇总", sort: "排序", pivot: "透视", unpivot: "逆透视", limit: "取前几行", union: "合并", unnest: "展开",
};

function opSummary(op: FormulaOpDecl): string {
  switch (op.op) {
    case "join":
      return `关联 ${op.left} 与 ${op.right}`;
    case "aggregate":
      return `按 ${op.by.join("、")} 汇总 ${op.columns.length} 项`;
    case "derive":
      return `派生 ${op.name}`;
    case "sort":
      return `按 ${op.by.map((key) => key.field).join("、")} 排序`;
    case "limit":
      return `取前 ${op.count} 行`;
    case "filter":
      return "筛选";
    case "select":
      return "选取列";
    default:
      return OP_NAME[op.op];
  }
}

/** 工具所在的计算层。 */
export function layerOf(tool: string): StepLayer {
  if (tool === "sql") return "datasource";
  if (tool === "formula" || tool === "expr" || tool === "render") return "memory";
  if (tool === "llm") return "model";
  if (tool === "protocol") return "protocol";
  return "external";
}

export const LAYER_NAME: Readonly<Record<StepLayer, string>> = { datasource: "数据源层", memory: "内存层", external: "外部调用", model: "大模型", protocol: "协议嵌套" };

function bodyView(body: StepBody): { summary: string; detail: string } {
  switch (body.kind) {
    case "sql":
      return { summary: "在数据源执行只读查询", detail: body.sql.trim() };
    case "formula":
      return { summary: body.ops.map(opSummary).join("，"), detail: body.ops.map(opText).join("\n") };
    case "expr":
      return { summary: "求一个表达式", detail: body.expr.trim() };
    case "script":
      return { summary: `运行 ${body.lang} 脚本`, detail: body.code.trim() };
    case "http":
      return { summary: `调用 ${body.request.method} ${body.request.url}`, detail: body.body?.text.trim() ?? `${body.request.method} ${body.request.url}` };
    case "render": {
      const target = body.template !== undefined ? (body.options.to ?? "text") : (body.sheets ?? []).map((sheet) => sheet.name).join(", ");
      return { summary: `渲染${body.sheets !== undefined && body.sheets.length > 0 ? "表格" : "文本"}：${target}`, detail: body.template?.trim() ?? "" };
    }
    case "llm":
      return { summary: `调用大模型${body.model === undefined ? "" : ` ${body.model}`}`, detail: body.prompt.trim() };
    case "protocol":
      return {
        summary: `嵌套调用协议 ${body.call.id}${body.call.version === undefined ? "" : ` v${body.call.version}`}`,
        detail: body.args.map((arg) => `${arg.name} = ${arg.value}`).join("\n"),
      };
    case "none":
      return { summary: "空步骤", detail: "" };
  }
}

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

function walk(nodes: readonly FlowNode[], prefix: string, block: string | undefined, out: StepView[]): void {
  nodes.forEach((node, index) => {
    const key = prefix === "" ? String(index + 1) : `${prefix}.${index + 1}`;
    if (node.kind === "step") {
      out.push(stepView(node, key, block));
      return;
    }
    if (node.kind === "choose") {
      node.branches.forEach((branch, at) => walk(branch.body, `${key}.${LETTERS[at] ?? at}`, `分支：${branch.test}`, out));
      if (node.otherwise !== undefined) walk(node.otherwise, `${key}.otherwise`, "否则", out);
      return;
    }
    if (node.kind === "parallel") {
      node.branches.forEach((branch, at) => walk(branch.body, `${key}.${at + 1}`, `并行：${branch.name}`, out));
      return;
    }
    const label = node.kind === "forEach" ? `遍历 ${node.over}` : node.kind === "repeat" ? `重复直到 ${node.until}` : "";
    walk(node.body, `${key}.each`, label, out);
  });
}

function stepView(step: StepNode, key: string, block: string | undefined): StepView {
  const body = bodyView(step.body);
  const view: StepView = {
    key, id: step.id, tool: step.tool, summary: body.summary, detail: body.detail, layer: layerOf(step.tool),
    from: [...step.from], outs: step.outs.map((out) => out.name), config: [], line: step.line,
  };
  if (step.datasource !== undefined) view.datasource = step.datasource;
  if (block !== undefined) view.block = block;
  if (step.body.kind === "sql" && step.maxRows !== undefined) view.config.push(`maxRows=${step.maxRows}`);
  if (step.body.kind === "sql" && step.onTruncate !== "error") view.config.push(`onTruncate=${step.onTruncate}`);
  if (step.timeoutMs !== undefined) view.config.push(`timeout=${duration(step.timeoutMs)}`);
  if (step.retry > 0) view.config.push(`retry=${step.retry}${step.retryOn.length > 0 ? ` on ${step.retryOn.join("|")}` : ""}`);
  if (step.onError !== "abort") view.config.push(`onError=${step.onError}`);
  if (step.fallback !== undefined) view.config.push(`fallback=${step.fallback}`);
  if (step.body.kind === "sql" && step.to !== undefined) view.config.push(`to=${step.to}`);
  return view;
}

export function stepsView(doc: ProtocolDoc): StepView[] {
  const out: StepView[] = [];
  walk(doc.flow, "", undefined, out);
  return out;
}

export function outputsView(doc: ProtocolDoc): OutputView[] {
  return doc.outputs.map((output: OutputDecl): OutputView => {
    const view: OutputView = { name: output.name, from: output.from, as: output.as, line: output.line };
    if (output.filename !== undefined) view.filename = output.filename;
    if (output.ttlMs !== undefined) view.ttlMs = output.ttlMs;
    return view;
  });
}

const WEEKDAY_NAME: readonly string[] = ["日", "一", "二", "三", "四", "五", "六"];
const joined = (values: readonly number[]): string => values.join("、");
const two = (value: number): string => String(value).padStart(2, "0");

/** 0、n、2n … 一直排到上界的序列：返回步长 n；不是这样的序列返回 undefined。 */
function stepOf(values: readonly number[], max: number): number | undefined {
  const step = values[1];
  if (values.length < 2 || values[0] !== 0 || step === undefined) return undefined;
  for (let index = 0; index < values.length; index += 1) if (values[index] !== index * step) return undefined;
  // 最后一个之后到上界不足一步，才算「每 n」
  return max - (values[values.length - 1] ?? max) <= step ? step : undefined;
}

/** 定时表达式的一句话说明：常见写法说成人话，少见的写法原样显示表达式。 */
export function cronText(cron: string): string {
  let spec: ReturnType<typeof parseCron>;
  try {
    spec = parseCron(cron);
  } catch {
    return cron;
  }
  const anyDay = !spec.dayRestricted && !spec.weekdayRestricted && spec.months.length === 12;
  const anyHour = spec.hours.length === 24;
  if (anyDay && anyHour && spec.minutes.length === 60) {
    if (!spec.hasSeconds) return "每分钟";
    const seconds = stepOf(spec.seconds, 60);
    if (seconds !== undefined) return `每 ${seconds} 秒`;
    return spec.seconds.length === 1 ? `每分钟第 ${two(spec.seconds[0] ?? 0)} 秒` : cron;
  }
  const minuteStep = stepOf(spec.minutes, 60);
  let when: string;
  if (anyDay && anyHour && minuteStep !== undefined && minuteStep > 1) return `每 ${minuteStep} 分钟`;
  if (anyDay && anyHour && spec.minutes.length === 1) return `每小时第 ${spec.minutes[0]} 分`;
  if (anyHour && spec.minutes.length === 1 && (anyDay || !spec.dayRestricted)) when = `每小时第 ${spec.minutes[0]} 分`;
  else if (spec.hours.length === 1 && spec.minutes.length === 1) {
    const second = spec.hasSeconds && spec.seconds.length === 1 ? `:${two(spec.seconds[0] ?? 0)}` : "";
    when = `${two(spec.hours[0] ?? 0)}:${two(spec.minutes[0] ?? 0)}${second}`;
  } else if (anyHour && minuteStep !== undefined && minuteStep > 1) when = `每 ${minuteStep} 分钟`;
  else return cron;
  let day = "每天";
  if (spec.dayRestricted && spec.weekdayRestricted) day = `每月 ${joined(spec.days)} 日与每周${spec.weekdays.map((value) => WEEKDAY_NAME[value]).join("")}`;
  else if (spec.dayRestricted) day = `每月 ${joined(spec.days)} 日`;
  else if (spec.weekdayRestricted) {
    const weekdays = joined(spec.weekdays);
    day = weekdays === "1、2、3、4、5" ? "每个工作日" : `每周${spec.weekdays.map((value) => WEEKDAY_NAME[value]).join("")}`;
  }
  if (spec.months.length < 12) day += `（${joined(spec.months)} 月）`;
  return `${day} ${when}`;
}

export function exposeView(doc: ProtocolDoc): ExposeView[] {
  return doc.expose.map((expose: ExposeDecl): ExposeView => {
    if (expose.kind === "api") {
      const view: ExposeView = { kind: "api", label: expose.method, detail: expose.urlPath, method: expose.method, path: expose.urlPath };
      if (expose.rate !== undefined) view.rate = `${expose.rate.count} 次 / ${duration(expose.rate.windowMs)}`;
      if (expose.returns !== undefined) view.returns = expose.returns;
      return view;
    }
    if (expose.kind === "mcp") {
      const view: ExposeView = { kind: "mcp", label: "MCP", detail: expose.tool, tool: expose.tool };
      return view;
    }
    if (expose.kind === "event") {
      const view: ExposeView = { kind: "event", label: "事件", detail: expose.topic, topic: expose.topic, args: Object.fromEntries(expose.args.map((arg) => [arg.name, arg.value])) };
      return view;
    }
    const view: ExposeView = { kind: "schedule", label: "定时", detail: cronText(expose.cron), cron: expose.cron, args: Object.fromEntries(expose.args.map((arg) => [arg.name, arg.value])) };
    if (expose.tz !== undefined) view.tz = expose.tz;
    return view;
  });
}

export function testsView(doc: ProtocolDoc): TestCaseView[] {
  return doc.tests.map((test: TestCase): TestCaseView => ({
    name: test.name,
    label: test.label,
    params: Object.fromEntries(test.with.map((param) => [param.name, param.value])),
    expects: test.expects.map((expect) => {
      const parts = [`from ${expect.from}`];
      if (expect.rowsMin !== undefined || expect.rowsMax !== undefined) parts.push(`行数 ${expect.rowsMin ?? "0"}–${expect.rowsMax ?? "∞"}`);
      if (expect.field !== undefined) parts.push(`${expect.field}${expect.equals !== undefined ? ` = ${expect.equals}` : ""}${expect.between !== undefined ? ` 在 ${expect.between.join("–")} 之间` : ""}`);
      if (expect.hash !== undefined) parts.push("哈希一致");
      return parts.join("，");
    }),
    line: test.line,
  }));
}

/** 编译出来的事实给页面看的那一份；cacheTtlMs 是协议配的缓存时长。 */
export function factsView(facts: ProtocolFacts, cacheTtlMs?: number, downloadOutput = false): FactsView {
  return {
    risk: facts.risk, usesScript: facts.usesScript, usesLlm: facts.usesLlm, usesSecretCred: facts.usesSecretCred, usesCallerCred: facts.usesCallerCred,
    hasWrite: facts.hasWrite, anonymous: facts.anonymous, dependsOnCaller: facts.dependsOnCaller, nondeterministic: facts.nondeterministic,
    ...(cacheTtlMs === undefined ? {} : { cacheTtlMs }),
    ...(downloadOutput ? { downloadOutput: true } : {}),
    mcpEligible: facts.mcpEligible, mcpIneligibleReasons: [...facts.mcpIneligibleReasons], activation: facts.activation,
  };
}

// ───────────── 预览与调试 ─────────────

export function loadXml(xml: string): { doc?: ProtocolDoc; errors: Issue[] } {
  return loadProtocol(xml);
}

/** 一段协议的静态解读；编译结果（问题与事实）由调用方给出。 */
export function previewOf(xml: string, compiled: { errors: Issue[]; warnings: Issue[]; facts?: ProtocolFacts }): PreviewView {
  const { doc, errors } = loadXml(xml);
  const view: PreviewView = { loadErrors: errors.map(issueView), issues: compiled.errors.map(issueView), warnings: compiled.warnings.map(issueView), inputs: [], steps: [], outputs: [], expose: [], tests: [] };
  if (doc === undefined) return view;
  view.id = doc.id;
  view.name = doc.meta.name;
  view.inputs = inputsView(doc);
  view.steps = stepsView(doc);
  view.outputs = outputsView(doc);
  view.expose = exposeView(doc);
  view.tests = testsView(doc);
  if (compiled.facts !== undefined) view.facts = factsView(compiled.facts);
  return view;
}

const MAX_ROWS = 50;
const MAX_TEXT = 4000;

/** 产物 → 可预览的样本：表格给列与最多 50 行，其余给原文。 */
export function sampleOf(name: string, product: Product | undefined): OutputSample | undefined {
  if (product === undefined) return undefined;
  const base: OutputSample = { name, type: product.type, rowCount: 0, truncated: false, columns: [], rows: [] };
  const value = product.value;
  if (typeof value === "object" && value !== null && "rows" in value && "columns" in value) {
    const table = value as { rows: Record<string, unknown>[]; columns: Array<{ name: string; type: string }> };
    base.columns = table.columns.map((column) => ({ name: column.name, type: column.type }));
    base.rowCount = table.rows.length;
    base.rows = table.rows.slice(0, MAX_ROWS).map((row) => table.columns.map((column) => JSON.parse(JSON.stringify(row[column.name] ?? null)) as unknown));
    base.truncated = table.rows.length > MAX_ROWS;
    return base;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  base.text = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n…（共 ${text.length} 字）` : text;
  base.truncated = text.length > MAX_TEXT;
  return base;
}

function errorView(trace: ExecutionTrace | undefined, issues: Issue[]): DebugView["error"] {
  if (trace?.error !== undefined) {
    return { code: trace.error.code, message: trace.error.message, hint: trace.error.hint, stepId: trace.error.stepId, path: trace.error.path };
  }
  const first = issues[0];
  return first === undefined ? undefined : { code: first.code, message: first.message, hint: first.hint, stepId: first.stepId, path: first.path };
}

/** 调试结果 → 页面视图。步骤按协议里的顺序列出，没轮到的标 idle。 */
/** 调试面板里每个输出只展示一次：运行期把同一份产物按引用名又登记了一份（如 summary 与 items 指向同一张表）。 */
function debugOutputs(outputs: Record<string, Product>): OutputSample[] {
  const samples: OutputSample[] = [];
  const shown = new Set<unknown>();
  for (const [key, product] of Object.entries(outputs)) {
    if (shown.has(product.value)) continue;
    shown.add(product.value);
    // 按引用名登记的那份排在前面：标题用输出名，并注明引用名
    const sample = sampleOf(key === product.name ? key : `${product.name}（来自 ${key}）`, product);
    if (sample !== undefined) samples.push(sample);
  }
  return samples;
}

export function debugView(result: DebugResult, steps: StepView[], startedMs: number): DebugView {
  const view: DebugView = {
    status: result.status, issues: result.issues.map(issueView), warnings: result.warnings.map(issueView), inputs: result.inputs,
    steps: steps.map((step): DebugStep => {
      const meta = result.stepMeta[step.id];
      return {
        key: step.key, id: step.id, tool: step.tool, summary: step.summary, datasource: step.datasource,
        status: meta === undefined ? "idle" : meta.status, rows: meta === undefined ? null : meta.rows, truncated: meta?.truncated ?? false, elapsedMs: meta?.elapsedMs ?? 0,
      };
    }),
    outputs: debugOutputs(result.outputs),
    elapsedMs: result.trace?.elapsedMs ?? Date.now() - startedMs,
  };
  if (result.trace !== undefined) view.trace = { status: result.trace.status, elapsedMs: result.trace.elapsedMs, dbCalls: result.trace.dbCalls, httpCalls: result.trace.httpCalls };
  const error = errorView(result.trace, result.issues);
  if (error !== undefined) view.error = error;
  return view;
}
