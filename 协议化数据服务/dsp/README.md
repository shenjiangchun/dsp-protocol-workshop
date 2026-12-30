# dsp：协议化数据服务运行期

把一段协议 XML（DSP 2.0）校验、编译成计划，注册成服务，再经接口、MCP、定时、调试四个入口执行。TypeScript，零运行期依赖，Node 22.19 以上（开发与测试用 Node 24，直接跑 `.ts`）。

包里还带一个能本机启动的控制台“协议工坊”：页面、页面接口与 MCP 入口在同一个进程里，页面直接驱动真实的编译、调试、激活、调用与监控。给它一份模型网关的配置，对话里的智能体就换成真实模型：一句话需求进来，模型写协议，编译器与试运行把关。怎么启动见下面的“协议工坊控制台”。

设计文档见上一级的 `协议设计/`、`sdd/`（规格、任务、决策）与 `协议化数据服务_技术方案_V2.1.docx`。

## 开发命令

```bash
npm install            # 只装 typescript、@types/node 与 mysql2（接库才加载）
npm run typecheck      # 服务端与页面两套 tsconfig，都是 tsc --noEmit
npm test               # node --test "test/*.test.ts"，2108 项（接库才跑的 3 项没有 DSP_MYSQL_URL 时跳过）
npm run test:console   # 只跑控制台的接口与页面测试
npm run test:mysql     # 接库的存储契约（要设 DSP_MYSQL_URL）
npm run test:platform  # 对接层：装配入口的两种模式、内网桩、边界工具
npm run build          # 产出 dist/（入口 dist/index.js）
npm run demo           # 本机启动协议工坊（离线规则版智能体）：http://127.0.0.1:8787/console/
npm run model:check -- ../application-local.yml      # 模型网关连通性检查
npm run model:eval -- --config ../application-local.yml --tag 名字   # 让真实模型按评测集写协议
npm run platform:baseline                             # 发版前记录基线（内网拿它核对自己只改了对接目录）
npm run platform:check                                # 内网侧：对接目录以外的文件与基线逐一比对
npm run platform:sync -- <内网代码目录>                # 把本地新版本同步过去，不碰内网的 src/platform/intranet/
```

接库的用例要一个一个文件跑（`DSP_MYSQL_URL=… node --test test/mysql-store.test.ts`），不要带着环境变量跑全量：几个文件并行写同一组表会互相等锁。

## 协议工坊控制台

```bash
npm run demo                                             # 不接模型：离线规则版智能体
npm run demo -- ../application-local.yml                 # 接模型网关：模型版智能体（读配置里的 anthropic 一节）
DSP_LLM_STYLE=sql npm run demo -- ../application-local.yml   # 对照组：让模型手写 <sql>，不用 <query>
```

- 页面在 <http://127.0.0.1:8787/console/>，只监听本机回环地址；`Ctrl+C` 停止。换端口：`npm run demo -- 9000`。
- 没有密码，点一下就以某个演示账号登录，登录身份决定激活资格、试调用与 MCP 调用的鉴权结果：
  李敏（alice，管理员，所有演示服务的负责人）、赵强（bob，销售）、周妍（carol，评审角色 `dsp-reviewer`）。
- 预置两个数据源（营销数仓、CRM 贴源层，共五张表）与五个服务：各大区销售汇总（v1 历史、v2 生效）、各大区销售简报（嵌套调用 + 定时，详情页写明下一次触发的时刻）、客户销售排行、客户名单销售比对（文件入参：上传一份 CSV 名单与库里的销售数据比对）、客户联系明细（机密草稿，须第二人激活）。
  另有七天合成的调用历史，页面上标注为演示数据；监控页可以切近 24 小时、7 天、30 天、90 天（`DSP_HISTORY_DAYS=30` 启动时合成 30 天）。
- 三条主线：数据服务管理（列表、详情、调试、试调用、激活、停用、回退、定时）、对话创建服务（描述需求 → 调试 → 完成 → 激活，也给已有服务出新版本）、调用监控。
  新建时要求与已有服务相似，页面会提示“可能已有相似的服务”并说明像在哪里；详情页有口径指纹面板，比较这一版与上一个激活过的版本引用的语义定义变没变；
  激活时带上看过那一版的内容哈希，草稿被别人重新保存就会被拦下。
- 对外入口与运行期是同一套：数据接口在 `/v1/…`，MCP 在 `/mcp`（Streamable HTTP，无会话：`POST` 按 `Accept` 回 JSON 或 SSE，`GET` 是只发保活注释的事件流，`Host` 与 `Origin` 只接受本机回环），页面接口在 `/console/api/…`。
- 本机演示也能接真东西（都是环境变量开关，见 `src/platform/config.ts` 的一览）：`DSP_MYSQL_URL` 把服务、版本、调用记录、审计与定时租约存进库（多个本机实例共用一份租约，同一次触发只执行一次）；`DSP_ARTIFACT_DIR` 让产物库落盘；`DSP_DIALOGUE=kernel` 让对话经 Keel 内核的命令账本（同一请求号重发拿回同一个结果、同一人串行、可取消，重启后运行中的命令标成中断、排队中的重新执行）。定时任务由真调度器按协议里的 cron 与时区到点触发。
- 模型配置也可以走环境变量：`DSP_LLM_CONFIG`（配置文件路径），或 `DSP_LLM_BASE_URL`、`DSP_LLM_API_KEY`、`DSP_LLM_MODEL`。密钥只读进内存，不打印、不进日志与报告。线路协议默认是 Anthropic Messages，也可以配成 OpenAI Chat Completions 或 OpenAI Responses（`DSP_LLM_PROTOCOL`，或 yml 里的 `anthropic.protocol`，取值 `anthropic`、`openai-chat`、`openai-responses`）；还可以配一个备用模型（`DSP_LLM_FALLBACK_MODEL`，或 `anthropic.fallback-model`）：主模型遇到网络不通、超时、HTTP 429、5xx 时切过去，每次调用最多切一次，鉴权与请求错误的 4xx 不切。三项超时也能配（决策 D180）：一次尝试的总时限 `DSP_LLM_TIMEOUT` / `anthropic.timeout`（默认 180 秒）、等网关响应头的连接时限 `DSP_LLM_CONNECT_TIMEOUT` / `anthropic.connect-timeout`、流式读取两次数据间的空闲时限 `DSP_LLM_IDLE_TIMEOUT` / `anthropic.idle-timeout`；值写 `30s`、`3m` 这样的时长或毫秒数，写错直接报错指明是哪一项。

**哪些是真的、哪些是替身：**

| 部分 | 状态 |
| --- | --- |
| 协议编译、注册表、版本兼容性、激活闸门、验收用例、网关、引擎、工具、调用记录、审计 | 真的，与 `npm test` 测的是同一份代码 |
| 对话里的智能体（给了模型配置） | **真的**：模型版智能体接模型网关（Anthropic Messages 协议），模型写的协议过真编译器、默认入参真试运行，错了喂回去改；见下面的“让真实模型写协议” |
| 对话里的智能体（没给模型配置） | 离线规则版替身：只认四个演示模板与固定说法；页面上一直标着这一点 |
| 数据源查询 | 演示表装进 Node 内置的 SQLite，SQL 真的执行（带 Hive、MySQL 风格的函数与改写）；不是平台的真实数据源 |
| 数据权限 | 内存里的假端口，对所有人放行 |
| 账号、鉴权 | 演示替身（按令牌认三个演示账号） |
| 调度 | **真的**：cron 调度器到点触发，多节点靠库里的租约保证只执行一次 |
| 存储 | 默认在内存里；设了 `DSP_MYSQL_URL` 就是 MySQL（建表、注册表、调用记录、审计、定时租约，MySQL 5.5 到 8.0 都验过） |
| 文件入参、产物库 | **真的**：上传接口、本机解析器认 CSV/TSV/JSON/文本；产物库在内存或目录（`DSP_ARTIFACT_DIR`） |
| 模型网关 | **真的**：三种线路、主备切换，对着真实网关验过连通 |

本次交付前在本机做了几层验证，结论与证据都在 `verify/`：`node --test` 全量 2108 项（`npm run test:parts` 按七个部分分别计数；`verify/验证报告.md` 是已验证与未验证的清单）；`verify/http-check.mjs` 对刚启动的实例重放接口检查，`verify/http-check-extra.ts` 再补匿名、限流、文件交付与上传；`verify/load.ts` 压测，`verify/multi-node.ts` 两个真实进程共用一个库验证定时只执行一次，`verify/mcp-sdk-check.mjs` 用官方 `@modelcontextprotocol/sdk` 的客户端连 `/mcp`；浏览器走查 `verify/walkthrough-server.mts` 起服务（配一个按脚本回答的智能体替身，离线也能走到“相似服务提示”），无头 Edge 走 12 项（登录、列表、相似提示、下次触发、口径指纹、选文件、监控 30/90 天、手机宽度四个页面不横向滚动），报告在 `verify/walkthrough-report.txt`，截图在 `verify/shots/walk-v22/`。

交付前的整体验收是 `npm run verify:acceptance`（`verify/acceptance.mjs`）：对一个接了 MySQL、产物目录、内核账本与真实模型的实例，无头 Edge 以真实用户的操作方式把 13 节 138 项从头走一遍（登录与会话、服务列表、详情、定时、文件入参、用真实模型新建 37 项、升级回退禁用 17 项、第二人规则与权限、监控、接口直连、窄屏、页面健康），停实例再起一次之后核对数据、定时与下载链接都还在；`npm run verify:report -- --out <路径>` 把逐项结果整理成验收清单。

## 让真实模型写协议

模型版智能体（`src/adapters/console/agent/model/`）每一轮这样做：

1. 把环境信息（数据源、表、列、样例、维度、能用的工具、已有的服务）、当前协议与历史拼成一条用户消息；系统提示词整个会话不变，网关用得上前缀缓存。
2. 模型按固定的格式回复：一两句说明、一个完整的 `<protocol>`、一段 `{"done": […], "notDone": […]}`。做不了的需求只给说明，不给协议。
3. 协议交给**真编译器**；编译过了再用默认入参**真试运行**；有问题就把问题（带位置与修复提示）喂回去让它改，最多 3 轮。
4. 试运行通过之后再核对一遍，各提醒模型一次（它坚持原样就照收，回复里把可疑之处告诉用户）：输出里有整列为空或零行；需求没要的 MCP、定时，或要了的定时没写（“去掉 MCP”这种提法算不要）；用户要下载、要一份正文，输出却交不到调用方手里；编译器说配了缓存却缓存不会生效。
5. 判对错的永远是编译器与试运行，模型只负责写和改。修改已有服务时 id、入参名、接口路径要保持，已有的验收用例原样带过去；模型改了步骤名，编译器会追加一条错误让它改回去。

查数据的 sql 步骤有两种写法，模型默认学第一种：

- **声明式 `<query>`**（首选）：只说查哪张表、怎么分组、算什么、怎么筛、怎么排、取多少，内核在编译期按数据源的方言转写成 SQL（`src/query/`）。
  相对时间（近 N 个月、近 N 天）写成表达式，每次调用时按当次时钟求值，不在编译期固定成日期。
- **手写 `<sql>`**（逃生口）：`<query>` 表达不了的时候（一条语句里关联多张表、CTE、UNION）才用，入参写成 `{{ inputs.名 }}`，渲染时按类型变成字面量。

两种写法之后走同一条路：SQL 只在数据源执行，内核不做内存 SQL；要比值、要关联别的表、要格式化，接一个 formula 步骤。

## 协议生成评测

```bash
npm run model:eval -- --config ../application-local.yml --tag full            # <query> 与手写 <sql> 各跑一遍，对比
npm run model:eval -- --config … --style query --only c17,c44 --tag 探测      # 只跑某几条
```

评测集在 `eval/cases.ts`：47 条一句话需求（新建 33、修改 9、该拒绝的 5），参考答案由 JavaScript 从演示数据直接算（`eval/oracle.ts`），比对只看值对不对，不看列名与顺序。
每一条走的都是页面同一条路：环境信息 → 模型写 → 编译器 → 默认入参试运行 → 有问题喂回去改。演示数据的时刻固定在 2026-12-26，任何一天跑结果都一样。

结果在 `eval/out/`，每一批各存各的：`report-<批名>.md`（汇总与逐条）、`<写法>-<批名>.json`（原始数据）、`<写法>-<批名>/<编号>.xml`（每份协议）。
逐轮的数字与每一轮据此修了什么，见 `verify/验证报告.md` 与 `sdd/decisions.md` 的 D94。

最后一次全量（2026-12-27，批名 full10，模型 deepseek-v4-pro-cc，每条平均 6 秒）：

| 指标 | `<query>` | 手写 `<sql>` |
| --- | --- | --- |
| 结果正确（最终） | 42/42 | 42/42 |
| 一次就对（没让它改） | 38/42 | 37/42 |
| 第一轮就编译通过 | 38/42 | 40/42 |
| 新建的暴露方式与需求一致 | 33/33 | 33/33 |
| 该拒绝的拒绝对了 | 5/5 | 5/5 |
| 平均模型耗时 | 6.1 秒 | 8.4 秒 |
| 模型写的 sql 步骤（新建类） | 49 个全是 `<query>` | 14 个 `<query>`、35 个手写 |

两种写法修完问题后正确率相当；`<query>` 的好处在结构上（方言可移植、单表与列登记的硬约束）与耗时上，不在这一套单表演示题的正确率上。

## 跑演示（不开页面）

```ts
import { startDemo } from "./src/index.ts";

const demo = await startDemo();            // 监听 127.0.0.1:8787，两个演示协议已保存并激活
await fetch("http://127.0.0.1:8787/v1/sales/region-summary?months=6&region=east", {
  headers: { Cookie: "dsp_session=alice-token" },
});
await demo.close();
```

演示协议是真正的 XML，经真正的编译器编译；数据源查询走演示数据源（内置 SQLite，`src/adapters/demo-sql.ts`），数据权限是内存里的假端口（`src/adapters/demo.ts`）。调试不走 HTTP：`runtime.runDebug({ xml, inputs })` 直接调用，不写调用记录。要在代码里起整个控制台，用 `startConsole({ port })`；给它 `agent` 就装模型版智能体，`now` 可以注入时钟。

## 接进内网平台：只改 `src/platform/`

与外部系统的全部接缝都在 `src/platform/` 这一个目录里；内网对接时**只改这个目录**，协议平台的实现一行不动，两边的提交永远不相交。目录里的 `README.md` 是完整说明，要点：

| 位置 | 放什么 | 内网改不改 |
| --- | --- | --- |
| `platform/ports.ts`、`platform/session.ts` | 端口契约与会话契约。协议平台的实现只直接引用这两个文件（`session.ts` 是控制台会话的契约） | 不改；契约只做向后兼容增量（决策 D146） |
| `platform/index.ts` | 装配入口 `createPlatform`：按 `DSP_PLATFORM` 选本机假实现（local）或内网实现（intranet） | 基本不改 |
| `platform/config.ts` | 对接层认的全部环境变量（文件头有一览，含宿主契约 `DSP_SESSION_COOKIE` / `DSP_BASE_PATH` / `DSP_TRUST_PROXY`） | 加变量时改 |
| `platform/local/`、`platform/mysql/`、`platform/model-gateway/` | 本机假实现、MySQL 存储、模型网关客户端（都已实现并验过） | 一般不改 |
| `platform/intranet/` | 内网对接桩：鉴权与会话、只读查询、语义层、数据权限、凭据、缓存限流、沙箱、渲染、文件解析，每个文件头写明平台事实与要做的事 | **主要改这里** |

对接契约按内网评估报告修订过（决策 D142–D147，`platform/README.md` 的「对接缺陷修订」一节）：数据权限支持平台的 SQL 重写（`authorizeSql`，行级/维度条件）、语义目录是精确清单不是模糊检索、查询端口回传源侧截断标记、控制台会话走 `SessionPort` 且宿主契约可配。平台侧的前置条件（精确目录 REST、截断标记、`auth_sql` 入口暴露等，评估报告第 5 节 PG-1..PG-15）由内网环境逐项落实。

守着这条边界的三样东西：`test/architecture.test.ts`（依赖方向；协议平台的实现只引用 `platform/ports.ts`、`platform/session.ts` 与装配入口；内网目录只被 `platform/index.ts` 引用；协议平台的实现不读环境变量）；`npm run platform:baseline` / `platform:check`（对接目录以外每个文件的内容哈希基线，内网改完逐一比对）；`npm run platform:sync`（把本地新版本同步到内网目录，不覆盖内网的 `intranet/`）。接好一项的内网端口，就从 `intranet/index.ts` 的 `pending` 里去掉它；启动时终端会列出还没接的。

自己起一套装配时的调用顺序（控制台就是这么做的）：`createPlatform(options)` 得到 `platform` → 用 `platform.envSource`（内网给的校验环境，本机自己拼 `CheckEnv`）建 `createCompiler` → `createRuntime({ ports: { ...platform.ports, recorder, scheduler, tools: { …自己的工具端口, ...platform.tools } }, compiler })` → 接口请求 `runtime.handle(GatewayRequest)`、MCP `runtime.mcpTools`、定时 `runtime.runScheduled()`、调试 `runtime.runDebug()`；用完 `platform.close()`。

`src/adapters/http-server.ts` 是参考实现：把 Node 的请求转成 `GatewayRequest`，只适合本机演示；接平台时换成平台自己的 HTTP 框架，复用 `toGatewayRequest`、`send` 与 `sendStream`。MCP 的传输（平台默认 SSE）由平台提供，这里只给工具描述与调用（`runtime.mcpTools`）；模块另带一份 Streamable HTTP 传输（`src/adapters/console/mcp-http.ts` 的 `handleMcp`），无会话，单独运行时用得上。

## 源码结构

依赖方向是单向的（`test/architecture.test.ts` 守着），左边的不能依赖右边的：

```
core → platform/ports.ts → xml / expr → query → formula → template → protocol → engine → tools → runtime-contract
                                                                                          ↘ registry → gateway ↗
                                                                                  monitor ↗
platform（实现：本机假实现、MySQL、模型网关、内网桩、装配入口）→ adapters（装配：createRuntime、编译器适配、调度、验收、演示、控制台）→ index（包入口）
```

领域模块只引用 `platform/ports.ts`；装配层里只有四个入口文件（`start.ts`、`demo.ts`、`console/index.ts`、`index.ts`）直接用 `platform/index.ts` 的实现。

| 目录 | 内容 |
| --- | --- |
| `core/` | 类型、表格、统一错误 `DspError` / `Issue` |
| `xml/` | XML 解析、定位（行列）、查询 |
| `expr/` | 表达式：词法、语法、求值、内置函数、十进制数、期间函数（periodStart、periodEnd） |
| `query/` | 声明式查询 `<query>`：语法树、校验规则、按方言转写成 SQL 模板 |
| `formula/` | 声明式表运算：关联、聚合、窗口、排序、行列互转、展开 |
| `template/` | 一种模板语法：解析、渲染、Markdown、格式化助手 |
| `protocol/` | 模型、加载、结构检查、引用与依赖图、SQL 模板与表列提取、语义规则、表达式检查、协议事实、编译 |
| `engine/` | 执行器：帧与作用域、控制结构、步骤、子协议调用、限额、轨迹 |
| `tools/` | 八个工具：sql、formula、expr、script、http、render、llm、protocol |
| `registry/` | 版本、激活闸门、兼容性判断、评审记录 |
| `gateway/` | 路由、入参校验、入站鉴权、交付、MCP 工具、文件下载 |
| `monitor/` | 调用记录、审计、统计、30/90 天的聚合 |
| `platform/` | **对接层**：端口契约 `ports.ts`、装配入口 `index.ts`、环境变量 `config.ts`；`local/` 本机假实现与文件解析、产物目录、出站请求；`mysql/` 存储；`model-gateway/` 模型网关客户端；`intranet/` 内网对接桩。见 `platform/README.md` |
| `adapters/` | `createRuntime`、`createCompiler`、cron 调度器、验收、演示数据与演示数据源（内置 SQLite）、HTTP 适配 |
| `adapters/console/` | 控制台的服务端：页面接口、MCP HTTP 入口、静态页面、会话、演示数据、视图组装、相似服务、口径巡检、对话经内核的绑定 |
| `adapters/console/agent/` | 对话里的智能体：`index.ts` 离线规则版；`model/` 模型版（提示词、示例、环境信息、回复解析、编译修复回路与结果检查） |
| `console/` | 控制台的页面：不依赖框架的 TypeScript，由服务端即时擦除类型后下发；类型从 `src/adapters/console/types.ts` 引 |
| `eval/` | 协议生成评测：评测集、参考答案、比对、报告 |
| `verify/` | 交付前的验证：浏览器走查的服务与脚本、接口核对、压测、多节点、官方 SDK 互通、验证报告 |
| `scripts/` | `ddl.ts` 生成建表语句；`platform-boundary.ts` 对接层的基线、校验与同步 |
| `index.ts` | 包入口 |

## 约定

- ESM，`"type": "module"`，导入带 `.ts` 后缀；`node --test` 直接跑 TypeScript。
- 单个源文件不超过 500 行；测试文件不限。
- 运行期错误是 `DspError`（带错误码、修复提示、位置），校验期的问题是 `Issue`；两者通过 `detailOf` 互通，`detail.issues` 带全部问题。
- 数值：进入 formula 运算的数一律规范成十进制（`expr/decimal.ts`），比较用 `Decimal.cmp`，不经双精度。
- 不做内存 SQL：SQL 只在数据源执行；内存计算只用表达式、formula 与脚本。
- 时间：协议里的“现在”只有 `ctx.now`（运行时钟，可注入），内核里任何地方都不直接读系统时钟；相对时间的边界每次调用时求值。
- 模型只负责写和改协议：判对错的是编译器、试运行与结果检查，提示词里的示例必须与规则一致（模型照抄示例）。
- 测试里的表格断言用 `plain()` / `deepEqual()`（`test/formula-fixtures.ts`），把 Decimal 还原成可读的数。
