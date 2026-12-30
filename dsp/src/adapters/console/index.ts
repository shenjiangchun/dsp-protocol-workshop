/**
 * 控制台的装配入口：装运行期（对接层 + 演示数据 + 真编译器）、种演示数据、在 127.0.0.1 上起服务。
 * 对接层（存储、鉴权、工具端口、模型网关、校验环境）一律经 platform/index.ts 的 createPlatform 装配，这里不直接碰任何实现。
 * 本机演示可以接 MySQL 与真调度器；DSP_PLATFORM=intranet 时换成内网对接上的实现，不种演示数据。
 *
 * 起法：const handle = await startConsole();            // 监听 127.0.0.1:8787
 *      浏览器打开 handle.url + "/console/"
 *      await handle.close();
 */
import { createCompiler } from "../compiler.ts";
import { createCronScheduler } from "../cron-scheduler.ts";
import type { FireResult } from "../cron-scheduler.ts";
import { DEMO_PORT } from "../demo.ts";
import { startDemoServer } from "../http-server.ts";
import type { DemoServer, GatewayLike } from "../http-server.ts";
import { createRuntime } from "../runtime.ts";
import type { Runtime } from "../runtime.ts";
import { createRecorder } from "../../monitor/recorder.ts";
import type { CheckEnv } from "../../protocol/rules.ts";
import type { DefinitionFingerprints } from "../../protocol/caliber.ts";
import type { Effect } from "../../protocol/model.ts";
import { createNullScheduler, createPlatform } from "../../platform/index.ts";
import type { LlmPort, Platform, PlatformOptions, SessionPort, StorageInfo } from "../../platform/index.ts";
import { FILES_PREFIX } from "../../gateway/types.ts";
import { CONSOLE_DATASOURCES, consoleEnv, consoleEnumValues, createConsoleToolPorts } from "./demodata.ts";
import { consoleRetrievalPort, consoleSemanticsPort } from "./semantics.ts";
import type { SsoProvider } from "../../platform/sso.ts";
import { createConsoleGateway } from "./router.ts";
import { createOfflineAgent } from "./agent/index.ts";
import { createModelAgent } from "./agent/model/agent.ts";
import { createDirectDialogue, createKernelDialogue, DialogueSession } from "./dialogue.ts";
import type { Dialogue } from "./dialogue.ts";
import { createKeelPort } from "./dialogue-keel.ts";
import type { KeelPort } from "./dialogue-keel.ts";
import { CONSOLE_ACCOUNTS, OWNER, seedConsole, usersOf } from "./seed.ts";
import type { ConsoleAgent, ConsoleState } from "./state.ts";

export type { StorageInfo } from "../../platform/index.ts";

export interface ConsoleOptions {
  now?: () => Date;
  /** 是否种入合成的调用历史；默认是。 */
  history?: boolean;
  /** 对话智能体；不给就是离线规则版，接了模型网关时是模型版。 */
  agent?: ConsoleAgent;
  /** 单点登录提供方（决策 D165）；不给用对接层的（内网桩/外部 overlay 注入）。 */
  sso?: SsoProvider;
  /**
   * 接 MySQL（见 platform/mysql）：服务、版本、审计、调用记录与定时租约存进库，其余端口仍是内存里的假实现。
   * 库里已经有服务时不再种演示数据，重启之后上次做的服务还在。
   */
  mysql?: { url: string; env?: NodeJS.ProcessEnv };
  /**
   * 装真调度器：到点触发定时任务，并每隔几秒对一次账（多节点时别的节点激活、禁用的服务会反映过来）。
   * 不给就是只登记不触发（测试用）；本机演示由 start.ts 打开。
   */
  timing?: { pollMs?: number; onFire?: (result: FireResult) => void };
  /**
   * 出站白名单（地址前缀）：给了就装真实的出站请求端口，协议里的 http 步骤真的发请求；不给时 http 步骤一律被拒。
   * 本机演示登记的是同一个服务上的 /demo-api/。
   */
  outbound?: readonly string[];
  /** 大模型端口（测试里换假的）：给了协议里的 llm 步骤才能编译与运行。 */
  llm?: LlmPort;
  /** 产物库落到这个目录（文件输出、上传的文件入参）；不给在内存里，重启就没了。 */
  artifactDir?: string;
  /**
   * 对接层的装配选项（见 platform/index.ts）：装配方式 local / intranet、模型网关配置、部署环境等。
   * 上面几项（mysql、outbound、artifactDir、llm）是它的显式覆盖，测试与本机演示用；命令行入口把环境变量拼成它传进来。
   */
  platform?: PlatformOptions;
  /**
   * 对话的执行方式：direct（默认）直接调用智能体；kernel 经 Keel 内核的命令账本——同一个请求号重发拿回同一个结果、
   * 同一会话串行、可取消、重启后运行中的命令标成中断。接了 MySQL 时账本也在库里。内核包加载不了时退回 direct 并记在控制台状态里。
   */
  dialogue?: "direct" | "kernel";
  /**
   * 启动时合成多少天的调用历史（监控页的演示数据）。默认 7 天；走查 30 天、90 天两档时给 30 或 90。
   * 天数越多启动越慢（接 MySQL 时要逐条写库），所以不默认给长。环境变量 DSP_HISTORY_DAYS 也可以给，给 npm run demo 用。
   */
  historyDays?: number;
  /**
   * 语义平台上定义的当前版本与指纹（见 protocol/caliber.ts 的 DefinitionFingerprints）。给了，服务详情的口径巡检
   * 才会核对平台上的定义变没变；不给时面板写明只比较版本之间。
   */
  definitions?: DefinitionFingerprints;
}

export interface ConsoleHandle {
  state: ConsoleState;
  runtime: Runtime;
  gateway: GatewayLike;
  server: DemoServer;
  /** http://127.0.0.1:端口 */
  url: string;
  storage: StorageInfo;
  close(): Promise<void>;
}

const fakeUsers = (accounts: typeof CONSOLE_ACCOUNTS): PlatformOptions["users"] =>
  Object.fromEntries(Object.entries(accounts).map(([id, account]) => [id, { token: account.token, roles: [...account.roles], isAdmin: account.isAdmin }]));

/** 装一个带演示数据的控制台运行期，不起服务。测试与 startConsole 共用。 */
export async function createConsoleState(options: ConsoleOptions = {}): Promise<ConsoleState> {
  const now = options.now ?? ((): Date => new Date());
  // 对接层接库时要从库里读版本记录并重新编译，而编译器要等对接层给出校验环境才建得起来：用一个闭包把编译器晚一点交出去
  let compiler: ReturnType<typeof createCompiler>;
  const intranet = options.platform?.mode === "intranet";
  const platform = await createPlatform({
    ...(options.platform ?? {}),
    env: options.mysql?.env ?? options.platform?.env,
    // 本机演示的账号给内存鉴权用；内网走单点登录，不用它们
    users: intranet ? undefined : fakeUsers(CONSOLE_ACCOUNTS),
    // 显式给出的几项覆盖对接层选项里的同名项
    ...(options.mysql === undefined ? {} : { mysqlUrl: options.mysql.url }),
    ...(options.outbound === undefined ? {} : { outbound: options.outbound }),
    ...(options.artifactDir === undefined ? {} : { artifactDir: options.artifactDir }),
    compile: (xml) => compiler.compile(xml),
  });
  // 出站白名单与大模型可用性要进校验环境：编译期就按同一份名单判断 http 步骤的地址放不放行
  const outbound = platform.outbound;
  const llm = platform.llm ?? options.llm;
  const sandboxOk = platform.tools.sandbox?.isAvailable("javascript") ?? false;
  const decorate = (env: CheckEnv): CheckEnv => ({
    ...env,
    // 白名单的清单也交给环境信息：对话智能体据此知道 http 步骤能访问哪些地址
    ...(outbound === undefined ? {} : { outboundAllow: (url: URL, effect: Effect) => outbound.check(url, effect).allowed, outboundPrefixes: outbound.entries() }),
    ...(llm === undefined ? {} : { llmAvailable: true }),
    // 沙箱有没有通过隔离自检，编译期按它判断 script 步骤放不放行
    sandboxVerified: env.sandboxVerified && sandboxOk,
    // 大模型线路是否登记为可承接秘密级（决策 D33）
    ...(platform.model?.secretsOk === true ? { llmSecretOk: true } : {}),
  });
  // 校验环境：本机是演示目录；内网由对接层给，每次编译取一次（平台目录变了不用重启）
  const source = platform.envSource;
  const resolveEnv = async (): Promise<CheckEnv> => decorate(await (source === undefined ? consoleEnv() : typeof source === "function" ? source() : source));
  compiler = createCompiler(resolveEnv);
  const env = await resolveEnv();
  // 枚举入参的取值：对接层给了用它的（内网由语义平台的维度给）；本机演示用演示维度，枚举入参照样校验取值。内网没对接上时只校验格式
  const enumValues = platform.enumValues ?? (intranet ? undefined : consoleEnumValues());
  const { registryStore, monitorStore, cache, rateLimiter, auth, artifacts } = platform.ports;
  // 非内网演示登录开关（决策 D179）：不跳登录页、不走鉴权拦截器——没带 Cookie 的请求按演示管理员（alice）处理；
  // 带了有效登录 Cookie 时照旧认 Cookie 上的人（演示账号还能切）
  const demoLogin = platform.demoLogin === true;
  const demoAccount = usersOf(CONSOLE_ACCOUNTS).find((entry) => entry.isAdmin) ?? { id: "alice", name: "李敏", title: "", isAdmin: true, roles: [] };
  const demoCaller = { id: demoAccount.id, roles: [...demoAccount.roles], isAdmin: demoAccount.isAdmin, credentials: {} };
  const demoUser = { id: demoAccount.id, name: demoAccount.name, roles: [...demoAccount.roles], isAdmin: demoAccount.isAdmin };
  const session: SessionPort = demoLogin
    ? { ...platform.session, currentUser: async (input) => (await platform.session.currentUser(input)) ?? demoUser }
    : platform.session;
  const authPort = demoLogin
    ? { authenticate: async (input: { scheme: string; headers: Record<string, string>; cookies: Record<string, string> }) => (await auth.authenticate(input)) ?? demoCaller }
    : auth;
  // 真调度器要在运行期之前建好（运行期的注册表往它的端口里登记任务），而对账又要读运行期：两头都用闭包接
  let runtime: Runtime;
  const scheduler = options.timing === undefined ? undefined : createCronScheduler({
    // 多节点的租约跟着存储走：内存租约只能管住一个进程
    lease: platform.scheduleLease,
    pollMs: options.timing.pollMs,
    onFire: options.timing.onFire,
    reconcile: () => (runtime === undefined ? Promise.resolve() : runtime.syncSchedule()),
  });
  runtime = createRuntime({
    ports: {
      registryStore,
      monitorStore,
      cache,
      rateLimiter,
      auth: authPort,
      artifacts,
      jobStore: platform.ports.jobStore,
      scheduler: scheduler ?? platform.ports.scheduler ?? createNullScheduler(),
      recorder: createRecorder({ store: monitorStore, now }),
      // 演示数据源上的查询与放行的权限；对接层给了同名端口时以它为准。
      // 语义目录：本机演示用演示数据源的精确目录，内网用对接层的实现（platform.tools.semantics 覆盖它）
      tools: { ...createConsoleToolPorts(now), ...(intranet ? {} : { semantics: consoleSemanticsPort() }), ...platform.tools, ...(options.llm === undefined ? {} : { llm: options.llm }) },
    },
    compiler,
    policy: { anonymousAllowed: false, sandboxVerified: sandboxOk },
    now,
    ...(enumValues === undefined ? {} : { enumValues }),
    // 下载链接带宿主前缀（宿主契约 DSP_BASE_PATH）；空串时与默认相对路径一样
    basePath: platform.basePath,
    toolsOptions: { textRender: { fileUrl: (ref) => `${platform.basePath}${FILES_PREFIX}${encodeURIComponent(ref.handle)}` } },
  });
  const dialogueParts = await dialogueOf(options, platform);
  const state: ConsoleState = {
    runtime,
    compiler,
    env,
    now,
    agent: options.agent ?? (platform.model === undefined
      ? createOfflineAgent()
      : createModelAgent({ client: platform.model.client, model: platform.model.model, style: platform.model.style })),
    // 内网上没有演示账号：页面从平台的单点登录进来
    users: intranet ? [] : usersOf(CONSOLE_ACCOUNTS),
    // 显示名目录：内网对接层能提供时用它（服务作者/操作人显示中文名），本机用演示账号表
    ...(platform.userNames !== undefined ? { userNames: platform.userNames } : {}),
    // 控制台会话与宿主契约：演示账号或平台单点登录（platform 层实现）；Cookie 名、前缀、反代信任都从对接层来
    session,
    cookieName: platform.sessionCookie,
    basePath: platform.basePath,
    trustProxy: platform.trustProxy,
    trustedProxies: platform.trustedProxies,
    // 鉴权拦截器（决策 D179）：Cookie 校验提供方、登录跳转页链接、演示登录开关
    cookieAuth: platform.cookieAuth,
    ...(platform.loginUrl === undefined ? {} : { loginUrl: platform.loginUrl }),
    ...(demoLogin ? { demoLogin: true } : {}),
    templates: new Map(),
    conversations: [],
    // 单点登录（决策 D165）：提供方与回调 state 表；内网注入真实实现后页面框架直接可用
    sso: options.sso ?? platform.sso,
    ssoStates: new Map(),
    seedMods: new Map(),
    notes: new Map(),
    sandboxVerified: sandboxOk,
    startedAt: now().toISOString(),
    seededHistory: false,
    storage: platform.storage.kind,
    platform,
    dialogue: dialogueParts.dialogue,
  };
  state.scheduler = scheduler;
  state.kernelPort = dialogueParts.kernelPort;
  state.dialogueNote = dialogueParts.note;
  const definitions = options.definitions ?? platform.definitions;
  if (definitions !== undefined) state.definitions = definitions;
  if (platform.catalog !== undefined) state.catalog = platform.catalog;
  // 语义检索（决策 D161）：内网用对接层的适配（没接上时 available=false，核心自动回退全量目录）；本机用演示检索
  state.retrieval = platform.retrieval ?? (intranet ? undefined : consoleRetrievalPort());
  // 演示数据只种在本机：内网的库里不放编造的服务与调用记录
  if (!intranet) await seedConsole(state, { history: options.history, now: now(), days: options.historyDays });
  // 种子服务就位后对账异步任务：上次没跑完的纯读任务重跑，含写操作的标中断（决策 D132）
  await runtime.gateway.recoverJobs();
  return state;
}

/** 装对话的执行方式。 */
async function dialogueOf(options: ConsoleOptions, platform: Platform): Promise<{ dialogue: Dialogue; kernelPort?: KeelPort; note?: string }> {
  if (options.dialogue !== "kernel") return { dialogue: createDirectDialogue() };
  // 会话按登录人分：同一个人的话一句一句执行，不同人互不等待
  const sessions = new Map<string, DialogueSession>();
  const sessionOf = (sessionId: string): DialogueSession => {
    let session = sessions.get(sessionId);
    if (session === undefined) {
      session = new DialogueSession();
      sessions.set(sessionId, session);
    }
    return session;
  };
  try {
    const port = await createKeelPort({
      ledger: platform.kernelStore,
      resolveSession: async (sessionId) => sessionOf(sessionId),
    });
    return { dialogue: createKernelDialogue({ port, sessionOf }), kernelPort: port };
  } catch (err) {
    // 装不上内核就退回直接对话，原因留给启动时打印
    return { dialogue: createDirectDialogue(), note: `对话内核没有装成，退回直接对话：${err instanceof Error ? err.message : String(err)}` };
  }
}

/** 起本机控制台：只在 127.0.0.1 上监听，端口默认 8787。 */
export async function startConsole(options: ConsoleOptions & { port?: number } = {}): Promise<ConsoleHandle> {
  const state = await createConsoleState(options);
  const gateway = createConsoleGateway(state);
  const server = await startDemoServer(gateway, options.port ?? DEMO_PORT, { basePath: state.platform.basePath });
  const storage: StorageInfo = state.platform.storage;
  // 演示数据种完再开始计时：已有的定时任务由第一次对账登记上
  await state.scheduler?.start();
  return {
    state, runtime: state.runtime, gateway, server, url: server.url, storage,
    close: async () => {
      state.scheduler?.stop();
      await server.close();
      await state.kernelPort?.close();
      await state.platform.close();
    },
  };
}

export { OWNER, CONSOLE_ACCOUNTS, CONSOLE_DATASOURCES };
