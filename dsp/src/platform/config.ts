/**
 * 对接层认的全部环境变量。只有这里与命令行入口读环境变量；协议平台的实现（装配层、控制台、领域代码）只收显式的选项，
 * 所以内网与本机的差别全部落在 src/platform/ 这一个目录里。
 *
 *   DSP_PLATFORM=intranet        用 intranet/ 里对接上的实现；不给或 local 用本机的假实现
 *   DEPLOY_ENV=prod|uat          平台的部署环境，决定表名后缀（data_agent_dsp_*_prod / _uat；其它值按开发 _dev）
 *   DSP_MYSQL_URL=mysql://…      协议平台的库（服务、版本、调用记录、审计、定时租约）；不给走内存
 *   DSP_ARTIFACT_DIR=./var/…     产物库落盘的目录；不给放内存
 *   DSP_OUTBOUND=前缀,前缀       出站白名单（地址前缀，逗号分隔）；不给时 http 步骤一律被拒
 *   DSP_DIALOGUE=kernel          对话经 Keel 内核的命令账本（幂等、串行、可取消）
 *   DSP_HISTORY_DAYS=30          启动时合成多少天的调用历史（本机演示用，1 到 90）
 *   DSP_LLM_STYLE=sql            让模型版智能体手写 <sql>（评测的对照组）；默认 query
 *   DSP_SESSION_COOKIE=dsp_session  会话 Cookie 名（宿主契约）：平台的反代透传哪个 Cookie 就设哪个；默认 dsp_session
 *   DSP_BASE_PATH=/dsp           挂在前缀后面的路径前缀（宿主契约）：nginx 共享域名时给；默认空（整路径透传不用给）
 *   DSP_TRUST_PROXY=1            在可信反向代理之后（宿主契约）：MCP 入口放开「Host 必须是回环」的检查；默认不给
 *   DSP_TRUSTED_PROXIES=10.0.0.0/8,127.0.0.1  可信反向代理的来源清单（CIDR 逗号分隔）：只对清单里的来源采信转发头（X-Forwarded-Proto）
 *                                与放开 MCP 回环检查；设了它就不用 DSP_TRUST_PROXY（后者按信任内网私有段处理，仅作兼容保留）
 *   模型网关：DSP_LLM_CONFIG=<yml 路径>，或 DSP_LLM_BASE_URL / DSP_LLM_API_KEY / DSP_LLM_MODEL 三项；
 *            可选 DSP_LLM_PROTOCOL、DSP_LLM_FALLBACK_MODEL。读取规则在 model-gateway/config.ts
 *
 * 密钥与数据库口令只读进内存：不落盘、不打印、不进基线文件。
 */
import type { ModelConfigInput } from "./model-gateway/config.ts";
import { MODEL_ENV } from "./model-gateway/config.ts";
import type { FakeUsers } from "./local/memory-ports.ts";
import type { PlanCompiler } from "./mysql/registry-store.ts";
import type { FallbackInfo } from "./ports.ts";

/** 装配方式：local 是本机的假实现，intranet 是内网对接上的实现。 */
export type PlatformMode = "local" | "intranet";

/** 模型版智能体写 sql 步骤的方式：query 用 <query> 声明；sql 手写 <sql>，只作评测的对照组。 */
export type LlmStyle = "query" | "sql";

/** 对话的执行方式。 */
export type DialogueMode = "direct" | "kernel";

export const PLATFORM_ENV = {
  mode: "DSP_PLATFORM",
  deployEnv: "DEPLOY_ENV",
  mysqlUrl: "DSP_MYSQL_URL",
  artifactDir: "DSP_ARTIFACT_DIR",
  notifyDir: "DSP_NOTIFY_DIR",
  outbound: "DSP_OUTBOUND",
  dialogue: "DSP_DIALOGUE",
  historyDays: "DSP_HISTORY_DAYS",
  llmStyle: "DSP_LLM_STYLE",
  sessionCookie: "DSP_SESSION_COOKIE",
  basePath: "DSP_BASE_PATH",
  trustProxy: "DSP_TRUST_PROXY",
  trustedProxies: "DSP_TRUSTED_PROXIES",
} as const;

/**
 * 装配选项：全部显式给，不在这里读环境变量。库代码（startConsole 等）直接收它；
 * 命令行入口先用 platformOptionsFromEnv 从环境变量拼出来。
 */
export interface PlatformOptions {
  /** 装配方式，默认 local。 */
  mode?: PlatformMode;
  /** 只用来读 DEPLOY_ENV（表名后缀）；不给按开发环境。 */
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  /** 从库里读出版本记录时重新编译协议。接了库就必须给。 */
  compile?: PlanCompiler;
  /** local 的内存鉴权按令牌认人：可以登录的账号。默认只有一个管理员 demo。 */
  users?: FakeUsers;
  /** 协议平台的库：mysql://user:pass@host:port/db。不要写进代码或日志。 */
  mysqlUrl?: string;
  /** 产物库落盘的目录；不给放内存。 */
  artifactDir?: string;
  /** 通知发件箱的目录（决策 D140）：不给时落在产物目录下的 notify/，产物目录也没给就不接通知端口。 */
  notifyDir?: string;
  /** 出站白名单（地址前缀）。 */
  outbound?: readonly string[];
  /** 模型网关的配置来源（见 model-gateway/config.ts）；不给就是没接模型。 */
  modelConfig?: ModelConfigInput;
  /** 模型版智能体让不让手写 <sql>；默认 query。 */
  llmStyle?: LlmStyle;
  /** 会话 Cookie 名（宿主契约 DSP_SESSION_COOKIE）；默认 dsp_session。 */
  sessionCookie?: string;
  /** 挂在前缀后面的路径前缀（宿主契约 DSP_BASE_PATH）；默认空。 */
  basePath?: string;
  /** 在可信反向代理之后（宿主契约 DSP_TRUST_PROXY）；默认不是。兼容保留：等价于信任内网私有段。 */
  trustProxy?: boolean;
  /** 可信反向代理的来源清单（宿主契约 DSP_TRUSTED_PROXIES）：IP 或 CIDR；只对这些来源采信转发头。 */
  trustedProxies?: string[];
  /** 真的切到备用模型时回调：只有失败种类、状态码与模型名。 */
  onModelFallback?: (info: FallbackInfo) => void;
}

/** 命令行入口从环境变量得到的东西：装配选项，加两项只属于本机演示的开关。 */
export interface PlatformCli {
  platform: PlatformOptions;
  dialogue: DialogueMode;
  historyDays?: number;
}

const text = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** 三选一的环境变量：没给就是默认值；给了不认识的值直接报错，不悄悄退回默认值。 */
function oneOf<T extends string>(raw: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (raw === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(raw)) throw new RangeError(`环境变量 ${name} 只能是 ${allowed.join("、")}，收到「${raw}」`);
  return raw as T;
}

/** 正整数；给了却不是正整数就报错。 */
function positive(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new RangeError(`环境变量 ${name} 必须是正整数，收到「${raw}」`);
  return Number(raw);
}

/** 模型网关那几个变量单独挑出来：装配选项里只带这几项，不把整个环境变量表传下去。 */
function modelEnv(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return Object.fromEntries(Object.values(MODEL_ENV).map((name) => [name, env[name]]));
}

/** 环境变量 → 命令行入口要的选项。只认 PLATFORM_ENV 与模型网关的变量，其余一概不看。 */
export function platformOptionsFromEnv(env: NodeJS.ProcessEnv): PlatformCli {
  const mode = oneOf(text(env[PLATFORM_ENV.mode]), PLATFORM_ENV.mode, ["local", "intranet"], "local");
  const mysqlUrl = text(env[PLATFORM_ENV.mysqlUrl]);
  const artifactDir = text(env[PLATFORM_ENV.artifactDir]);
  const notifyDir = text(env[PLATFORM_ENV.notifyDir]);
  const outbound = text(env[PLATFORM_ENV.outbound]);
  const modelConfig: ModelConfigInput = { env: modelEnv(env) };
  const platform: PlatformOptions = {
    mode,
    env,
    ...(mysqlUrl === undefined ? {} : { mysqlUrl }),
    ...(artifactDir === undefined ? {} : { artifactDir }),
    ...(notifyDir === undefined ? {} : { notifyDir }),
    ...(outbound === undefined ? {} : { outbound: outbound.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "") }),
    modelConfig,
  };
  const style = oneOf(text(env[PLATFORM_ENV.llmStyle]), PLATFORM_ENV.llmStyle, ["query", "sql"], "query");
  if (style !== "query") platform.llmStyle = style;
  const sessionCookie = text(env[PLATFORM_ENV.sessionCookie]) ?? "dsp_session";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionCookie)) throw new RangeError(`环境变量 ${PLATFORM_ENV.sessionCookie} 只能是字母、数字、下划线与连字符（最长 64），收到「${sessionCookie}」`);
  platform.sessionCookie = sessionCookie;
  const basePath = text(env[PLATFORM_ENV.basePath]) ?? "";
  if (basePath !== "" && (!basePath.startsWith("/") || basePath.endsWith("/") || basePath.includes("//"))) {
    throw new RangeError(`环境变量 ${PLATFORM_ENV.basePath} 要以 / 开头、不以 / 结尾、不含空段，收到「${basePath}」`);
  }
  if (basePath !== "") platform.basePath = basePath;
  const trustProxy = (text(env[PLATFORM_ENV.trustProxy]) ?? "").toLowerCase();
  if (trustProxy !== "") platform.trustProxy = ["1", "true", "yes"].includes(trustProxy);
  const trustedProxies = (text(env[PLATFORM_ENV.trustedProxies]) ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (trustedProxies.length > 0) platform.trustedProxies = trustedProxies;
  // 兼容保留：DSP_TRUST_PROXY=1 等价于信任内网私有段与回环（新的部署请用 DSP_TRUSTED_PROXIES 显式列来源）
  if (platform.trustProxy === true && platform.trustedProxies === undefined) {
    platform.trustedProxies = ["127.0.0.0/8", "::1", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
  }
  const historyDays = positive(text(env[PLATFORM_ENV.historyDays]), PLATFORM_ENV.historyDays);
  return {
    platform,
    dialogue: oneOf(text(env[PLATFORM_ENV.dialogue]), PLATFORM_ENV.dialogue, ["direct", "kernel"], "direct"),
    ...(historyDays === undefined ? {} : { historyDays }),
  };
}
