/**
 * 端口：协议平台与外部系统之间的全部接缝。入参出参都是本包自己的类型，不出现任何框架的请求、响应对象。
 *
 * 这是 src/platform/ 里唯一被协议平台实现（platform 之外的代码）直接引用的契约：领域模块与装配层只认这里声明的形状；
 * 实现在 platform/mysql、platform/model-gateway、platform/local（本机的假实现）与 platform/intranet（内网对接）里，
 * 由 platform/index.ts 按环境装配。内网对接时只改 platform 目录，不改这里声明的形状。
 */
import type { Table } from "../core/table.ts";
import type { Caller, FileRef, Principal, RiskLevel } from "../core/types.ts";

/** 调用端口时附带的上下文。 */
export interface PortContext {
  runId: string;
  principal: Principal;
  signal: AbortSignal;
}

// ───────────── 数据源 ─────────────
export type Dialect = "mysql" | "opengauss" | "postgres" | "hive";

export interface DatasourceInfo {
  id: string;
  name?: string;        // 数据源显示名（平台上的中文名）；没有时页面显示「数据源 <id>」
  description?: string; // 数据源的一句话说明；没有时页面显示通用说明
  dialect: Dialect;
  defaultRisk?: RiskLevel; // 数据源的默认密级：未分级的列继承它。没有默认值时按秘密处理
  forceReview?: boolean;   // 数据源被标记为强制评审：它上面的服务须第二人激活
  /** 平台侧的行数上限（源会静默压到它）；内核按它判断截断，适配器在返回行数等于它时置 truncated。 */
  maxRows?: number;
  /** 该数据源的权限只能靠 SQL 重写落实（行级/维度）：权限适配器必须实现 authorizeSql，禁止回退表级 check。 */
  requiresSqlRewrite?: boolean;
}

/** 数据源目录。 */
export interface DatasourcePort {
  get(id: string): Promise<DatasourceInfo | undefined>;
}

export interface QueryRequest {
  datasource: string;
  /** 已经渲染好的单条查询语句，不含任何占位符。 */
  sql: string;
  options: { maxRows: number; timeoutMs: number };
  context: PortContext;
}

export interface QueryResult {
  table: Table;
  elapsedMs: number;
  /** 源侧截断的事实：适配器能按「多取一行」判断时不用给；源压到上限拿不到多出的行时置 true，拿不准就当截断。给了以它为准。 */
  truncated?: boolean;
}

/** 只读查询入口。平台适配器接到 dataSourceService.queryReadOnly。 */
export interface QueryPort {
  query(req: QueryRequest): Promise<QueryResult>;
}

// ───────────── 语义层：表与列的登记 ─────────────
export interface ColumnMeta {
  name: string;
  type?: string;
  risk?: RiskLevel;
  comment?: string; // 列注释（平台目录带出）；没有时页面留空
  /** 维度类型（平台的 col_dim_type）；普通列没有。 */
  dimType?: string;
}

export interface TableMeta {
  table: string;
  columns: ColumnMeta[];
  /** 是否已在语义层登记。未登记的表不能被协议引用。 */
  registered: boolean;
}

/** 语义平台上登记的一张表：编译期硬校验（CheckEnv）的事实源。 */
export interface RegisteredTable {
  /** 平台上的表标识；给 listColumns / enumValues 引用。 */
  id: string;
  table: string;
  datasource: string;
  comment?: string; // 表注释（平台目录带出）；没有时页面留空
  risk?: RiskLevel;
  /** 表/数据源被标记为强制评审：它上面的服务须第二人激活。 */
  forceReview?: boolean;
  registered: boolean;
}

/**
 * 语义目录。编译期需要的是数据库事实：表/列是否登记、列密级、枚举候选值、定义指纹。
 * 必须是精确目录——按数据源列全量清单；不能用模糊检索（相似度排序）的结果充数，
 * 否则「没检索到」会被当成「没登记」误拒、相似表被当成已登记误放。
 */
export interface SemanticsPort {
  /** 按表名取登记信息（兼容旧契约；精确目录用下面四个方法）。 */
  describeTable(table: string): Promise<TableMeta | undefined>;
  /** 一个数据源下已登记的全部表。 */
  listTables(datasourceId: string): Promise<RegisteredTable[]>;
  /** 一张表下已登记的全部列（含列密级）。 */
  listColumns(tableId: string): Promise<ColumnMeta[]>;
  /** 枚举列的候选值。 */
  enumValues(columnId: string): Promise<string[]>;
  /** 语义定义指纹：资产变化时编译缓存按它失效。 */
  definitionsFingerprint(): Promise<string>;
}

// ───────────── 数据权限 ─────────────
export interface PermissionRequest {
  principal: Principal;
  tables: Array<{ table: string; columns: string[] }>;
  context: PortContext;
}

export interface PermissionDecision {
  table: string;
  allowed: boolean;
  reason?: string;
}

/** 行级权限：平台对渲染好的语句做鉴权重写（check_and_rewrite 的 auth_sql 语义）。 */
export interface SqlRewriteRequest {
  principal: Principal;
  /** 已经渲染好的单条语句。 */
  sql: string;
  tables: Array<{ table: string; columns: string[] }>;
  /** 语句所在的数据源。 */
  datasource: string;
  context: PortContext;
}

export interface SqlRewriteDecision {
  allowed: boolean;
  denyReason?: string;
  /**
   * 放行时给的语句：平台重写后的（行级/维度条件在这里）；没有行级条件时回原句。
   * 允许但没给语句是适配器的协议错误，内核按拒绝处理（fail-closed）。
   */
  sql?: string;
}

/**
 * 数据权限，两级语义：
 * - check：逐表判 allow/deny（表级，老契约）；
 * - authorizeSql：平台给 SQL 加行级条件并重写（auth_sql）。
 * 只接 check 会静默丢行级权限：适配器实现了 authorizeSql 就走重写，没实现才回退到 check。
 */
export interface DataPermissionPort {
  check(req: PermissionRequest): Promise<PermissionDecision[]>;
  authorizeSql?(req: SqlRewriteRequest): Promise<SqlRewriteDecision>;
}

// ───────────── 脚本沙箱 ─────────────
export interface SandboxRequest {
  lang: "javascript";
  code: string;
  /** 绑定：按步骤名绑定的依赖产物。 */
  args: Record<string, unknown>;
  timeoutMs: number;
  memoryMb?: number;
  capabilities?: string[];
  context: PortContext;
}

/** 脚本沙箱。隔离验证通过前 isAvailable 返回 false。 */
export interface SandboxPort {
  isAvailable(lang: string): boolean;
  run(req: SandboxRequest): Promise<unknown>;
}

// ───────────── 出站访问 ─────────────
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Effect = "read" | "write";

export interface OutboundRequest {
  method: HttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: { media: string; text: string };
  effect: Effect;
  timeoutMs: number;
  maxBytes: number;
  context: PortContext;
}

export interface OutboundResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

/** 发送请求。模块在调用之前已经校验过白名单。 */
export interface HttpPort {
  send(req: OutboundRequest): Promise<OutboundResponse>;
}

/** 出站白名单：精确到主机、端口、路径前缀。 */
export interface OutboundPolicy {
  check(url: URL, effect: Effect): { allowed: boolean; reason?: string };
}

export type ResolvedCredential =
  | { kind: "cookie"; name: string; value: string }
  | { kind: "header"; name: string; value: string }
  | { kind: "bearer"; value: string };

/** 按引用取凭据。值只在内存里短暂存在，不进日志。 */
export interface CredentialPort {
  resolve(ref: string, context: PortContext): Promise<ResolvedCredential | null>;
}

// ───────────── 渲染与产物 ─────────────
export interface SheetSpec {
  name: string;
  /** 在 inputs 里的键。 */
  from: string;
  columns?: Array<{ name: string; label?: string }>;
  formats?: Record<string, string>;
}

export interface RenderRequest {
  target: string;
  inputs: Record<string, unknown>;
  options: Record<string, string>;
  template?: string;
  sheets?: SheetSpec[];
  context: PortContext;
}

export interface RenderOutput {
  media: string;
  bytes: Uint8Array | string;
}

/** 文件类渲染目标：xlsx、png、svg、pdf、docx、parquet。 */
export interface RenderPort {
  targets(): string[];
  render(req: RenderRequest): Promise<RenderOutput>;
}

export interface PutArtifact {
  name: string;
  media: string;
  content: string | Uint8Array;
  ttlMs: number;
}

/** 下载链接的登记：谁能取哪个文件、到什么时候。下载时逐次按它校验，所以要能跨重启。 */
export interface DownloadLink {
  handle: string;
  ownerId: string;
  name: string;
  media: string;
  size: number;
  /** 毫秒时间戳；过了就失效。 */
  expiresAt: number;
}

/** 下载链接登记的保管处。文件内容在哪儿，登记就放在哪儿：目录产物库写进目录，内存产物库留在内存。 */
export interface DownloadLinks {
  put(link: DownloadLink): Promise<void>;
  /** 还没过期的全部登记：进程启动时用它把登记装回网关的内存表。 */
  active(now: number): Promise<DownloadLink[]>;
}

/** 产物库。下载经网关代理，逐次校验调用者权限。 */
export interface ArtifactStore {
  put(req: PutArtifact): Promise<FileRef>;
  get(ref: FileRef): Promise<string | Uint8Array>;
  /** 下载链接登记的保管处。不给时登记只在进程内存里，重启后旧的链接失效。 */
  links?: DownloadLinks;
}

// ───────────── 通知（决策 D140） ─────────────

export interface NotifyRequest {
  /** 收件人。 */
  to: string[];
  subject: string;
  body: string;
  context: PortContext;
}

/** 通知投递（邮件、即信）。平台有自己的通知服务时给实现；本机替身写发件箱目录。 */
export interface NotifyPort {
  send(req: NotifyRequest): Promise<void>;
}

// ───────────── 异步任务（Prefer: respond-async，决策 D132） ─────────────

export interface JobRecord {
  jobId: string;
  serviceId: string;
  version: number;
  callerId: string;
  status: "running" | "ok" | "error" | "interrupted";
  /** 含写操作的异步任务重启时不自动重跑，标 interrupted 等人工处理。 */
  hasWrite: boolean;
  /** 校验后的入参：重启重跑靠它，所以任务全文都要存。 */
  inputs: Record<string, unknown>;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  error?: { code: string; message: string };
  result?: { runId: string; elapsedMs: number; truncated: boolean };
}

/** 异步任务的保管处：跨重启还在（MySQL）；内存实现只在进程内。 */
export interface JobStore {
  put(job: JobRecord): Promise<void>;
  get(jobId: string): Promise<JobRecord | undefined>;
  update(jobId: string, patch: Partial<JobRecord>): Promise<void>;
  /** 重启对账：返回状态是 running 的任务。 */
  listRunning(): Promise<JobRecord[]>;
}

// ───────────── 大模型 ─────────────
export interface LlmRequest {
  model?: string;
  prompt: string;
  maxTokens?: number;
  context: PortContext;
}

export interface LlmResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

export interface LlmPort {
  isAvailable(): boolean;
  complete(req: LlmRequest): Promise<LlmResult>;
}

// ───────────── 模型网关客户端 ─────────────
// 协议工坊的对话智能体直接用它：多轮、流式正文、备用模型切换、token 用量。与上面的 LlmPort 是同一座网关的两种用法。

/** 一次请求里的一句对话。 */
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** 失败的种类。网络、超时、unavailable 是提供方不可用，配了备用模型就切；其余不切。归类规则在实现方。 */
export type ModelErrorKind = "http" | "unavailable" | "network" | "timeout" | "protocol" | "empty";

/** 切到备用模型时告诉调用方一声：只有失败种类、状态码与模型名，不带密钥与请求内容。 */
export interface FallbackInfo {
  kind: ModelErrorKind;
  status?: number;
  /** 切过去的模型。 */
  model: string;
}

export interface CompleteRequest {
  system?: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** 每收到一段正文就回调；不给就只在结束时返回整段。 */
  onText?: (delta: string) => void;
  /** 返回推理过程（D166，默认关：推理 token 计入输出上限）；onThinking 收增量，不给就只在结束时带在结果里。 */
  thinking?: boolean;
  onThinking?: (delta: string) => void;
}
export interface CompleteResult {
  text: string;
  /**
   * 统一说成 anthropic 的叫法：end_turn、max_tokens 等；下游只认 max_tokens（判断输出被截断）。
   * 其余线路里对不上的停止原因原样带回来。
   */
  stopReason: string;
  /** 网关回报的模型名（切过备用模型时就是备用模型报的名字）。 */
  model?: string;
  tokensIn: number;
  tokensOut: number;
  elapsedMs: number;
  /** 推理过程（D166）：thinking 打开时；不进正文、不参与协议解析。 */
  thinking?: string;
}
/**
 * 模型网关失败的形状。实现方抛出的错误 name 是 ModelGatewayError、带 kind 与 status；
 * 调用方按这个形状认，不 import 实现方的类（协议平台实现只引用本文件）。
 */
export interface ModelGatewayFailure extends Error {
  readonly kind: ModelErrorKind;
  readonly status?: number;
}

export interface MessagesClient {
  complete(req: CompleteRequest): Promise<CompleteResult>;
}

// ───────────── 入站鉴权、限流、缓存、调度 ─────────────
export interface AuthenticatorInput {
  /** 入站鉴权方式：sso、none。 */
  scheme: string;
  headers: Record<string, string>;
  cookies: Record<string, string>;
}

/** 入站鉴权。返回调用者，或 null 表示未通过。 */
export interface Authenticator {
  authenticate(input: AuthenticatorInput): Promise<Caller | null>;
}

/** 协议平台自己的接口认的会话 Cookie 名：dsp_session=令牌。令牌也可以放在 Authorization: Bearer 里。 */
export const SESSION_COOKIE = "dsp_session";

/** 取调用方出示的令牌：先看会话 Cookie（名字可配，宿主契约 DSP_SESSION_COOKIE），再看 Authorization: Bearer。没有返回 undefined。 */
export function presentedToken(input: { headers: Record<string, string>; cookies: Record<string, string> }, cookieName: string = SESSION_COOKIE): string | undefined {
  const cookie = input.cookies[cookieName]?.trim();
  if (cookie !== undefined && cookie !== "") return cookie;
  const header = Object.entries(input.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1]?.trim();
  if (header === undefined) return undefined;
  const match = /^bearer\s+(\S+)$/i.exec(header);
  return match === null ? undefined : match[1];
}

// ───────────── 语义检索（D161）在 platform/retrieval.ts；控制台会话（宿主契约）SessionPort 在 platform/session.ts ─────────────
export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs?: number;
}

export interface RateLimiter {
  hit(key: string, limit: { count: number; windowMs: number }): RateDecision;
}

export interface CachePort {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
}

export interface ScheduledJob {
  id: string;
  cron: string;
  tz: string;
  fire(): void;
}

export interface SchedulerPort {
  /** 登记一个任务；任务号已经有登记时替换它（换了 cron 或时区）。 */
  schedule(job: ScheduledJob): void;
  cancel(id: string): void;
  /** 现在登记着的任务号。给了它，注册表对账时才能取消已经不该有的任务；不给只增不删。 */
  list?(): string[];
}

/**
 * 定时触发的租约：多节点时每个节点各自计时，到点先拿这一次触发的租约，拿到的节点才执行。
 * 键是「任务号@计划触发的时刻」，所以同一个任务的同一次触发全集群至多执行一次。
 */
export interface ScheduleLease {
  /** 拿到返回 true；已经被别的节点拿走且没过期返回 false。 */
  acquire(key: string, holder: string, ttlMs: number): Promise<boolean>;
}

// ───────────── 文件入参 ─────────────

export interface FileParseRequest {
  /** 文件名，只用来说明报错。 */
  name: string;
  /** 媒体类型，不带参数。 */
  media: string;
  content: Uint8Array;
  /** 协议在入参上声明的列与类型（fields）；没声明的列按字符串带出来。 */
  fields?: Record<string, string>;
  /** 行数上限，超过就报 LIMIT。 */
  maxRows: number;
}

/**
 * 文件入参的解析：把调用方上传的文件解析成表格，交给 formula 等步骤用。
 * 平台提供（Excel 等格式靠平台的解析器）；本机实现见 platform/local/file-input.ts（CSV、TSV、JSON、纯文本）。
 */
export interface FileParserPort {
  /** 能解析的媒体类型。 */
  accepts(): string[];
  parse(req: FileParseRequest): Promise<Table>;
}

// ───────────── 工具运行时可用的一组端口 ─────────────
export interface ToolPorts {
  query?: QueryPort;
  sandbox?: SandboxPort;
  http?: HttpPort;
  outbound?: OutboundPolicy;
  credentials?: CredentialPort;
  render?: RenderPort;
  artifacts?: ArtifactStore;
  llm?: LlmPort;
  semantics?: SemanticsPort;
  permission?: DataPermissionPort;
  /** 文件入参的解析；给了文件入参才可用（网关经它解析调用方上传的文件）。 */
  files?: FileParserPort;
}
