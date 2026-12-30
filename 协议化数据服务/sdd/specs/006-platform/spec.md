# 规格 006：对接层

协议平台与外部系统（内网的语义管理平台、它的库、它的模型网关）之间的全部接缝收在一个目录里，内网对接只改它，协议平台的实现不动。本机没有内网代码，对接的部分只预留，其余都在本机实现并验证。

## 用户故事与验收条件

### 1. 内网对接的人只改一个目录

作为在内网做对接的开发，我要把协议平台接进语义管理平台，只改 `dsp/src/platform/` 这一个目录。

验收条件：
- 我要改的每个文件都在 `src/platform/` 里，主要是 `src/platform/intranet/`；每个文件头写明这件事对应的平台事实、要做的事。
- 改完 `npm run typecheck && npm test && npm run platform:check`，最后一项证明对接目录以外的文件与发版基线一致。
- 不需要改协议平台的任何实现文件就能换掉：鉴权、只读查询与数据源目录、语义层与校验环境、给模型的环境信息、数据权限、凭据、缓存、限流、沙箱、渲染、文件解析、调度、产物库的位置。

### 2. 本地的继续开发不会与内网的提交冲突

作为在本地开发协议平台的人，我要持续发新版本，内网那边改过的对接文件不被覆盖。

验收条件：
- 本地从不改 `src/platform/intranet/` 里文件的正文；`npm run platform:check -- --intranet` 证明这一点。
- `npm run platform:sync -- <内网目录> --apply` 把新版本复制过去，目标里的 `src/platform/intranet/` 一个字节都不动；本地新增的桩只列出来，由对接的人决定要不要取。
- 同步之后脚本自动在目标目录上跑一遍 `platform:check`。

### 3. 没接的端口用到时说清楚

作为对接的人，我要一项一项地接，没接的那项用到时报的错告诉我改哪个文件。

验收条件：
- `DSP_PLATFORM=intranet` 启动时，终端列出还没接的端口与文件。
- 调到没接的端口时报“未对接：<端口>的 <方法> 还没有接到内网服务”，提示里写 `src/platform/intranet/<文件>` 与要做的事。
- 鉴权没接上时谁都不认（接口 401）；沙箱按不可用处理（带脚本步骤的协议编译期就报）；内网的库里不出现任何演示数据。

### 4. 不接内网也能在本机跑全部功能

验收条件：不设 `DSP_PLATFORM`（或设成 `local`）就是本机的假实现，可选接 MySQL、目录产物库、模型网关、内核账本；`npm run demo` 一条命令起来；全量测试不依赖内网。

### 5. 内核的账本落在平台的库里

验收条件：接了库时对话经 Keel 内核的账本在同一个库里，三张表的名字带部署环境的后缀（与协议平台的表同一个环境），启动时按内核的迁移文件建表（可重复执行，老版本 MySQL 自动降级）；重启之后运行中的命令标成中断、排队中的重新执行。

### 6. 内核的扩展要显式加载、验过签名才登记

验收条件：扩展是加载计划里的一项，声明带来的工具与失败规则；形状不合契约、与固定的签名不符、工具重名都拒绝；门禁的能力集与交给 SDK 的工具定义看到的是同一张表。

## 6.9 内网改动清单合入（2026-12-30，D178）

- 6.9.1 统一配置白名单增加 INTRANET_ENV：DSP_SEMANTIC_BASE_URL、DSP_SEMANTIC_MYSQL_URL、DSP_SEMANTIC_API_KEY、DSP_SEMANTIC_TABLE_PREFIX、DSP_DATASOURCE_AES_KEY、DSP_SSO_COOKIES、DSP_SSO_TOKEN_PARAM、DSP_SSO_USERINFO_PATH、DSP_SSO_LOGIN_PATH、DSP_SSO_PROVIDER、DSP_SSO_BASE_URL、DSP_SSO_CLIENT_ID、DSP_SSO_CLIENT_SECRET、DSP_SSO_REDIRECT_URI（只由 intranet/ 读取）。
- 6.9.2 devDependencies 增加 pg 与 @types/pg（内网 opengauss/postgres 只读查询用；核心不静态引用）。

## 6.10 任务

- [x] 6.10.1 INTRANET_ENV 白名单（D178）
- [x] 6.10.2 pg/@types/pg 依赖（D178）

## 6.11 鉴权拦截器与登录跳转的对接契约（2026-12-30，D179）

- 6.11.1 `platform/auth.ts` 的 CookieAuthProvider 是 Cookie 校验的内网对接接口（实现它或实现入站鉴权端口后用 cookieAuthFromAuthenticator 包一层）。
- 6.11.2 配置白名单增加 AUTH_ENV：DSP_LOGIN_URL、DSP_DEMO_LOGIN。
- 6.11.3 PlatformOptions / Platform 增加 loginUrl、demoLogin、cookieAuth。

## 6.12 任务

- [x] 6.12.1 CookieAuthProvider 契约与两种装配（D179）
- [x] 6.12.2 AUTH_ENV 白名单与选项解析（D179）

## 6.13 模型网关超时配置（2026-12-30，D180）

- 6.13.1 ModelConfig 三项超时：timeoutMs（总时限，默认 180 秒）、connectTimeoutMs（等响应头）、idleTimeoutMs（流空闲）；环境变量 DSP_LLM_TIMEOUT / DSP_LLM_CONNECT_TIMEOUT / DSP_LLM_IDLE_TIMEOUT 或 yml anthropic.timeout / connect-timeout / idle-timeout（认驼峰）。
- 6.13.2 值写时长（30s、3m）或毫秒数，写错抛 ModelConfigError 指明哪一项；客户端每次尝试各自计时，流式每块数据重拨空闲表。

## 6.14 任务

- [x] 6.14.1 三项超时配置解析与客户端计时（D180）
