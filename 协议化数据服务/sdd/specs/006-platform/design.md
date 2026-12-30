# 设计 006：对接层

## 目录

`dsp/src/platform/`：

| 文件 | 职责 |
| --- | --- |
| `ports.ts` | 端口契约。只有类型与两个“令牌怎么出示”的约定（`SESSION_COOKIE`、`presentedToken`）。协议平台的实现唯一直接引用的文件 |
| `types.ts` | 装配结果 `Platform` 的形状 |
| `config.ts` | 对接层认的全部环境变量（文件头有一览）、`PlatformOptions`、`platformOptionsFromEnv` |
| `index.ts` | `createPlatform` 与全部实现的再导出。协议平台的装配代码只认它 |
| `model.ts` | 模型网关的装配（两种模式共用）：配置 → 客户端 → llm 步骤用的端口 → 给智能体的说明 |
| `kernel-store.ts` | 内核账本的库：地址、表名后缀、连接（`KernelLedger`） |
| `local/` | 本机的假实现（`memory-ports.ts`）、文件解析、产物目录、Node 出站请求 |
| `mysql/` | 协议平台的库：建表、注册表、调用记录与审计、定时租约、连接池 |
| `model-gateway/` | 平台模型网关的客户端：三种线路、主备切换、配置读取 |
| `intranet/` | 内网对接桩：`auth`、`query`、`semantics`、`permission`、`credentials`、`cache`、`sandbox`、`render`、`files`、`not-connected`、`index` |

内核包（`harness`）同样收口在 `harness/src/platform/`：审计、失败规则、模型网关、MCP 桥接、MySQL 账本存储与建表。

## 接口

```ts
const platform = await createPlatform({ mode, env, now, compile, users, mysqlUrl, artifactDir, outbound, modelConfig, llmStyle, onModelFallback });
// platform.mode / storage / ports / tools / outbound / llm / model / envSource / catalog / enumValues / definitions
//          / kernelStore / scheduleLease / pending / close()
```

- `ports`：运行期要的存储、缓存、限流、鉴权、产物库（可选调度器）。装配层再加自己的记录器、调度器与工具端口。
- `tools`：工具端口里由对接层提供的（查询、权限、出站、大模型、文件解析、渲染、沙箱、凭据）。装配层与自己的工具端口合并时，这里的同名项优先。
- `envSource`：校验环境（数据源目录、已登记的表与列、凭据引用、渲染目标）。本机不给，控制台用演示目录；内网给一个每次编译取一次的函数。
- `catalog`：给模型看的环境信息文本。`enumValues`：枚举维度的取值。`definitions`：语义平台定义的当前版本与指纹（口径巡检）。
- `pending`：对接上但还没实现的端口，启动时打印。

`KernelLedger`：`{ suffix, url, open() }`，`open()` 给出内核存储要的连接池、执行语句的方法与关闭函数；内核绑定（`adapters/console/dialogue-keel.ts`）拿到后调内核的 `ensureKeelTables` 建表，再交给 `MySqlCommandStore`。dsp 对内核包只有动态加载，不静态依赖。

内核扩展宿主（`harness/src/load/extensions.ts`）：`Extension { id, version, tools?, failureRules? }`；`verifyExtension` 查形状；`extensionSignature` 对声明算哈希；`loadExtensions(entries, registry)` 按加载计划发现，固定的签名不符就拒绝；`ExtensionRegistry` 并出一张工具表与合并的失败规则。

## 数据结构

- `platform-baseline.json`（包根目录）：`{ format: 1, core: { 路径: "sha256:…" }, intranet: { … } }`。文本先统一换行符再算哈希，Windows 与 Linux 记出的结果一样；排除 `node_modules`、`.git`、`dist`、`var`、`out`、基线自己，以及 `verify/` 下跑验证脚本时生成的结果、截图与文本输出（每跑一次都会重写，内网重跑验证不该被判成改了实现）。
- 未对接的端口是一个 Proxy：读任何方法名都得到一个抛 `DspError`（TOOL）的函数；`then`、`toJSON` 等返回 undefined，被 await 或被序列化时不炸。

## 错误处理

- 配置写错（`DSP_PLATFORM`、`DSP_DIALOGUE`、`DSP_LLM_STYLE`、`DSP_HISTORY_DAYS` 的值不合法）：启动时报 `RangeError`，不悄悄退回默认值。
- 内网模式缺库、缺产物目录、缺编译器：`DspError`（INPUT），说明缺哪一个、该设哪个环境变量。
- 模型配置读不全：`ModelConfigError`，命令行入口停下来报原因，不退回离线版。
- 账本连不上库：`DspError`（INTERNAL），控制台退回直接对话并记下原因。

## 测试策略

- 边界写成会失败的测试（`test/architecture.test.ts` 6 项）：依赖方向；协议平台的实现只引用 `ports.ts`，直接用 `platform/index.ts` 里实现的只有四个装配入口文件；内网目录只被 `platform/index.ts` 引用；协议平台的实现不读环境变量；文件行数；不执行任意代码。
- `test/platform.test.ts` 13 项：环境变量清单、本机模式与内网模式的装配、未对接端口的桩、基线/校验/同步（在临时目录上）。接库的 3 项没有 `DSP_MYSQL_URL` 时跳过。
- `test/console-assembly.test.ts`：整装之后的接线（产物库进了工具端口）。
- 内核：`test/extensions.test.ts` 12 项、`test/mysql-store.test.ts`（契约，接库才跑）。
- 接库的测试按文件分开跑：几个文件并行写同一组表会互相等锁。

## 取舍

- **内网模式没有内存兜底**：多实例下内存里的东西重启就没了，与其跑起来再丢数据，不如缺配置就起不来。
- **桩不在启动时抛错**：可以一项一项接、接好一项验一项；但鉴权没接上时宁可谁都进不来。
- **不静态依赖内核包**：dsp 的运行期保持零运行期依赖，内核是同级目录的包，按路径动态加载；账本的库由对接层给，绑定只负责把连接交给内核。
- **签名只覆盖声明**：改实现不改声明时签名不变，否则每次内部重构都要更新加载计划；声明变了（多了有副作用的工具）必须重新确认。
- **基线是内容哈希而不是 git**：本地工作区不是 git 仓库，内网走什么版本管理也不确定；哈希与换行符无关，两边记出的结果一样。


## 对接契约修订（2026-12-28，决策 D142–D152）

内网评估报告与外网修复包之后的契约全集（细节在 `dsp/src/platform/README.md` 的「宿主契约」与「对接缺陷修订」两节）：

- `DataPermissionPort.authorizeSql`（auth_sql 语义；放行必带语句；`DatasourceInfo.requiresSqlRewrite` 时禁止回退 check）。
- `SemanticsPort` 精确目录：`listTables / listColumns / enumValues / definitionsFingerprint`（禁止模糊检索充数）。
- `QueryResult.truncated`（源侧截断事实）；`DatasourceInfo.maxRows`（数据源行数上限）。
- 控制台会话 `SessionPort`（`platform/session.ts`，与 ports.ts 同级契约文件）：本机演示账号与内网单点登录（含 `SsoProvider`）是同一种东西的两个实现。
- 宿主契约环境变量：`DSP_SESSION_COOKIE`、`DSP_BASE_PATH`（下载/交付地址、路由、上传读取、会话 Cookie 的 Path 全带它）、`DSP_TRUSTED_PROXIES`（CIDR 清单，只对可信来源采信转发头、放开 MCP 回环检查；`DSP_TRUST_PROXY=1` 兼容保留）。
- 会话 Cookie：Path 跟宿主前缀、HTTPS 带 Secure；非只读控制台接口带 Origin 时校验与 Host 同源（跨站拒绝）。
- 迁移：`npm run ddl` → `migrations/dsp_tables.sql`（_prod/_uat）；内核三张表在 harness 的 `migrations/keel_command_store.sql`；进平台时放平台 `DB_scripts` 建表流程。

## 完成情况（补充，2026-12-28 晚）

`test/architecture.test.ts` 6 项（白名单含 `platform/session.ts`）、`test/platform.test.ts` 13 项、`test/integration-contract.test.ts` 22 项；全量 dsp 2022 项 0 失败；基线 329+11 双方向一致；宿主契约 13 项真实实例实测全过。内网侧另有 `SsoProvider` 与 `/console/api/sso/*` 三个入口（内网实现，随 sync 合并）。

## 6.4 内网改动清单合入设计（2026-12-30，D178）

config.ts 增 `INTRANET_ENV` 常量并把 `Object.values(INTRANET_ENV)` 并入 `configWhitelist()`；文件头注释同步为「PLATFORM_ENV + MODEL_ENV + SSO_ENV + INTRANET_ENV」。package.json 的 devDependencies 加 `"pg": "^8.23.1"` 与 `"@types/pg": "^8.23.1"`（package-lock 同步）。核心代码不静态 import pg（intranet/query.ts 动态 import）。

## 6.5 鉴权拦截器与登录跳转设计（2026-12-30，D179）

- `platform/auth.ts`（与 ports.ts 同级的新契约文件，架构测试白名单加 AUTH）：`AuthCheckInput`、`CookieAuthProvider`（authenticate → Caller | null）、`cookieAuthFromAuthenticator(authenticator, name)`。
- config.ts：`AUTH_ENV = { loginUrl: "DSP_LOGIN_URL", demoLogin: "DSP_DEMO_LOGIN" }`；configWhitelist 加 Object.values(AUTH_ENV)；PlatformOptions 加 loginUrl/demoLogin/cookieAuth（含 CookieAuthProvider 的 import type）；platformOptionsFromEnv 解析 DSP_LOGIN_URL、DSP_DEMO_LOGIN（1/true/yes）。
- Platform（types.ts）加 cookieAuth?/loginUrl?/demoLogin?；createLocalPlatform：`cookieAuth: options.cookieAuth ?? cookieAuthFromAuthenticator(base.authenticator, "demo")` + loginUrl/demoLogin；createIntranetPlatform：`cookieAuth: options.cookieAuth ?? cookieAuthFromAuthenticator(auth, "intranet-sso")` + loginUrl/demoLogin。
