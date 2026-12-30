/**
 * 对接层的装配入口：按环境挑实现，装成运行期要的端口。协议平台的实现（装配层、控制台、命令行入口）只认这一个文件，
 * 契约只认 ports.ts。内网对接时改本目录里的实现；怎么换、怎么验、提交怎么隔离，见本目录的 README.md。
 *
 *   local（默认）  本机的假实现：内存存储、按令牌认人的鉴权、内存限流与缓存、内存或目录的产物库（local/）。
 *                 给了库地址就换成 MySQL 存储（mysql/），给了模型配置就接模型网关（model-gateway/）。
 *   intranet       内网对接：用 intranet/ 里对接上的实现。没接的端口用到即报“未对接”，并在 pending 里列出来。
 *
 * 本文件再导出对接层的全部实现，给测试、评测与脚本直接用；协议平台的实现不要绕过它去碰单个实现文件
 * （test/architecture.test.ts 守着这一条）。
 */
import { DspError } from "../core/errors.ts";
import { join } from "node:path";
import { assembleModel } from "./model.ts";
import { cookieAuthFromAuthenticator } from "./auth.ts";
import { platformOptionsFromEnv } from "./config.ts";
import type { DialogueMode, LlmStyle, PlatformCli, PlatformMode, PlatformOptions } from "./config.ts";
import { createIntranetPlatform } from "./intranet/index.ts";
import { createFileArtifactStore } from "./local/file-artifacts.ts";
import { createLocalFileParser } from "./local/file-input.ts";
import { createOutboxNotifyPort } from "./local/notify.ts";
import { createLocalRenderPort } from "./local/render/port.ts";
import { createLocalSandbox } from "./local/sandbox/sandbox.ts";
import { createNodeHttpPort, createOutboundAllowlist } from "./local/http-client.ts";
import { createFakeRuntimePorts, DEMO_USERS, SESSION_COOKIE } from "./local/memory-ports.ts";
import { createMySqlStores } from "./mysql/index.ts";
import { createKernelLedger } from "./kernel-store.ts";
import type { Platform, PlatformPorts, StorageInfo } from "./types.ts";
import type { ToolPorts } from "./ports.ts";

export { PLATFORM_ENV, AUTH_ENV, platformOptionsFromEnv } from "./config.ts";
export { SSO_ENV, configWhitelist, defaultEnvFile, loadPlatformCli, parseEnvFile } from "./config.ts";
export type { DialogueMode, LlmStyle, PlatformCli, PlatformMode, PlatformOptions, ConfigNote } from "./config.ts";
export { configProviderFactories, registerConfigProvider } from "./config-provider.ts";
export type { ConfigProvider, ConfigProviderFactory } from "./config-provider.ts";
export type { SsoLoginResult, SsoProvider, SessionCallbackInput } from "./sso.ts";
export { createIntranetSsoProvider, ssoDevLoginEnabled } from "./intranet/sso.ts";
export type { AuthCheckInput, CookieAuthProvider } from "./auth.ts";
export { cookieAuthFromAuthenticator } from "./auth.ts";
export type { AgentCatalog, Platform, PlatformModel, PlatformPorts, StorageInfo } from "./types.ts";

// 端口契约与两处“怎么出示令牌”的约定
export {
  SESSION_COOKIE,
  presentedToken,
} from "./ports.ts";
export type {
  ArtifactStore, Authenticator, CachePort, ChatMessage, ColumnMeta, CompleteRequest, CompleteResult, CredentialPort, DataPermissionPort,
  DatasourceInfo, DatasourcePort, Dialect, DownloadLink, DownloadLinks, Effect, FallbackInfo, FileParseRequest, FileParserPort, HttpMethod, HttpPort, LlmPort, LlmRequest,
  LlmResult, MessagesClient, ModelErrorKind, ModelGatewayFailure, OutboundPolicy, OutboundRequest, OutboundResponse, PermissionDecision,
  PermissionRequest, PortContext, PutArtifact, QueryPort, QueryRequest, QueryResult, RateDecision, RateLimiter, RegisteredTable, RenderPort, RenderRequest,
  RenderOutput, ResolvedCredential, SandboxPort, ScheduledJob, ScheduleLease, SchedulerPort, SemanticsPort,
  SheetSpec, SqlRewriteDecision, SqlRewriteRequest, TableMeta, ToolPorts,
} from "./ports.ts";
export type { SessionLoginInput, SessionPort, SessionUser } from "./session.ts";
export type { RetrievalItem, RetrievalKind, RetrievalRequest, RetrievalResult, SemanticRetrievalPort } from "./retrieval.ts";

// 本机的假实现、文件解析、产物目录、出站请求
export type { FakeRuntimePorts, FakeRuntimePortsOptions, FakeUser, FakeUsers } from "./local/memory-ports.ts";
export {
  createAuthenticator,
  createFakeRuntimePorts,
  createMemoryArtifactStore,
  createMemoryCache,
  createMemoryJobStore,
  createMemoryScheduleLease,
  createNullScheduler,
  createStaticAuthenticator,
  createTokenBucketRateLimiter,
} from "./local/memory-ports.ts";
export { decodeText, createLocalFileParser, isDate, parseDelimited, parseFile } from "./local/file-input.ts";
export { createOutboxNotifyPort } from "./local/notify.ts";
export { createLocalRenderPort, LOCAL_RENDER_TARGETS } from "./local/render/port.ts";
export { createLocalSandbox, wrapScript } from "./local/sandbox/sandbox.ts";
export { createFileArtifactStore } from "./local/file-artifacts.ts";
export type { FileArtifactStore, FileArtifactStoreOptions } from "./local/file-artifacts.ts";
export type { NodeHttpPort, NodeHttpPortOptions, OutboundAllowlist } from "./local/http-client.ts";
export { createNodeHttpPort, createOutboundAllowlist } from "./local/http-client.ts";

// 模型网关客户端（三种线路、主备切换）与配置读取
export type { MessagesClientOptions, ModelProtocol } from "./model-gateway/types.ts";
export { MODEL_PROTOCOLS, ModelGatewayError } from "./model-gateway/types.ts";
export { createMessagesClient, gatewayEndpoint } from "./model-gateway/client.ts";
export type { ModelConfig, ModelConfigInput } from "./model-gateway/config.ts";
export { ModelConfigError, resolveModelConfig } from "./model-gateway/config.ts";
export type { GatewayLlmPortOptions, LlmRoute } from "./model-gateway/llm-port.ts";
export { createGatewayLlmPort } from "./model-gateway/llm-port.ts";

// MySQL 存储（注册表、调用记录、审计、定时租约）
export type { DspTables, MySqlStores, MySqlStoresOptions, PlanCompiler } from "./mysql/index.ts";
export { createMySqlStores, dspDdl, dspTableNames, supportsFractionalSeconds, tableSuffix } from "./mysql/index.ts";
export { createMySqlScheduleLease } from "./mysql/lease-store.ts";
export { createKernelLedger } from "./kernel-store.ts";
export type { KernelLedger, KernelLedgerOptions, LedgerConnection, LedgerRows } from "./kernel-store.ts";

/** local：本机的假实现，可选 MySQL 存储与目录产物库。 */
async function createLocalPlatform(options: PlatformOptions): Promise<Platform> {
  const now = options.now ?? ((): Date => new Date());
  const cookieName = options.sessionCookie ?? SESSION_COOKIE;
  const base = createFakeRuntimePorts({ users: options.users ?? DEMO_USERS, now, cookieName });
  let mysql: Awaited<ReturnType<typeof createMySqlStores>> | undefined;
  if (options.mysqlUrl !== undefined) {
    if (options.compile === undefined) {
      throw new DspError({ code: "INPUT", message: "接了库就必须给编译器", hint: "装配层把 (xml) => compiler.compile(xml) 传进来（PlatformOptions.compile）" });
    }
    mysql = await createMySqlStores({ url: options.mysqlUrl, compile: options.compile, env: options.env ?? {}, now: () => now().getTime() });
  }
  const outbound = options.outbound === undefined || options.outbound.length === 0 ? undefined : createOutboundAllowlist(options.outbound);
  const model = assembleModel(options);
  // 通知发件箱替身（决策 D140）：DSP_NOTIFY_DIR 或产物目录下的 notify/；都没给就不接通知端口
  const notifyDir = options.notifyDir ?? (options.artifactDir === undefined ? undefined : join(options.artifactDir, "notify"));
  const notify = notifyDir === undefined ? undefined : createOutboxNotifyPort({ dir: notifyDir, now: () => now() });
  // 脚本沙箱：内置实现，创建时跑隔离自检，通过前 isAvailable 一直为 false
  const sandbox = createLocalSandbox();
  const tools: ToolPorts = {
    // 文件入参：本机解析器认 CSV、TSV、JSON 与纯文本
    files: createLocalFileParser(),
    // 文件类渲染：内置渲染器（xlsx、docx、pptx、pdf、parquet、svg、png）
    render: createLocalRenderPort(),
    // 脚本沙箱（javascript）：worker + vm，隔离自检通过才可用
    sandbox,
    ...(outbound === undefined ? {} : { http: createNodeHttpPort({ policy: outbound }), outbound }),
    ...(model === undefined ? {} : { llm: model.llm }),
  };
  // 等自检出结果：装配完成时 isAvailable 就是最终答案，运行期不用再猜
  await sandbox.verification;
  const storage: StorageInfo = mysql === undefined ? { kind: "memory" } : { kind: "mysql", version: mysql.version, tables: Object.values(mysql.tables) };
  const ports: PlatformPorts = {
    registryStore: mysql?.registryStore ?? base.registryStore,
    monitorStore: mysql?.monitorStore ?? base.monitorStore,
    cache: base.cache,
    rateLimiter: base.rateLimiter,
    auth: base.authenticator,
    artifacts: options.artifactDir === undefined ? base.artifacts : createFileArtifactStore({ dir: options.artifactDir, now: () => now().getTime() }),
    jobStore: mysql?.jobStore ?? base.jobStore,
  };
  return {
    mode: "local",
    storage,
    ports,
    // 控制台会话：演示账号（按令牌认人、按账号名登录）；内网是单点登录实现
    session: base.session,
    // 鉴权拦截器（决策 D179）：本机认演示令牌；登录跳转页链接与演示登录开关从选项来
    cookieAuth: options.cookieAuth ?? cookieAuthFromAuthenticator(base.authenticator, "demo"),
    sessionCookie: cookieName,
    basePath: options.basePath ?? "",
    trustProxy: options.trustProxy ?? false,
    trustedProxies: options.trustedProxies ?? [],
    ...(options.loginUrl === undefined ? {} : { loginUrl: options.loginUrl }),
    ...(options.demoLogin === true ? { demoLogin: true } : {}),
    tools,
    ...(notify === undefined ? {} : { notify }),
    ...(outbound === undefined ? {} : { outbound }),
    ...(model === undefined ? {} : { llm: model.llm, model: model.info }),
    ...(mysql === undefined || options.mysqlUrl === undefined
      ? {}
      : { kernelStore: createKernelLedger({ url: options.mysqlUrl, env: options.env ?? {} }), scheduleLease: mysql.scheduleLease }),
    pending: [],
    close: async () => {
      await mysql?.close();
    },
  };
}

/**
 * 装配对接层。协议平台的装配代码只调它：
 *
 *     const platform = await createPlatform({ mysqlUrl, compile: (xml) => compiler.compile(xml), modelConfig, outbound });
 *     // 然后把 platform.ports、platform.tools、platform.outbound、platform.llm 交给 createRuntime
 *     await platform.close();
 *
 * 不读环境变量：选项全部显式给（命令行入口用 platformOptionsFromEnv 从环境变量拼）。
 */
export async function createPlatform(options: PlatformOptions = {}): Promise<Platform> {
  const mode: PlatformMode = options.mode ?? "local";
  if (mode === "intranet") return createIntranetPlatform(options);
  return createLocalPlatform(options);
}
