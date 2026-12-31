/**
 * 控制台接口的视图类型：服务端构造，页面消费。
 *
 * 只用 TypeScript 自带类型，不引用任何运行期类型，所以页面代码可以用 `import type` 直接引这里
 * （类型导入在浏览器里会被擦掉，不会产生跨目录的运行期依赖）。
 */

import type { AgentInfo } from "./agent/types.ts";
import type {
  CaliberBaseline, CaliberBindingView, CaliberBindingKind, CaliberChangeView, CaliberTableView, CaliberVersionFingerprint, CaliberView,
} from "./caliber-types.ts";

// 口径指纹与漂移巡检的类型与它的组装代码放在一起（caliber-types.ts）；这里原样再导出，页面只认这一个入口。
export type { CaliberBaseline, CaliberBindingView, CaliberBindingKind, CaliberChangeView, CaliberTableView, CaliberVersionFingerprint, CaliberView };

export type RiskLevel = "low" | "internal" | "secret" | "confidential";
export type ExposeKind = "api" | "mcp" | "schedule" | "event";
export type ServiceStatus = "active" | "disabled" | "draft";
export type VersionState = "draft" | "active" | "retired";
export type CallStatus = "ok" | "error" | "cancelled";
export type Trigger = "api" | "mcp" | "schedule" | "debug" | "async" | "event";

export interface ConsoleUser {
  id: string;
  name: string;
  title: string;
  isAdmin: boolean;
  roles: string[];
}

export interface SessionView {
  user: ConsoleUser | null;
  /** 可以一键切换的演示账号。 */
  accounts: ConsoleUser[];
  notice: string;
  /** 现在装配的是哪一个对话智能体（离线规则版，还是接了模型网关的模型版）。 */
  agent: AgentInfo;
  /** 单点登录（决策 D165）：configured 时登录页显示 SSO 按钮，login 是发起跳转的路径；devLogin 为真时显示内网账号输入框（平台测试登录）；loginUrl 是未登录时前端登录跳转页要跳的登录页链接（决策 D179）。 */
  sso?: { configured: boolean; login?: string; devLogin?: boolean; loginUrl?: string; devAccounts?: string[] };
  /** 部署形态：local 本机演示 / intranet 内网对接；决定页面文案（是否显示「演示账号」「演示环境」）。 */
  mode?: "local" | "intranet";
  /** 会话 Cookie 名（DSP_SESSION_COOKIE，默认 dsp_session）：详情页 curl 示例按它写。 */
  cookieName?: string;
  /** 新建页示例问题：内网默认没有，外部演示 overlay 可提供；本机演示用内置销售/CRM 示例。 */
  examples?: string[];
}

export interface IssueView {
  code: string;
  message: string;
  hint?: string;
  path?: string;
  stepId?: string;
  line?: number;
}

// ───────────── 数据源 ─────────────

export interface ColumnView {
  name: string;
  type: string;
  risk?: RiskLevel;
  comment: string;
}

export interface TableView {
  name: string;
  comment: string;
  columns: ColumnView[];
}

export interface DatasourceView {
  id: string;
  name: string;
  dialect: string;
  defaultRisk: RiskLevel;
  forceReview: boolean;
  description: string;
  tables: TableView[];
  /** 引用这个数据源的服务数。 */
  serviceCount: number;
}

// ───────────── 服务 ─────────────

export interface ExposeView {
  kind: ExposeKind;
  /** 一句话标签，例如 GET、MCP、定时。 */
  label: string;
  /** 详情：路径、工具名或 cron。 */
  detail: string;
  method?: string;
  path?: string;
  rate?: string;
  returns?: string;
  tool?: string;
  cron?: string;
  tz?: string;
  topic?: string;
  args?: Record<string, string>;
  /** 下一次触发的时刻（ISO）；只有装了真调度器、看的是生效版本时才有。 */
  next?: string;
  /** 没法计时（表达式或时区有误、五年内没有触发时刻）的原因。 */
  nextProblem?: string;
}

export interface ServiceListItem {
  id: string;
  name: string;
  description: string;
  ownerId: string;
  /** 当前登录人是否有资格激活最新/待激活版本（列表按它隐藏点不开的动作、支持「待我激活」筛选）。 */
  canActivate?: boolean;
  ownerName: string;
  activeVersion?: number;
  latestVersion: number;
  enabled: boolean;
  status: ServiceStatus;
  risk: RiskLevel;
  tags: string[];
  expose: ExposeView[];
  /** 最新版本的 sql 步骤用到的数据源。 */
  datasources: string[];
  /** 最新版本是否须第二人激活。 */
  needsSecondPerson: boolean;
  /** 最新版本的编译错误数。 */
  issues: number;
  /** 比生效版本新的草稿；没有时为空。 */
  pendingVersion?: number;
  /** 近 7 天顶层调用次数与错误率。 */
  calls7d?: number;
  errorRate7d?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CompatView {
  compatible: boolean;
  breaking: string[];
}

export interface VersionSummary {
  version: number;
  state: VersionState;
  activatable: boolean;
  /** 编译错误。 */
  issues: IssueView[];
  warnings: IssueView[];
  createdBy: string;
  createdByName: string;
  createdAt: string;
  risk: RiskLevel;
  needsSecondPerson: boolean;
  /** 与当前生效版本相比是否兼容；自己就是生效版本或没有生效版本时为空。 */
  compat?: CompatView;
  pending?: { breaking: string[]; at: string; by: string };
  review?: { reviewerId: string; reviewerName: string; at: string };
  /** 版本说明：由离线智能体按改动生成；手工保存的版本没有。 */
  note?: string;
}

export interface InputView {
  name: string;
  type: string;
  label?: string;
  required: boolean;
  multiple: boolean;
  default?: string;
  range?: string;
  source?: string;
  /** 文件入参接受的媒体类型。 */
  accept?: string[];
  /** 文件入参声明的列与类型。 */
  fields?: Record<string, string>;
  line: number;
}

export type StepLayer = "datasource" | "memory" | "external" | "model" | "protocol";

export interface StepView {
  /** 流程序号，嵌套块里用点号，例如 2.1。 */
  key: string;
  id: string;
  tool: string;
  /** 一句话说明这一步做什么。 */
  summary: string;
  /** 详情：SQL 原文或公式操作列表。 */
  detail: string;
  datasource?: string;
  layer: StepLayer;
  from: string[];
  outs: string[];
  /** 逐条的配置项，例如 maxRows=10000。 */
  config: string[];
  /** 所在的控制结构，例如 choose／并行。 */
  block?: string;
  line: number;
}

export interface OutputView {
  name: string;
  from: string;
  as: string;
  filename?: string;
  ttlMs?: number;
  line: number;
}

export interface TestCaseView {
  name: string;
  label?: string;
  params: Record<string, string>;
  expects: string[];
  line: number;
}

export interface FactsView {
  risk: RiskLevel;
  usesScript: boolean;
  usesLlm: boolean;
  usesSecretCred: boolean;
  usesCallerCred: boolean;
  hasWrite: boolean;
  anonymous: boolean;
  dependsOnCaller: boolean;
  nondeterministic: boolean;
  /** 协议配的结果缓存时长；没配时没有这一项。引用了时钟或请求号、结果依赖调用者的服务即使配了也不缓存。 */
  cacheTtlMs?: number;
  /** 有下载类输出：文件下载不进结果缓存，配了缓存时长也不缓存（与网关一致）。 */
  downloadOutput?: boolean;
  mcpEligible: boolean;
  mcpIneligibleReasons: string[];
  activation: "self" | "second-person" | "forbidden";
}

/** 当前登录人能否激活这个版本。 */
export interface GateView {
  needsSecondPerson: boolean;
  /** 须第二人激活的原因，与激活人无关。 */
  reasons: string[];
  /** 当前登录人不能激活的原因；能激活时为空。 */
  problems: string[];
  canActivate: boolean;
  /** 不能激活时的说明。 */
  hint?: string;
  code?: string;
}

export interface DependentView {
  serviceId: string;
  name: string;
  version: number;
  enabled: boolean;
}

export interface ServiceDetail {
  service: ServiceListItem;
  version: number;
  xml: string;
  /** 这一版协议的内容哈希：激活时原样带回去（expectedHash），草稿被别人重新保存就会被拦下。 */
  contentHash: string;
  versions: VersionSummary[];
  dependents: DependentView[];
  inputs: InputView[];
  steps: StepView[];
  outputs: OutputView[];
  expose: ExposeView[];
  tests: TestCaseView[];
  facts: FactsView;
  gate: GateView;
  /** 相对生效版本的兼容性；rollbackTo 是一键回退会回到的版本（没有兼容的旧版本时没有这一项）。 */
  compat?: CompatView;
  rollbackTo?: number;
  /** XML 解析不了时的错误；此时其余视图为空。 */
  loadErrors: IssueView[];
  /** 口径指纹与漂移巡检：这个版本引用的语义绑定与表列、指纹、与对照版本的差异。 */
  caliber: CaliberView;
}

// ───────────── 调试 ─────────────

export interface DebugStep {
  key: string;
  id: string;
  tool: string;
  summary: string;
  datasource?: string;
  status: "ok" | "skipped" | "failed" | "idle";
  rows: number | null;
  truncated: boolean;
  elapsedMs: number;
}

export interface OutputSample {
  name: string;
  type: string;
  rowCount: number;
  truncated: boolean;
  columns: Array<{ name: string; type: string }>;
  /** 最多 50 行。 */
  rows: unknown[][];
  /** 不是表格的产物：JSON 或文本的原文，最多 4000 字。 */
  text?: string;
}

export interface DebugView {
  status: "invalid" | "ok" | "error" | "cancelled";
  issues: IssueView[];
  warnings: IssueView[];
  inputs: Record<string, unknown>;
  steps: DebugStep[];
  outputs: OutputSample[];
  trace?: { status: string; elapsedMs: number; dbCalls: number; httpCalls: number };
  error?: { code: string; message: string; hint?: string; stepId?: string; path?: string };
  elapsedMs: number;
}

/** 一段协议的静态解读：入参、步骤、输出、暴露方式，供调试面板画表单与步骤清单。 */
export interface PreviewView {
  id?: string;
  name?: string;
  loadErrors: IssueView[];
  issues: IssueView[];
  warnings: IssueView[];
  inputs: InputView[];
  steps: StepView[];
  outputs: OutputView[];
  expose: ExposeView[];
  tests: TestCaseView[];
  facts?: FactsView;
}

// 离线智能体的类型与它的代码放在一起（agent/types.ts）；这里原样再导出，页面只认这一个入口。
export type { AgentInfo, Change, ClarifyQuestion, ConversationTurn, ConverseView, Draft, FinishView, HistoryEntry, Mods, SimilarView, SpecLine, TemplateId } from "./agent/types.ts";

// ───────────── 调用与审计 ─────────────

export interface CallStep {
  stepId: string;
  tool: string;
  status: string;
  rows: number | null;
  truncated: boolean;
  elapsedMs: number;
}

export interface CallRow {
  runId: string;
  serviceId: string;
  serviceName: string;
  version: number;
  trigger: Trigger;
  callerId: string;
  status: CallStatus;
  startedAt: string;
  endedAt: string;
  elapsedMs: number;
  steps: CallStep[];
  dbCalls: number;
  httpCalls: number;
  errorCode?: string;
  cached?: boolean;
  callerServiceId?: string;
  callerServiceName?: string;
}

export interface AuditRow {
  type: "save" | "activate" | "upgrade" | "rollback" | "disable" | "enable" | "delete" | "rename";
  serviceId: string;
  serviceName: string;
  version?: number;
  actorId: string;
  at: string;
  detail?: unknown;
}

export interface Bucket {
  start: string;
  end: string;
  calls: number;
  errors: number;
  errorRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface ServiceStat {
  serviceId: string;
  name: string;
  /** 全部调用次数，含被其他服务嵌套调用的部分（nested）。 */
  calls: number;
  nested: number;
  errors: number;
  errorRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface MonitorView {
  from: string;
  to: string;
  bucket: "hour" | "day";
  /** 对外调用次数；被其他服务嵌套调用的次数单列在 nestedCalls，不计入这里。 */
  calls: number;
  nestedCalls: number;
  errors: number;
  errorRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
  cacheRate: number;
  /** 错误码 → 次数，按次数倒序。 */
  byCode: Array<{ code: string; label: string; count: number }>;
  byService: ServiceStat[];
  buckets: Bucket[];
  /** 范围内全部服务，含没有调用的，供筛选。 */
  services: Array<{ id: string; name: string }>;
}

export interface CallPage {
  calls: CallRow[];
  /** 调用历史里有多少条是启动时合成的演示数据（按时间标注）。 */
  note: string;
}

// ───────────── 试调用与 MCP ─────────────

export interface TryCallView {
  status: number;
  elapsedMs: number;
  headers: Record<string, string>;
  /** 响应体；JSON 能解析就给解析后的值，否则给原文。 */
  body: unknown;
  text: string;
  runId?: string;
}

export interface McpToolView {
  name: string;
  description: string;
  serviceId: string;
  inputSchema: unknown;
}

export interface McpCallView {
  tool: string;
  ok: boolean;
  elapsedMs: number;
  runId?: string;
  content: string;
  structured?: unknown;
  error?: { code: string; message: string; hint?: string };
}

export interface ActionView<T> {
  ok: true;
  result: T;
  message: string;
}

export interface ErrorBody {
  error: { code: string; message: string; hint?: string };
}
