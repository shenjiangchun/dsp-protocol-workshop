// 协议的类型模型：与 XML 元素一一对应。
//
// 每个节点带 path（协议里的位置）与 line（起始标签所在行）。path 的约定见 sdd/specs/001-protocol/design.md：
//   · 根元素 <protocol> 是隐含的，顶层各段直接写段名：meta、inputs、flow、outputs、expose…
//   · 步骤按 id 定位（flow/step[@id='summary']）；入参、输出、用例、并发分支按 name 定位（inputs/param[@name='months']）
//   · 可重复的元素带序号，从 1 开始：flow/step[@id='summary']/derive[2]、expose/api[1]、
//     flow/choose/when[1]/step[@id='series']
//   · 只能出现一次的元素不带序号：flow/step[@id='monthly']/sql、flow/repeat/until、flow/forEach/step[@id='note']；
//     控制结构（choose、forEach、repeat、parallel）也是唯一出现时不带序号，重复出现时第二个起带序号
// 时长（30s、10m、7d）与限流（120/min）在加载时解析成毫秒。
//
// 与设计稿里的类型相比有三处取舍：
//   · 接口的 URL 路径（XML 的 path 属性）叫 urlPath：path 在所有节点上统一表示协议里的位置。
//   · StepBody 多一个 kind: "none"。校验要一次报出全部问题，模型必须装得下不合法的协议，缺少正文元素的步骤用它表示。
//   · 带文本的子元素（请求参数、请求头、调用参数、测试入参、定时入参）统一是 NamedText，比规格多带 path 与 line。

import type { DspErrorCode, Issue } from "../core/errors.ts";
import type { JsonValue, ProductType, RiskLevel } from "../core/types.ts";
import type { QueryDecl } from "../query/ast.ts";

/** 协议的命名空间。 */
export const DSP_NAMESPACE = "urn:dsp:protocol:2";
/** schemaVersion 省略时的取值。 */
export const SCHEMA_VERSION = "2.0";

/** 八个内置工具。不带前缀的其他工具名要在工具登记表里登记；带命名空间前缀的是插件工具。 */
export const BUILTIN_TOOLS = ["sql", "formula", "expr", "script", "http", "render", "llm", "protocol"] as const;
export type BuiltinTool = (typeof BUILTIN_TOOLS)[number];

export function isBuiltinTool(tool: string): tool is BuiltinTool {
  return (BUILTIN_TOOLS as readonly string[]).includes(tool);
}

// ───────────── 值的类型 ─────────────

export type ParamType = "string" | "number" | "integer" | "boolean" | "date" | "daterange" | "enum" | "dimension" | "file";
export type BindingKind = "metric" | "dimension" | "term";
export type ErrorPolicy = "abort" | "skip" | "fallback";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Effect = "read" | "write";
export type TruncatePolicy = "error" | "allow";
export type JoinKind = "inner" | "left" | "outer";
/** 关联基数（决策 D176）：one-to-one 与 many-to-one 的右表键必须唯一，重复键运行时报错。 */
export type JoinCardinality = "one-to-one" | "many-to-one" | "one-to-many";
export type WindowFunc = "lag" | "lead" | "rank" | "denseRank" | "rowNumber" | "share" | "runningSum";
export type AggregateFunc = "sum" | "count" | "countDistinct" | "avg" | "min" | "max" | "first" | "last";
export type PivotAgg = "sum" | "count" | "avg" | "min" | "max";
export type Delivery = "inline" | "content" | "download";
export type ExecMode = "sync" | "async" | "auto";
export type Masking = "inherit" | "mask" | "reject";
export type OnSemanticChange = "flag" | "revalidate";
export type ProvenanceSource = "agent" | "human" | "import" | "migrated" | "debug";

/** 限流阈值：一个时间窗内的次数。 */
export interface Rate { count: number; windowMs: number }

/**
 * 排序键。direction 是协议里写出的方向。
 * 没写方向时：sort、lag、lead、rowNumber、runningSum 按升序；rank、denseRank 按降序（最大值名次为 1）。
 */
export interface SortKey { field: string; desc: boolean; direction?: "asc" | "desc" }

/** 带名字的模板文本：请求参数、请求头、调用参数、测试入参、定时入参。 */
export interface NamedText { name: string; value: string; path: string; line: number }

// ───────────── 顶层各段 ─────────────

export interface MetaDecl {
  name: string; description?: string; owner?: string; tags: string[]; risk?: RiskLevel; path: string; line: number;
}

export interface IntentDecl {
  scope?: string; question: string; paraphrases: string[]; path: string; line: number;
}

export interface InputParam {
  name: string;
  type: ParamType;
  label?: string;
  required: boolean;
  multiple: boolean;
  default?: string;
  range?: string;
  source?: string;
  accept?: string[];
  /** 仅 file 类型：列名 → 类型。 */
  fields?: Record<string, string>;
  path: string;
  line: number;
}

/** 依赖的语义资产（指标、维度、术语）。写了就以写的为准，不参与运行期取数。 */
export interface SemanticBinding {
  kind: BindingKind; ref: string; alias?: string; version?: string; path: string; line: number;
}

export interface OutputDecl {
  name: string; from: string; as: Delivery; filename?: string; ttlMs?: number; path: string; line: number;
}

export interface ApiDecl {
  kind: "api";
  method: HttpMethod;
  /** 接口路径，对应 XML 的 path 属性。花括号里的名字绑定到同名入参。 */
  urlPath: string;
  /** 入站鉴权方式：sso 或 none。 */
  auth: string;
  scopes?: string[];
  rate?: Rate;
  /** 作为响应体的输出名；省略时返回全部 inline 输出组成的 JSON。 */
  returns?: string;
  /** 协议里的位置。 */
  path: string;
  line: number;
}

export interface McpDecl { kind: "mcp"; tool: string; description?: string; path: string; line: number }

export interface DeliverDecl {
  url: string; method: HttpMethod; cred: string; with?: string[]; body?: string; path: string; line: number;
}

export interface ScheduleDecl {
  kind: "schedule"; cron: string; tz?: string; args: NamedText[]; deliver?: DeliverDecl; path: string; line: number;
}

/** 事件触发：平台消息总线上来了 topic 事件时执行，入参来自事件载荷与 <arg> 的固定值。 */
export interface EventDecl {
  kind: "event"; topic: string; args: NamedText[]; path: string; line: number;
}

export type ExposeDecl = ApiDecl | McpDecl | ScheduleDecl | EventDecl;

/** 协议级运行策略。没有声明的取默认值；协议声明不能放宽平台与租户的限制。 */
export interface Policies {
  timeoutMs?: number; maxRows?: number; maxDbCalls?: number; maxHttpCalls?: number; maxNodes?: number; maxConcurrency?: number;
  mode: ExecMode; cacheTtlMs?: number; masking: Masking; onSemanticChange: OnSemanticChange; tz?: string;
  llmCallsPerDay?: number; llmTokensPerDay?: number; path: string; line: number;
}

export interface TestExpect {
  from: string; rowsMin?: number; rowsMax?: number; field?: string; between?: [number, number]; equals?: string; hash?: string;
  path: string; line: number;
}

export interface TestCase { name: string; label?: string; with: NamedText[]; expects: TestExpect[]; path: string; line: number }

export interface Provenance {
  source: ProvenanceSource; model?: string; promptHash?: string; skillRefs?: string; toolFingerprint?: string;
  generatedAt?: string; approvedBy?: string; approvedAt?: string; path: string; line: number;
}

// ───────────── 步骤 ─────────────

export interface ProductDecl {
  name: string; type?: ProductType; media?: string; fields?: string;
  /** 仅 protocol 工具使用：被调协议的输出名，省略表示同名。 */
  source?: string; path: string; line: number;
}

export interface HttpRequestDecl {
  method: HttpMethod; url: string;
  /** 省略时 GET 视为读；非 GET 必须显式声明。 */
  effect?: Effect;
  params: NamedText[]; headers: NamedText[]; path: string; line: number;
}

export interface HttpAuthDecl { cred: string; header?: string; path: string; line: number }
export interface HttpBodyDecl { media: string; text: string; path: string; line: number }
export interface SheetDecl { name: string; from: string; columns?: string; formats?: string; path: string; line: number }
export interface ProtocolCallDecl { id: string; version?: number; alias?: string; path: string; line: number }

/** formula 的算子，与 XML 的算子元素一一对应。每个算子带 path 与 line。 */
export type FormulaOpDecl =
  | { op: "select"; cols: Array<{ name: string; as?: string }>; path: string; line: number }
  | { op: "filter"; where: string; path: string; line: number }
  | {
      op: "derive"; name: string; expr: string;
      /** 窗口函数；不给 func 时 expr 是逐行求值的表达式。 */
      func?: WindowFunc; partitionBy?: string[]; orderBy?: SortKey[]; offset?: number;
      path: string; line: number;
    }
  | { op: "join"; left: string; right: string; on: string[]; type: JoinKind; cardinality?: JoinCardinality; path: string; line: number }
  | {
      op: "aggregate"; by: string[];
      /** 聚合的字段：只有 count 可以省略 field；orderBy 仅 first、last 使用。 */
      columns: Array<{ func: AggregateFunc; field?: string; as: string; orderBy?: SortKey[] }>;
      path: string; line: number;
    }
  | { op: "sort"; by: SortKey[]; path: string; line: number }
  | { op: "pivot"; rows: string[]; columns: string; value: string; agg: PivotAgg; path: string; line: number }
  | { op: "unpivot"; columns: string[]; name: string; value: string; path: string; line: number }
  | { op: "limit"; count: number; offset?: number; path: string; line: number }
  | { op: "union"; with: string[]; path: string; line: number }
  | { op: "unnest"; field?: string; path: string; line: number };

/** 按算子类型取对应的声明。 */
export type FormulaOpDeclOf<K extends FormulaOpDecl["op"]> = Extract<FormulaOpDecl, { op: K }>;

/** 步骤正文。kind 为 "none" 表示步骤里没有正文元素。 */
export type StepBody =
  | {
      kind: "sql";
      /** 手写的 SQL 模板，或由 <query> 转写出来的 SQL 模板。 */
      sql: string;
      /** 声明式写法 <query> 的语法树；手写 <sql> 时没有。 */
      query?: QueryDecl;
      path: string;
      line: number;
    }
  | { kind: "formula"; ops: FormulaOpDecl[]; path: string; line: number }
  | { kind: "expr"; expr: string; path: string; line: number }
  | { kind: "script"; lang: string; code: string; capabilities: string[]; libs: string[]; memoryMb?: number; path: string; line: number }
  | { kind: "http"; request: HttpRequestDecl; auth?: HttpAuthDecl; body?: HttpBodyDecl; path: string; line: number }
  | { kind: "render"; template?: string; sheets?: SheetDecl[]; options: Record<string, string>; path: string; line: number }
  | { kind: "llm"; model?: string; maxTokens?: number; prompt: string; path: string; line: number }
  | { kind: "protocol"; call: ProtocolCallDecl; args: NamedText[]; path: string; line: number }
  | { kind: "none"; path: string; line: number };

/** 按正文类型取对应的声明。 */
export type StepBodyOf<K extends StepBody["kind"]> = Extract<StepBody, { kind: K }>;

/** 步骤体层面出现的一个元素（不含 in、out 与插件元素）。 */
export interface StepBodyElement { kind: string; path: string; line: number }

/** in：改名或取具名产物。 */
export interface StepInput { name: string; from: string; path: string; line: number }

export interface StepNode {
  kind: "step";
  id: string;
  tool: string;
  /** 依赖的引用名：步骤名、步骤名.产物名、inputs.入参名。 */
  from: string[];
  timeoutMs?: number;
  retry: number;
  retryOn: string[];
  onError: ErrorPolicy;
  fallback?: string;
  datasource?: string;
  maxRows?: number;
  onTruncate: TruncatePolicy;
  to?: string;
  ins: StepInput[];
  outs: ProductDecl[];
  /** 第一个正文元素决定的正文；工具与正文是否匹配由结构检查负责。 */
  body: StepBody;
  /** 步骤体层面的全部元素，按出现顺序。 */
  bodyElements: StepBodyElement[];
  path: string;
  line: number;
}

export interface ChooseBranch { test: string; body: FlowNode[]; path: string; line: number }
export interface ChooseNode { kind: "choose"; branches: ChooseBranch[]; otherwise?: FlowNode[]; path: string; line: number }
export interface ForEachNode {
  kind: "forEach"; over: string; maxIterations: number; concurrency: number; body: FlowNode[]; path: string; line: number;
}
export interface RepeatNode { kind: "repeat"; until: string; maxIterations: number; body: FlowNode[]; path: string; line: number }
export interface ParallelBranch { name: string; body: FlowNode[]; path: string; line: number }
export interface ParallelNode { kind: "parallel"; branches: ParallelBranch[]; path: string; line: number }

export type FlowNode = StepNode | ChooseNode | ForEachNode | RepeatNode | ParallelNode;

// ───────────── 整份协议 ─────────────

export interface ProtocolDoc {
  id: string;
  version?: number;
  /** 省略时为 2.0。 */
  schemaVersion: string;
  meta: MetaDecl;
  intent?: IntentDecl;
  inputs: InputParam[];
  semantics: SemanticBinding[];
  flow: FlowNode[];
  outputs: OutputDecl[];
  expose: ExposeDecl[];
  policies: Policies;
  tests: TestCase[];
  provenance?: Provenance;
  path: string;
  line: number;
}

// ───────────── 值的词法 ─────────────

const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const RATE_MS: Readonly<Record<string, number>> = { s: 1_000, min: 60_000, h: 3_600_000 };
/** 内存单位折合成 MB（十进制）。 */
const MEMORY_MB: Readonly<Record<string, number>> = {
  b: 1e-6, kb: 1e-3, kib: 1.024e-3, mb: 1, mib: 1.048576, gb: 1_000, gib: 1073.741824,
};

/** 按“数字 + 单位”拆开；没有单位时按 defaultUnit。格式不对返回 undefined。 */
function quantity(value: string, re: RegExp, defaultUnit = ""): { number: number; unit: string } | undefined {
  const match = re.exec(value);
  if (match === null) return undefined;
  return { number: Number(match[1]), unit: (match[2] ?? "") || defaultUnit };
}

/** 单位对应的系数；单位不分大小写，不认识时返回 undefined。 */
function factorOf(units: Readonly<Record<string, number>>, unit: string): number | undefined {
  const key = Object.keys(units).find((name) => name === unit.toLowerCase());
  return key === undefined ? undefined : units[key];
}

/** 时长：整数加单位（ms、s、m、h、d），例如 30s、10m、7d。返回毫秒；格式不对返回 undefined。 */
export function parseDuration(value: string): number | undefined {
  const q = quantity(value, /^([0-9]+)(ms|s|m|h|d)$/);
  if (q === undefined) return undefined;
  const factor = factorOf(UNIT_MS, q.unit);
  return factor === undefined ? undefined : q.number * factor;
}

/** 限流阈值：次数加斜杠加时间窗（s、min、h），例如 120/min。格式不对返回 undefined。 */
export function parseRate(value: string): Rate | undefined {
  const q = quantity(value, /^([0-9]+)\/(s|min|h)$/);
  if (q === undefined) return undefined;
  const windowMs = factorOf(RATE_MS, q.unit);
  return windowMs === undefined ? undefined : { count: q.number, windowMs };
}

/** 内存上限，例如 512MB、1GiB、128（按 MB）。格式不对返回 undefined。 */
export function parseMemoryMb(value: string): number | undefined {
  const q = quantity(value, /^([0-9]+)(B|KB|KiB|MB|MiB|GB|GiB)?$/i, "mb");
  if (q === undefined) return undefined;
  const factor = factorOf(MEMORY_MB, q.unit);
  return factor === undefined ? undefined : q.number * factor;
}

/** 逗号分隔的列表：每一项去掉首尾空白，空项丢弃。 */
export function splitList(value: string | undefined): string[] {
  return value === undefined ? [] : value.split(",").map((item) => item.trim()).filter((item) => item !== "");
}

/** 排序键列表：“列名”、“列名 asc”或“列名 desc”。 */
export function parseSortKeys(items: string[]): SortKey[] {
  return items.map((item) => {
    const [field = "", direction] = item.split(/\s+/);
    const key: SortKey = { field, desc: direction === "desc" };
    if (direction === "asc" || direction === "desc") key.direction = direction;
    return key;
  });
}

/** 解析“列名:类型,列名:类型”形式的声明，例如 file 入参的 fields。没写类型的列按字符串。 */
export function parseFields(value: string | undefined): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const fields: Record<string, string> = {};
  for (const item of splitList(value)) {
    const colon = item.indexOf(":");
    const name = (colon < 0 ? item : item.slice(0, colon)).trim();
    if (name !== "") fields[name] = colon < 0 ? "string" : item.slice(colon + 1).trim();
  }
  return Object.keys(fields).length > 0 ? fields : undefined;
}

// ───────────── 路径 ─────────────

/** 只能出现一次的元素：唯一出现时路径不带序号。控制结构（choose、forEach、repeat、parallel）同理。 */
const SINGLETON_ELEMENTS: ReadonlySet<string> = new Set([
  "meta", "intent", "inputs", "semantics", "flow", "outputs", "expose", "policies", "tests", "provenance",
  "choose", "forEach", "repeat", "parallel",
  "test", "otherwise", "until", "with", "deliver",
  "sql", "expr", "code", "request", "auth", "body", "template", "sheets", "call", "prompt",
]);

/** 按属性定位的键。 */
export interface PathKey { attr: "id" | "name"; value: string }

/**
 * 子元素的路径。n 是它在同名兄弟里的序号（从 1 开始）。
 * 有键时按键定位；否则可重复的元素带序号，只能出现一次的元素在唯一出现时不带序号。
 * 根元素 <protocol> 是隐含的：它的子元素直接以段名开头（flow/step[@id='summary']、expose/api[1]）。
 */
export function pathOf(parent: string, name: string, n: number, key?: PathKey): string {
  const base = parent === "" || parent === "protocol" ? "" : `${parent}/`;
  if (key !== undefined) return `${base}${name}[@${key.attr}='${key.value}']`;
  return n === 1 && SINGLETON_ELEMENTS.has(name) ? `${base}${name}` : `${base}${name}[${n}]`;
}

// ───────────── 问题 ─────────────

/** 问题所在的位置与附带信息。 */
export interface IssueAt {
  path?: string; line?: number; column?: number; stepId?: string;
  /** 附带的诊断数据，会并入 { rule }。 */
  detail?: JsonValue;
}

function isRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 构造一条问题。每条问题都带 hint（给智能体的修复提示）与 detail.rule（稳定的规则标识，便于测试与程序分支）。
 */
export function makeIssue(code: DspErrorCode, rule: string, message: string, hint: string, at: IssueAt = {}): Issue {
  const issue: Issue = { code, message, hint, detail: { rule } };
  if (at.path !== undefined) issue.path = at.path;
  if (at.line !== undefined) issue.line = at.line;
  if (at.column !== undefined) issue.column = at.column;
  if (at.stepId !== undefined) issue.stepId = at.stepId;
  if (isRecord(at.detail)) issue.detail = { rule, ...at.detail };
  return issue;
}

/** 取问题的规则标识；没有时返回 undefined。 */
export function ruleOf(issue: Issue): string | undefined {
  const detail = issue.detail;
  const rule = isRecord(detail) ? detail.rule : undefined;
  return typeof rule === "string" ? rule : undefined;
}
