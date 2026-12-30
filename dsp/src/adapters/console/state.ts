/**
 * 控制台的状态：运行期之外，只有账号表、模板对照与版本说明这几样演示用的附加信息。
 */
import type { CheckEnv } from "../../protocol/rules.ts";
import type { DefinitionFingerprints } from "../../protocol/caliber.ts";
import type { Compiler } from "../../runtime-contract.ts";
import type { Runtime } from "../runtime.ts";
import type { Template } from "./agent/templates.ts";
import type { CronScheduler } from "../cron-scheduler.ts";
import type { AgentCatalog, CookieAuthProvider, Platform, SemanticRetrievalPort, SessionPort, SsoProvider } from "../../platform/index.ts";
import type { ProgressEvent } from "./agent/model/generate.ts";
import type { Principal } from "../../core/types.ts";
import type { Dialogue } from "./dialogue.ts";
import type { KeelPort } from "./dialogue-keel.ts";
import type { AgentInfo, ConversationTurn, ConverseView, ConsoleUser, Draft, Mods } from "./types.ts";

/**
 * 对话智能体：一句话 → 一版协议草稿 + 编译诊断。页面与接口只认这个形状。
 * 离线规则版与模型版是同一种东西的两个实现。
 */
export interface ConsoleAgent {
  readonly info: AgentInfo;
  /** 对话。onProgress 给生成过程的进度（模型正文增量、推理、阶段、每轮的协议），页面流式展示用（决策 D155/D166）；principal 是试运行身份（决策 D167）；signal 中止时取消模型调用。 */
  converse(state: ConsoleState, message: string, draft: Draft, onProgress?: (event: ProgressEvent) => void, principal?: Principal, signal?: AbortSignal): Promise<ConverseView>;
}

export interface ConsoleState {
  runtime: Runtime;
  /** 协议编译器：预览草稿时用，与注册表保存时用的是同一个。 */
  compiler: Compiler;
  /** 校验环境：算密级、看数据源登记。 */
  env: CheckEnv;
  /** 运行期的时钟；给智能体取演示样例、算环境信息用。 */
  now: () => Date;
  /** 对话智能体：没配模型时是离线规则版，配了是模型版。 */
  agent: ConsoleAgent;
  /** 建服务的会话记录（决策 D156）：每轮对话存一条，页面可回看；内存保存，进程重启后清空（接库后进账本的接口位）。 */
  conversations: ConversationTurn[];
  /** 可以登录的账号（页面登录框的清单；内网上没有，从单点登录进来）。 */
  users: ConsoleUser[];
  /** 账号标识 → 显示名（内网对接层给了 userDirectory 或本机演示账号时给出；服务作者、操作人等按它显示中文名）。 */
  userNames?: ReadonlyMap<string, string>;
  /** 控制台会话：登录、当前用户、登出。演示账号与平台单点登录是同一种东西的两个实现（platform/local 与 platform/intranet）。 */
  session: SessionPort;
  /** 会话 Cookie 名（宿主契约 DSP_SESSION_COOKIE）。 */
  cookieName: string;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；空串表示没有。 */
  basePath: string;
  /** 在可信反向代理之后（宿主契约 DSP_TRUST_PROXY）：MCP 入口放开回环地址检查。兼容保留。 */
  trustProxy: boolean;
  /** 可信反向代理的来源清单（宿主契约 DSP_TRUSTED_PROXIES）：只对这些来源采信转发头、放开 MCP 回环检查。 */
  trustedProxies: readonly string[];
  /** 由模板生成的服务：服务标识 → 模板。离线智能体只能改这些。 */
  templates: Map<string, Template>;
  /** 这些服务最初保存时的槽位；升级时在它的基础上改。 */
  seedMods: Map<string, Mods>;
  /** 版本说明：`服务标识@版本` → 一句话。 */
  notes: Map<string, string>;
  sandboxVerified: boolean;
  /** 控制台启动的时刻；之前的调用记录都是合成的演示数据。 */
  startedAt: string;
  /** 调用历史是否含合成的演示数据。 */
  seededHistory: boolean;
  /** 存储是内存还是 MySQL。MySQL 时服务、版本、审计与调用记录在重启之后仍在，演示数据只在库里为空时种一次。 */
  storage: "memory" | "mysql";
  /** 真调度器：到点触发定时任务。测试与不装定时的装配里没有，那时定时任务只登记不触发。 */
  scheduler?: CronScheduler;
  /** 对接层：存储、鉴权、工具端口、模型网关、校验环境都从这里来（见 platform/index.ts）；关闭控制台时要一起关。 */
  platform: Platform;
  /** 给模型看的环境信息（数据源、表、列、枚举、口径）；不给用演示目录（agent/model/context.ts 的 catalogText）。 */
  catalog?: AgentCatalog;
  /** 语义检索（决策 D161）：按用户问题召回相关表/列/指标/术语；不可用回退全量目录。 */
  retrieval?: SemanticRetrievalPort;
  /** 单点登录提供方（决策 D165）：DSP 核心页面框架驱动它；内网注入真实实现。 */
  sso?: SsoProvider;
  /** 鉴权拦截器用的 Cookie 校验提供方（决策 D179）：内网注入真实现，本机认演示令牌；没有时拦截器一律 401。 */
  cookieAuth?: CookieAuthProvider;
  /** 未登录时前端登录跳转页跳转的登录页链接（DSP_LOGIN_URL，决策 D179）；不给时走本机登录页。 */
  loginUrl?: string;
  /** 非内网演示登录开关（DSP_DEMO_LOGIN，决策 D179）：不跳登录页、不走鉴权拦截器，请求按演示管理员处理。 */
  demoLogin?: boolean;
  /** 单点登录回调的 state → 回跳地址（内存保存，进程重启后清空）。 */
  ssoStates: Map<string, string>;
  /** 对话的执行方式：直接调用智能体，或经内核的命令账本（幂等、串行、可取消、重启标记中断）。 */
  dialogue: Dialogue;
  /** 经内核对话时接的内核端口；关闭时断开账本连接。 */
  kernelPort?: KeelPort;
  /** 要经内核对话却没装成时，说明原因（这时退回了直接对话）。 */
  dialogueNote?: string;
  /** 语义平台上定义的当前版本与指纹（见 protocol/caliber.ts 的 DefinitionFingerprints）。给了，详情页的口径巡检才核对平台上的定义；不给只比较版本之间。 */
  definitions?: DefinitionFingerprints;
}

export interface Accounts {
  [id: string]: { token: string; name: string; title: string; roles: string[]; isAdmin: boolean };
}
