# 对接层（src/platform/）

协议平台与外部系统之间的**全部**接缝都在这一个目录里：端口契约、本机的假实现、MySQL 存储、模型网关客户端、内网对接桩、装配入口。
内网对接时**只改这个目录**，协议平台的实现（协议内核、引擎、注册表、网关、监控、装配层、控制台）一行不动；
两个环境的提交各改各的文件，永远不相交。`test/architecture.test.ts` 与 `npm run platform:check` 把这条边界守成可验证的，而不是靠约定的。

对接缺陷修订（评估报告 P0-1..P0-6，决策 D142–D147）之后，契约按平台实际接口补齐，见文末「宿主契约」与「对接缺陷修订」两节。

## 目录结构

| 位置 | 放什么 | 内网要不要改 |
| --- | --- | --- |
| `ports.ts` | 端口契约：协议平台的实现唯一直接引用的文件。只有类型与两个“令牌怎么出示”的约定（`SESSION_COOKIE`、`presentedToken`） | **不改**。契约变更只做向后兼容增量（决策 D146），破坏性变更升版本并同步基线，回本地加 |
| `session.ts` | 控制台会话契约（`SessionPort`）：与 `ports.ts` 同级的契约文件，协议平台的实现同样直接引用 | **不改** |
| `auth.ts` | 鉴权拦截器契约（`CookieAuthProvider`，决策 D179）：通用能力全部接口按 Cookie 认人的内网对接 interface（`cookieAuthFromAuthenticator` 把入站鉴权端口包成提供方） | **不改** |
| `types.ts` | 装配结果 `Platform` 的形状 | **不改** |
| `config.ts` | 对接层认的全部环境变量（变量一览在文件头）与环境变量 → 装配选项 | 一般不改；要加变量就在这里加 |
| `index.ts` | 装配入口 `createPlatform`，再导出全部实现。协议平台的装配代码只认它 | 只在“多了一类要装配的东西”时改 |
| `model.ts` | 模型网关的装配（两种模式共用） | 不改 |
| `model-check.ts` | 模型网关连通性自检（`npm run model:check`） | 不改 |
| `local/` | 本机的假实现：内存存储与鉴权、控制台演示会话、文件解析（CSV/TSV/JSON/文本）、产物目录、Node 出站请求 | 不改 |
| `mysql/` | 协议平台的库：建表、注册表、调用记录与审计、定时租约。表名按平台约定 `data_agent_dsp_*_<prod\|uat\|dev>` | 库账号、表名约定有出入时改这里 |
| `model-gateway/` | 平台模型网关的客户端：三种线路、主备切换、配置读取 | 网关鉴权头、别名映射有出入时改这里 |
| **`intranet/`** | **内网对接桩**：鉴权与会话、只读查询、语义层、数据权限、凭据、缓存限流、沙箱、渲染、文件解析，每个文件头写明平台事实与要做的事 | **主要改这里** |

## 两边的规则

**内网侧（对接的人）**

1. 只改 `src/platform/`，优先只改 `src/platform/intranet/` 里文件的正文与签名实现，不改文件名与导出的函数名（`platform/index.ts` 按名字取它们）；契约（`ports.ts`、`session.ts`）加了新方法时，把桩的对应方法补上。
2. 不改 `ports.ts`、`session.ts`、`types.ts`，不改 `src/platform/` 以外的任何文件。需要新能力（新端口、新字段）时回到本地版本里加（只做向后兼容增量，决策 D146），发新版过来。
3. 配置走环境变量（见 `config.ts` 的变量一览）或不入库的本机文件，不把地址、口令写进代码。
4. 每次改完跑 `npm run typecheck && npm test && npm run platform:check`。

**本地侧（开发协议平台的人）**

1. `src/platform/intranet/` 里文件的正文是内网的领地；契约变更（ports.ts / session.ts）牵连到桩的签名与接法文档时，本地只更新签名与说明文字，不做对接实现（本次 D142–D147 就是这样），改完重记基线。
2. 其余随便改；发版前跑 `npm run platform:baseline` 重新记录基线，把基线文件一起带走。

## 提交怎么隔离

两边改的文件集合不相交，所以合并、变基都不会冲突：

```
本地提交：src/core、src/protocol、src/engine、src/registry、src/gateway、src/monitor、src/tools、src/adapters、test、console、scripts、
          src/platform/{ports,types,config,index,model}.ts、src/platform/{local,mysql,model-gateway}/、platform-baseline.json
内网提交：src/platform/intranet/*（以及确有需要时的 src/platform/ 其余文件）
```

把本地的新版本带到内网，用同步脚本，不要整包覆盖：

```
npm run platform:sync -- <内网的代码目录>             # 只打印计划：复制哪些、哪些没变、保留哪些
npm run platform:sync -- <内网的代码目录> --apply    # 执行；目标里的 src/platform/intranet/ 一个字节都不动
```

同步完脚本自动在目标目录上跑一遍校验。走 git 的话等价做法是：内网分支只提交 `src/platform/intranet/`，本地分支从不提交这个目录，两边定期合并。

## 自检

| 命令 | 谁用 | 查什么 |
| --- | --- | --- |
| `npm run platform:baseline` | 本地，发版前 | 记录基线 `platform-baseline.json`：对接目录以外每个文件、内网对接目录每个文件的内容哈希（换行符无关）。不含依赖、运行产物，也不含 `verify/` 下跑验证脚本时生成的结果与截图——内网重跑验证不会被 `platform:check` 判成改了实现 |
| `npm run platform:check` | 内网，每次改完 | 对接目录以外的文件与基线逐一比对：改了、少了、多了都列出来；有差别退出码 1 |
| `npm run platform:check -- --intranet` | 本地，提交前 | 内网对接目录与基线比对：证明本地提交没碰它 |
| `npm test` 里的 `test/architecture.test.ts` | 两边 | 依赖方向；协议平台的实现只引用 `platform/ports.ts`、`platform/session.ts` 与装配入口；内网目录只被 `platform/index.ts` 引用；协议平台的实现不读环境变量 |
| `npm run model:check -- <yml>` | 两边 | 模型网关连通性：两句最短的话，报状态、时延、token 用量 |

## 宿主契约（决策 D145）

控制台会话、路径前缀与反代信任全部经环境变量配置（`config.ts` 文件头有变量一览）：

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `DSP_SESSION_COOKIE` | `dsp_session` | 会话 Cookie 名。平台反代透传哪个单点登录 Cookie 就设哪个；演示登录与接口鉴权都用它 |
| `DSP_BASE_PATH` | 空 | 挂在前缀后面的路径前缀（nginx 共享域名时给 `/dsp` 这类）。所有路由（页面、接口、MCP、下载链接）都带它；空串表示整路径透传 |
| `DSP_TRUSTED_PROXIES` | 空 | 可信反向代理的来源清单（IP/CIDR 逗号分隔）：只对清单里的对端采信转发头（X-Forwarded-Proto）、放开 MCP 回环检查 |
| `DSP_ENV_FILE` | 仓库根 .env | 指定要读的 .env 文件（相对路径按启动目录解析）；显式路径优先（决策 D157） |
| `DSP_ENV_FILE_REQUIRED` | 不给 | `1` 时 .env 不存在直接启动失败；默认不存在就跳过 |
| `DSP_CONFIG_PROVIDER` | 不给 | 配置中心扩展实现的标识（registerConfigProvider 登记的名字）；不配就不启用（决策 D158） |
| `DSP_TRUST_PROXY` | 不给 | 兼容保留：`1` 等价于信任内网私有段与回环；新部署请用 `DSP_TRUSTED_PROXIES` 显式列来源 |

控制台会话走 `SessionPort`（`session.ts`）：`currentUser` 认人，`login` / `logout` 可选。本机实现是演示账号（`local/memory-ports.ts` 的 `createFakeSession`，按令牌认人、按账号名登录）；内网实现是单点登录（`intranet/auth.ts` 的 `createIntranetSession` 与 `SsoProvider`，只认 Cookie，登录与登出在平台的单点登录里完成）。控制台页面与接口只认端口，演示账号与单点登录是同一种东西的两个实现。会话 Cookie：Path 跟宿主前缀（默认 `/`）、HTTPS（含可信反代声明的 X-Forwarded-Proto）带 Secure；控制台非只读接口带 Origin 时校验与 Host 同源，跨站拒绝（`adapters/console/session.ts`）。

鉴权拦截器与登录跳转（决策 D179）：通用能力的全部接口（控制台接口、`/v1`、MCP、文件与任务入口）先过 `adapters/console/auth-guard.ts` 的鉴权拦截器——按请求带来的 Cookie 调 `CookieAuthProvider`（`auth.ts`）认人，认不出 401；认出的调用者经 `GatewayRequest.authCaller` 供下游复用。内网实现 `CookieAuthProvider`（或实现入站鉴权 `Authenticator` 后用 `cookieAuthFromAuthenticator` 包一层）即可接上；本机用演示令牌。未登录时前端跳到登录跳转页 `#/login-redirect`，按配置的登录页链接 `DSP_LOGIN_URL`（可含 `{back}` 占位符）跳转；非内网演示登录开关 `DSP_DEMO_LOGIN=1`：不跳登录页、不走鉴权拦截器，请求按演示管理员处理。

## 对接缺陷修订（评估报告 P0-1..P0-6，决策 D142–D147）

内网评估报告指出「只改 intranet 目录」的边界被高估。对照源码逐项核实后的结论与本地的修订：

| 报告项 | 核实 | 修订 |
| --- | --- | --- |
| P0-1 数据权限要 SQL 重写 | **契约缺口，已补**：`DataPermissionPort.authorizeSql`（平台 `check_and_rewrite` 的 auth_sql 语义）。sql 工具渲染后先走它，用重写语句执行；没实现才回退表级 `check` | `ports.ts`、`tools/sql.ts`、`intranet/permission.ts` 接法文档、`test/integration-contract.test.ts` |
| P0-2 精确语义目录 | **契约缺口，已补**：`SemanticsPort.listTables / listColumns / enumValues / definitionsFingerprint`（确定性目录，禁止模糊检索充数）；本机演示实现见 `adapters/console/semantics.ts` | 同上 |
| P0-3 查询截断标记 | **契约缺口，已补**：`QueryResult.truncated`。适配器给了就以它为准；没给（旧适配器）保留多取一行与平台上限的保守判断 | `ports.ts`、`tools/sql.ts`、`intranet/query.ts` 接法文档 |
| P0-4 宿主形态与 HTTP/Console/Session/MCP | **契约缺口，已补**：`SessionPort` + 宿主契约环境变量（见上节）。部署形态按评估报告建议的 A（独立 Node 服务 + nginx 反代 SSO 透传）设计 | `session.ts`、`config.ts`、console 装配与路由 |
| P0-5 DDL / 迁移归属 | **DSP 侧已就绪**：`npm run ddl` 生成 `migrations/dsp_tables.sql`（`_prod` / `_uat` 两套，`DEPLOY_ENV` 决定后缀）；内核三张表在 harness 的 `migrations/keel_command_store.sql`。进平台时把两份迁移文件放平台 `DB_scripts` 的建表流程（`db:scripts:check` 按平台规范核），不要让应用在正式环境跑 `db:migrate` | 文档（本节） |
| P0-6 产物下载代理 | **已实现**：`GET /dsp/files/{handle}` 先鉴权（未登录 401），再按 `ArtifactStore.links` 的登记查时效与归属（过期 404、非拥有者且非管理员 403），最后流式读出；登记跨重启 | 文档（本节） |

平台侧缺口（评估报告第 5 节 PG-1..PG-15：精确目录 REST、`queryReadOnly` 截断标记、`auth_sql` 入口暴露、全局限流、运行期密钥等）是**平台环境的前置条件**，不在本包，对接时逐项落实。

## 对接顺序与进度

| 顺序 | 端口 | 文件 | 现状 | 平台事实（资料编号见技术方案） |
| --- | --- | --- | --- | --- |
| 1 | 库 | `mysql/` | **已实现**：建表、注册表、调用记录与审计、定时租约；MySQL 5.5 到 8.0 都验过 | G：MySQL + mysql2，表名按 `DEPLOY_ENV`，ULID 主键，`DATETIME(3)`，`deleted_at` |
| 2 | 模型网关 | `model-gateway/` | **已实现**：三种线路、主备切换；对着真实网关验过连通 | B：Anthropic Messages 默认 / OpenAI Chat / OpenAI Responses，别名 opus、sonnet、haiku |
| 3 | 校验环境 + 语义层 + 给模型的环境信息 | `intranet/semantics.ts` | 未对接（**契约已修订**：`SemanticsPort` 精确目录四方法 + 定义指纹，禁止用 MCP 模糊检索充数；平台要有精确目录 REST 或只读直查语义库，评估报告 PG-1） | D：术语、指标、表、字段定义；没有外键表（可连接边在 `ukf_edge_t`）；指标两态；改口径是原地更新 |
| 4 | 入站鉴权 | `intranet/auth.ts` | 未对接（现在一律不认；会话端口已就绪：`createIntranetSession` 认人走单点登录 Cookie） | C：没有租户，主体是 userId + roles + isAdmin，单点登录 Cookie 透传 |
| 5 | 只读查询 + 数据源目录 | `intranet/query.ts` | 未对接（**契约已修订**：`QueryResult.truncated`——源静默压到一万行又拿不到多出的一行时置 true，拿不准就当截断；平台侧给 `queryReadOnly` 补截断标记后照搬） | E：只能经 `dataSourceService.queryReadOnly`，一万行 / 六十秒上限，静默截断，以数据源账号执行 |
| 6 | 数据权限 | `intranet/permission.ts` | 未对接（**契约已修订**：`authorizeSql` 接平台 `check_and_rewrite` 的 `auth_sql`（行级/维度重写），`check` 做表级兜底） | D：只有列密级（内部公开 / 秘密 / 机密），没有脱敏；鉴权是 SQL 重写不是表级判定 |
| 7 | 凭据 | `intranet/credentials.ts` | 未对接 | C：调用者透传的 Cookie |
| 8 | 脚本沙箱 | `intranet/sandbox.ts` | 已内置（worker + vm 空白上下文，启动自检全过才可用；平台有自己的沙箱服务时替换） | S：平台沙箱的隔离强度对接时按实际确认 |
| 9 | 文件类渲染 | `intranet/render.ts` | 已内置（纯 TS 实现 xlsx/docx/pptx/pdf/parquet/svg/png；平台有自己的渲染服务时替换） | 资料里没有现成入口 |
| — | 缓存、限流 | `intranet/cache.ts` | 临时实现：不缓存、单实例限流 | 资料里没有共享缓存与全局限流的入口；多实例部署前限流一定要换 |
| — | 文件解析 | `intranet/files.ts` | 用本机解析器（CSV、TSV、JSON、文本） | 平台有 Excel 等格式的解析器时换掉 |
| — | 产物库（文件内容与下载链接的登记） | `intranet/index.ts` 装配 `local/file-artifacts.ts` | 用本机的目录实现：内容按哈希存目录；谁拿到过哪个文件、到什么时候（`ArtifactStore.links`）也记在目录里，重启之后下载链接照常有效 | 换成平台的对象存储时 `links` 要一起实现；不给它登记只在进程内存里，重启后旧的下载链接失效（文件本身仍在） |

接好一项：把 `intranet/index.ts` 里对应的工厂换成真实现，并从 `pending` 列表里去掉它。启动时终端会打印还没接的端口。

## 已知限制

- 控制台的登录页（选演示账号）是本机演示的。内网上页面从平台的单点登录进来：控制台会话走 `SessionPort`（`session.ts`），内网实现只认平台 Cookie（`intranet/auth.ts` 的 `createIntranetSession`）；页面怎么跳转、SSO 怎么发 Cookie 属于平台宿主，不在本包。
- 内网模式没有内存兜底：`DSP_MYSQL_URL`、`DSP_ARTIFACT_DIR` 不给就起不来；演示数据不会种进内网的库。
- 几项平台事实没在环境里确认（E5 `queryReadOnly` 是否支持绑定参数、S1 沙箱隔离强度、F3 生产 MCP 鉴权），桩里按最保守的方式处理，对接时以实际为准。
- 脚本沙箱与文件类渲染已经内置（本机与内网默认同一个实现）：含脚本的版本在沙箱自检通过后照常编译、调试与激活（须第二人）；文件类渲染目标直接可用。平台有自己的沙箱 / 渲染服务时替换对应的端口即可。异步任务（Prefer: respond-async）的任务存储接在 MySQL 第六张表 data_agent_dsp_job；通知端口默认用发件箱替身（DSP_NOTIFY_DIR 或产物目录 notify/）。
- 网关是明文 HTTP、内网模式的缓存与限流是临时实现、llm 每日配额是进程内计数：这些在验证报告里都如实列出，多实例部署前要换。


统一配置读取（决策 D157）：启动时按「进程环境变量 > 平台配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 代码默认值」分层；只读白名单键（平台键 + 模型网关键 + SSO 键 + 三个文件开关），外层 .env 里其它项目的键一概不读；密钥只进内存，启动说明只写来源与条目、不回显值。配置中心扩展接口在 `config-provider.ts`（ConfigProvider + registerConfigProvider），核心不引入任何配置中心 SDK；SSO 契约在 `intranet/sso.ts`（SsoProvider + SSO_ENV 三键：DSP_SSO_AUTHORIZE_URL / DSP_SSO_LOGOUT_URL / DSP_SSO_DEV_LOGIN），华为 W3 的实现由外部 overlay 提供。
