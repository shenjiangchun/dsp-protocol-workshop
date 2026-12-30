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
 *            可选 DSP_LLM_PROTOCOL、DSP_LLM_FALLBACK_MODEL、DSP_LLM_TIMEOUT、DSP_LLM_CONNECT_TIMEOUT、DSP_LLM_IDLE_TIMEOUT。
 *            读取规则在 model-gateway/config.ts
 *
 *   统一配置读取（决策 D157）：启动时按优先级拼一份环境——进程环境变量 > 平台配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 代码默认值。
 *     DSP_ENV_FILE=<路径>         指定要读的 .env 文件（相对路径按启动目录解析）；默认读仓库根的 .env（dsp/ 的上一级）
 *     DSP_ENV_FILE_REQUIRED=1     文件不存在时直接启动失败；默认不存在就跳过
 *     DSP_CONFIG_PROVIDER=<名>    配置中心扩展实现的标识（registerConfigProvider 登记的名字）；不配就不启用。
 *                                 配置中心不可用或没登记时按优先级回退，启动日志说明「已回退」，不打印任何值。
 *   只读白名单键：PLATFORM_ENV + 模型网关 MODEL_ENV + SSO_ENV + INTRANET_ENV（内网对接层自己的键）+ AUTH_ENV（登录跳转与演示登录）
 *   + 上面三个文件开关；外层 .env 里其它项目的键一概不读。
 *
 * 密钥与数据库口令只读进内存：不落盘、不打印、不进基线文件。
 */
import { readFileSync } from "node:fs";
import type { ModelConfigInput } from "./model-gateway/config.ts";
import { MODEL_ENV } from "./model-gateway/config.ts";
import type { FakeUsers } from "./local/memory-ports.ts";
import type { PlanCompiler } from "./mysql/registry-store.ts";
import type { FallbackInfo } from "./ports.ts";
import { configProviderFactories } from "./config-provider.ts";
import type { CookieAuthProvider } from "./auth.ts";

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
  envFile: "DSP_ENV_FILE",
  envFileRequired: "DSP_ENV_FILE_REQUIRED",
  configProvider: "DSP_CONFIG_PROVIDER",
} as const;

/** 华为 SSO 的配置键（决策 D159）：SSO 提供方（外部 overlay）读它们；DSP 核心不写华为域名与 W3 参数。 */
export const SSO_ENV = {
  authorizeUrl: "DSP_SSO_AUTHORIZE_URL",
  logoutUrl: "DSP_SSO_LOGOUT_URL",
  devLogin: "DSP_SSO_DEV_LOGIN",
} as const;

/** 内网对接层自己的配置键（语义平台、数据源解密、SSO Cookie 细节）：只由 intranet/ 读取，这里负责放行（决策 D178）。 */
export const INTRANET_ENV = {
  semanticBaseUrl: "DSP_SEMANTIC_BASE_URL",
  semanticMysqlUrl: "DSP_SEMANTIC_MYSQL_URL",
  semanticApiKey: "DSP_SEMANTIC_API_KEY",
  semanticTablePrefix: "DSP_SEMANTIC_TABLE_PREFIX",
  datasourceAesKey: "DSP_DATASOURCE_AES_KEY",
  ssoCookies: "DSP_SSO_COOKIES",
  ssoTokenParam: "DSP_SSO_TOKEN_PARAM",
  ssoUserinfoPath: "DSP_SSO_USERINFO_PATH",
  ssoLoginPath: "DSP_SSO_LOGIN_PATH",
  ssoProvider: "DSP_SSO_PROVIDER",
  ssoBaseUrl: "DSP_SSO_BASE_URL",
  ssoClientId: "DSP_SSO_CLIENT_ID",
  ssoClientSecret: "DSP_SSO_CLIENT_SECRET",
  ssoRedirectUri: "DSP_SSO_REDIRECT_URI",
} as const;

/** 登录跳转与演示登录（决策 D179）：未登录时前端登录跳转页跳转的登录页链接；非内网演示登录开关（跳过登录跳转与鉴权拦截器）。 */
export const AUTH_ENV = {
  loginUrl: "DSP_LOGIN_URL",
  demoLogin: "DSP_DEMO_LOGIN",
} as const;

/** 允许从外层 .env / 配置中心读进来的键：平台键 + 模型网关键 + SSO 键 + 内网对接层的键 + 登录跳转/演示登录键。白名单外的键一概不读。 */
export function configWhitelist(): readonly string[] {
  return [...Object.values(PLATFORM_ENV), ...Object.values(MODEL_ENV), ...Object.values(SSO_ENV), ...Object.values(INTRANET_ENV), ...Object.values(AUTH_ENV)];
}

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
  /** 未登录时前端登录跳转页要跳的登录页链接（决策 D179，DSP_LOGIN_URL）：可含 {back} 占位符，换成回跳地址的 URL 编码。 */
  loginUrl?: string;
  /** 非内网演示登录开关（决策 D179，DSP_DEMO_LOGIN）：不跳登录页、不走鉴权拦截器，请求按演示管理员处理。 */
  demoLogin?: boolean;
  /** 鉴权拦截器用的 Cookie 校验提供方（决策 D179）：内网 overlay 可以直接注入；不给时本机用演示令牌、内网用入站鉴权的实现。 */
  cookieAuth?: CookieAuthProvider;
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
export function platformOptionsFromEnv(env: NodeJS.ProcessEnv): PlatformCli {  const mode = oneOf(text(env[PLATFORM_ENV.mode]), PLATFORM_ENV.mode, ["local", "intranet"], "local");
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
  // 登录跳转页链接与演示登录开关（决策 D179）
  const loginUrl = text(env[AUTH_ENV.loginUrl]);
  if (loginUrl !== undefined) platform.loginUrl = loginUrl;
  const demoLogin = (text(env[AUTH_ENV.demoLogin]) ?? "").toLowerCase();
  if (demoLogin !== "") platform.demoLogin = ["1", "true", "yes"].includes(demoLogin);
  const historyDays = positive(text(env[PLATFORM_ENV.historyDays]), PLATFORM_ENV.historyDays);
  return {
    platform,
    dialogue: oneOf(text(env[PLATFORM_ENV.dialogue]), PLATFORM_ENV.dialogue, ["direct", "kernel"], "direct"),
    ...(historyDays === undefined ? {} : { historyDays }),
  };
}

// ───────────── 统一配置读取（决策 D157）：外层 .env + 配置中心 + 优先级 ─────────────

/** 解析一份 .env 的文本：KEY=VALUE 一行一个，# 注释；值两侧的引号去掉；不展开变量。 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (key === "" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[key] = value;
  }
  return out;
}

/** 默认的外层 .env：dsp 包的上一级（仓库根）的 .env。 */
export function defaultEnvFile(): URL {
  return new URL("../../../.env", import.meta.url);
}

/** 读一份 .env 文件；不存在返回 undefined。路径可以是绝对路径、相对路径或 URL。 */
function readEnvFile(at: string | URL): Record<string, string> | undefined {
  const cwd = process.cwd().replace(/\\/g, "/");
  const path = typeof at === "string" && !/^[a-zA-Z]:[/\\]/.test(at) && !at.startsWith("/") ? new URL(at, `file://${cwd}/`).pathname : typeof at === "string" ? at : at.pathname;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  return parseEnvFile(text);
}

/** 启动配置的说明（打印在启动横幅上）：只描述来源与条目数，不带任何值。 */
export interface ConfigNote {
  sources: string[];
  fallback?: string;
  file?: string;
}

/** 只保留白名单里的键：外层 .env 里其它项目的键一概不读进进程。 */
function whitelistOnly(env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = configWhitelist();
  const out: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (value !== undefined && value.trim() !== "") out[key] = value;
  }
  return out;
}

/**
 * 启动时拼一份环境（决策 D157）：进程环境变量 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 代码默认值。
 * 只有白名单键进结果；配置中心没登记/不可用时回退并在说明里写明。密钥只进内存，说明不打印值。
 */
export async function loadPlatformCli(processEnv: NodeJS.ProcessEnv): Promise<{ cli: PlatformCli; note: ConfigNote }> {
  const note: ConfigNote = { sources: [] };
  const explicit = text(processEnv[PLATFORM_ENV.envFile]);
  const required = ["1", "true", "yes"].includes((text(processEnv[PLATFORM_ENV.envFileRequired]) ?? "").toLowerCase());
  const deployEnv = text(processEnv[PLATFORM_ENV.deployEnv]);

  // 1) 外层 .env：显式路径优先；默认仓库根；有 DEPLOY_ENV 时同目录的 .env.<DEPLOY_ENV> 盖在上面
  const baseAt = explicit === undefined ? defaultEnvFile() : explicit;
  const base = readEnvFile(baseAt);
  if (base === undefined) {
    if (required) throw new RangeError(`环境变量 ${PLATFORM_ENV.envFile} 指定的配置文件不存在：${baseAt}`);
    if (explicit === undefined) note.sources.push("没有外层 .env，只认环境变量");
    else note.sources.push(`指定的 .env 不存在（${baseAt}），只认环境变量`);
  } else {
    note.file = typeof baseAt === "string" ? baseAt : baseAt.pathname;
    note.sources.push("外层 .env");
  }
  let fileEnv: Record<string, string> = base ?? {};
  if (deployEnv !== undefined && /^[a-z0-9_-]{1,16}$/i.test(deployEnv)) {
    const overlayAt = typeof baseAt === "string" ? `${baseAt}.${deployEnv}` : new URL(`${baseAt.pathname}.${deployEnv}`, baseAt);
    const overlay = readEnvFile(overlayAt);
    if (overlay !== undefined) {
      fileEnv = { ...fileEnv, ...overlay };
      note.sources.push(`.env.${deployEnv}`);
    }
  }

  // 2) 配置中心（决策 D158）：DSP_CONFIG_PROVIDER 指向 registerConfigProvider 登记的实现；没登记或出错就回退
  let providerValues: Record<string, string | undefined> = {};
  const providerName = text(processEnv[PLATFORM_ENV.configProvider]);
  if (providerName !== undefined) {
    const factory = configProviderFactories().get(providerName);
    if (factory === undefined) {
      note.fallback = `配置中心「${providerName}」没有登记实现，已回退到 .env 与环境变量`;
    } else {
      try {
        const provider = await factory(processEnv);
        providerValues = (await provider.load(configWhitelist())) ?? {};
        note.sources.push(`配置中心（${provider.name}）`);
      } catch {
        note.fallback = `配置中心「${providerName}」不可用，已回退到 .env 与环境变量`;
      }
    }
  }

  // 3) 分层：文件 < 配置中心 < 进程环境变量；然后按白名单收口
  const layered: Record<string, string | undefined> = { ...fileEnv, ...providerValues, ...whitelistOnly(processEnv) };
  const merged: NodeJS.ProcessEnv = {};
  for (const key of configWhitelist()) {
    const value = layered[key];
    if (value !== undefined) merged[key] = value;
  }
  return { cli: platformOptionsFromEnv(merged), note };
}
