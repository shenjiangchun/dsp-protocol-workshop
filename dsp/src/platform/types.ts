/**
 * 对接层对外的形状：装配入口 createPlatform 交出来的东西。协议平台的装配代码（控制台、命令行入口）只认这里与 ports.ts。
 */
import type { CheckEnv } from "../protocol/rules.ts";
import type { DefinitionFingerprints } from "../protocol/caliber.ts";
import type { EnumValuesProvider } from "../gateway/types.ts";
import type { MonitorStore } from "../monitor/types.ts";
import type { RegistryStore } from "../registry/types.ts";
import type { ArtifactStore, Authenticator, CachePort, JobStore, LlmPort, MessagesClient, NotifyPort, RateLimiter, ScheduleLease, SchedulerPort, ToolPorts } from "./ports.ts";
import type { SemanticRetrievalPort } from "./retrieval.ts";
import type { SsoProvider } from "./sso.ts";
import type { SessionPort } from "./session.ts";
import type { CookieAuthProvider } from "./auth.ts";
import type { OutboundAllowlist } from "./local/http-client.ts";
import type { KernelLedger } from "./kernel-store.ts";
import type { LlmStyle, PlatformMode } from "./config.ts";

/** 存储说明：启动时打印给运维看。 */
export type StorageInfo = { kind: "memory" } | { kind: "mysql"; version: string; tables: string[] };

/** 运行期要的端口里由对接层提供的那些。 */
export interface PlatformPorts {
  registryStore: RegistryStore;
  monitorStore: MonitorStore;
  cache: CachePort;
  rateLimiter: RateLimiter;
  auth: Authenticator;
  artifacts: ArtifactStore;
  /** 异步任务（Prefer: respond-async）的保管处：内存或 MySQL。 */
  jobStore: JobStore;
  /**
   * 调度端口。平台有自己的调度服务时在这里给；没有就不给，由装配层装自带的 cron 调度器
   * （adapters/cron-scheduler.ts）或只登记不触发的空调度器。
   */
  scheduler?: SchedulerPort;
}

/** 模型网关接上后交给对话智能体的东西。 */
export interface PlatformModel {
  client: MessagesClient;
  /** 配置里的模型名（平台网关的别名，如 sonnet）。 */
  model: string;
  /** sql 步骤教 <query>（默认）还是手写 <sql>。 */
  style: LlmStyle;
  /** 线路登记为可承接秘密级数据（决策 D33）。 */
  secretsOk?: boolean;
  /** 启动时打印的一句：线路、主机、备用模型。不带密钥。 */
  line: string;
}

/** 给模型看的环境信息：数据源、表、列、枚举、指标口径，写成一段文本放进系统提示词。datasourceIds 给定时只列范围内（决策 D162）。 */
export type AgentCatalog = (now: Date, datasourceIds?: readonly string[]) => string | Promise<string>;

export interface Platform {
  readonly mode: PlatformMode;
  readonly storage: StorageInfo;
  readonly ports: PlatformPorts;
  /** 控制台会话：登录、当前用户、登出。本机是演示账号，内网是平台单点登录（都从 requests 认人）。 */
  readonly session: SessionPort;
  /** 平台已知的账号显示名（账号标识 → 显示名）：内网对接层能从用户目录拿到时提供，服务负责人/创建人/操作人显示名用它。 */
  readonly userNames?: ReadonlyMap<string, string>;
  /** 会话 Cookie 名（宿主契约 DSP_SESSION_COOKIE）；默认 dsp_session。 */
  readonly sessionCookie: string;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；空串表示整路径透传，不用前缀。 */
  readonly basePath: string;
  /** 在可信反向代理之后（宿主契约 DSP_TRUST_PROXY）：MCP 入口放开「Host 必须是回环」的检查。兼容保留。 */
  readonly trustProxy: boolean;
  /** 可信反向代理的来源清单（宿主契约 DSP_TRUSTED_PROXIES）：只对这些来源采信转发头、放开 MCP 回环检查。 */
  readonly trustedProxies: readonly string[];
  /**
   * 工具端口里由对接层提供的：只读查询、数据权限、出站请求与白名单、大模型、文件解析、渲染、沙箱……没有的项不出现。
   * 装配层把它们与自己的工具端口合并，这里的同名项优先。
   */
  readonly tools: ToolPorts;
  /** 通知投递（邮件、即信）：本机是发件箱替身，平台有自己的通知服务时替换（决策 D140）。 */
  readonly notify?: NotifyPort;
  /** 出站白名单；没配就没有（http 步骤一律被拒）。校验环境与工具层要用同一份名单。 */
  readonly outbound?: OutboundAllowlist;
  /** 协议里 llm 步骤用的大模型端口；没接模型就没有。 */
  readonly llm?: LlmPort;
  /** 模型网关接上了的话，给对话智能体用的客户端与说明。 */
  readonly model?: PlatformModel;
  /**
   * 校验环境的来源：数据源目录、已登记的表与列、凭据引用、渲染目标……内网由平台的语义资产拼出来；
   * 本机不给，控制台用演示数据拼。
   */
  readonly envSource?: CheckEnv | (() => CheckEnv | Promise<CheckEnv>);
  /** 给模型看的环境信息；本机不给，智能体用演示目录。 */
  readonly catalog?: AgentCatalog;
  /** 枚举维度的取值（入参 enum 的 source → 取值列表）；没给时枚举入参只校验格式。 */
  readonly enumValues?: EnumValuesProvider;
  /** 语义平台上各定义的当前版本与指纹（详情页的口径巡检用，见 protocol/caliber.ts）；没给只比较版本之间。 */
  readonly definitions?: DefinitionFingerprints;
  /** 语义检索（决策 D161）：按用户问题召回相关的表/列/指标/术语；不可用时回退全量目录。内网适配语义平台，本机是演示实现。 */
  readonly retrieval?: SemanticRetrievalPort;
  /** 新建页的示例问题（可选）：内网不提供就不显示演示示例；外部演示 overlay 可给。 */
  readonly examples?: readonly string[];
  /** 单点登录提供方（决策 D165）：DSP 核心页面框架驱动它；内网注入华为 W3 的真实实现，本机是不配好的桩。 */
  readonly sso?: SsoProvider;
  /** 鉴权拦截器用的 Cookie 校验提供方（决策 D179）：内网注入真实现，本机认演示令牌；不给时拦截器一律 401。 */
  readonly cookieAuth?: CookieAuthProvider;
  /** 未登录时前端登录跳转页跳转的登录页链接（DSP_LOGIN_URL，决策 D179）。 */
  readonly loginUrl?: string;
  /** 非内网演示登录开关（DSP_DEMO_LOGIN，决策 D179）：不跳登录页、不走鉴权拦截器，请求按演示管理员处理。 */
  readonly demoLogin?: boolean;
  /** 对话内核（Keel）命令账本的库：地址、表名后缀、连接与建表；没接库就没有（账本在内存里）。 */
  readonly kernelStore?: KernelLedger;
  /** 多节点的定时租约；单进程的内存租约由装配层自己建。 */
  readonly scheduleLease?: ScheduleLease;
  /** 对接上但还没实现的端口（intranet 模式）：用到即报“未对接”。 */
  readonly pending: readonly string[];
  close(): Promise<void>;
}
