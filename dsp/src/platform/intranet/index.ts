/**
 * 内网对接的装配：DSP_PLATFORM=intranet 时由 ../index.ts 调用。只有 platform/index.ts 会导入本文件，
 * 本机运行（local 模式）根本不加载它。
 *
 * 哪一项接没接、该改哪个文件，见本目录各文件的头注释与 ../README.md 的对接进度表。
 * 没接的端口装成“用到即报未对接”，并在 Platform.pending 里列出来，启动时打印。
 *
 * 内网模式没有内存兜底：库（DSP_MYSQL_URL）、产物目录（DSP_ARTIFACT_DIR）不给就起不来——多实例下内存里的东西重启就没了，
 * 与其跑起来再丢数据，不如一开始就说清楚。
 */
import { DspError } from "../../core/errors.ts";
import { join } from "node:path";
import type { PlatformOptions } from "../config.ts";
import { createFileArtifactStore } from "../local/file-artifacts.ts";
import { createOutboxNotifyPort } from "../local/notify.ts";
import { createNodeHttpPort, createOutboundAllowlist } from "../local/http-client.ts";
import { assembleModel } from "../model.ts";
import { cookieAuthFromAuthenticator } from "../auth.ts";
import { createKernelLedger } from "../kernel-store.ts";
import { createMySqlStores } from "../mysql/index.ts";
import type { Platform } from "../types.ts";
import { SESSION_COOKIE } from "../ports.ts";
import type { ToolPorts } from "../ports.ts";
import { AUTH_SPEC, createIntranetAuthenticator, createIntranetSession } from "./auth.ts";
import { createIntranetSsoProvider } from "./sso.ts";
import { createIntranetCache, createIntranetRateLimiter } from "./cache.ts";
import { CREDENTIAL_SPEC, createIntranetCredentialPort } from "./credentials.ts";
import { createIntranetFileParser } from "./files.ts";
import { pendingLabel } from "./not-connected.ts";
import { PERMISSION_SPEC, createIntranetPermissionPort } from "./permission.ts";
import { DATASOURCE_SPEC, QUERY_SPEC, createIntranetDatasourcePort, createIntranetQueryPort } from "./query.ts";
import { createIntranetRenderPort } from "./render.ts";
import { createIntranetSandbox } from "./sandbox.ts";
import { CATALOG_SPEC, ENVIRONMENT_SPEC, RETRIEVAL_SPEC, SEMANTICS_SPEC, createIntranetCatalog, createIntranetCheckEnv, createIntranetRetrievalPort, createIntranetSemanticsPort } from "./semantics.ts";

/** 必须给的选项：缺了直接停，说明给哪一个。 */
function requireOption(value: string | undefined, name: string, what: string): string {
  if (value === undefined || value === "") {
    throw new DspError({ code: "INPUT", message: `内网模式必须给${what}`, hint: `设环境变量 ${name}（见 platform/config.ts 的变量一览）` });
  }
  return value;
}

export async function createIntranetPlatform(options: PlatformOptions): Promise<Platform> {
  const mysqlUrl = requireOption(options.mysqlUrl, "DSP_MYSQL_URL", "协议平台的库");
  const artifactDir = requireOption(options.artifactDir, "DSP_ARTIFACT_DIR", "产物目录（产物落盘，多实例与重启后都在）");
  if (options.compile === undefined) {
    throw new DspError({ code: "INPUT", message: "内网模式必须给编译器", hint: "装配层把 (xml) => compiler.compile(xml) 传进来（PlatformOptions.compile）" });
  }
  const now = options.now ?? ((): Date => new Date());
  const at = (): number => now().getTime();
  const mysql = await createMySqlStores({ url: mysqlUrl, compile: options.compile, env: options.env ?? {}, now: at });
  const outbound = options.outbound === undefined || options.outbound.length === 0 ? undefined : createOutboundAllowlist(options.outbound);
  const model = assembleModel(options);
  const sandbox = createIntranetSandbox();
  const tools: ToolPorts = {
    query: createIntranetQueryPort(),
    permission: createIntranetPermissionPort(),
    semantics: createIntranetSemanticsPort(),
    credentials: createIntranetCredentialPort(),
    sandbox,
    render: createIntranetRenderPort(),
    files: createIntranetFileParser(),
    ...(outbound === undefined ? {} : { http: createNodeHttpPort({ policy: outbound }), outbound }),
    ...(model === undefined ? {} : { llm: model.llm }),
  };
  // 等沙箱自检出结果：装配完成时 isAvailable 就是最终答案
  await sandbox.verification;
  const auth = createIntranetAuthenticator();
  return {
    mode: "intranet",
    storage: { kind: "mysql", version: mysql.version, tables: Object.values(mysql.tables) },
    ports: {
      registryStore: mysql.registryStore,
      monitorStore: mysql.monitorStore,
      cache: createIntranetCache(),
      rateLimiter: createIntranetRateLimiter(at),
      auth,
      artifacts: createFileArtifactStore({ dir: artifactDir, now: at }),
      jobStore: mysql.jobStore,
    },
    // 控制台会话：认人走单点登录（上面的 auth），登录与登出在平台的单点登录里完成
    session: createIntranetSession(auth),
    // 鉴权拦截器（决策 D179）：Cookie 校验走同一个入站鉴权（auth 接好后这里自动认人；没接时一律 401）
    cookieAuth: options.cookieAuth ?? cookieAuthFromAuthenticator(auth, "intranet-sso"),
    sessionCookie: options.sessionCookie ?? SESSION_COOKIE,
    basePath: options.basePath ?? "",
    trustProxy: options.trustProxy ?? false,
    trustedProxies: options.trustedProxies ?? [],
    ...(options.loginUrl === undefined ? {} : { loginUrl: options.loginUrl }),
    ...(options.demoLogin === true ? { demoLogin: true } : {}),
    tools,
    // 通知替身（决策 D140）：发件箱落在产物目录下；平台有自己的通知服务时替换这个端口
    notify: createOutboxNotifyPort({ dir: join(artifactDir, "notify"), now: () => now() }),
    ...(outbound === undefined ? {} : { outbound }),
    ...(model === undefined ? {} : { llm: model.llm, model: model.info }),
    envSource: createIntranetCheckEnv(),
    catalog: createIntranetCatalog(),
    retrieval: createIntranetRetrievalPort(),
    // 单点登录（决策 D165）：未对接的桩一律没配好、不认人；外部 overlay 换真实实现
    sso: createIntranetSsoProvider(),
    kernelStore: createKernelLedger({ url: mysqlUrl, env: options.env ?? {} }),
    scheduleLease: mysql.scheduleLease,
    // 接好一项就从这里去掉一项（文件类渲染与脚本沙箱已内置，不占名额）
    pending: [AUTH_SPEC, QUERY_SPEC, DATASOURCE_SPEC, SEMANTICS_SPEC, ENVIRONMENT_SPEC, CATALOG_SPEC, RETRIEVAL_SPEC, PERMISSION_SPEC, CREDENTIAL_SPEC].map(pendingLabel),
    close: () => mysql.close(),
  };
}
