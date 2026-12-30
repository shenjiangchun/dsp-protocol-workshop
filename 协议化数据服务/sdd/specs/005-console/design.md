# 设计 005：协议工坊控制台

## 模块与文件

```
src/adapters/console/
  index.ts       装配：createConsoleState、startConsole（同一个进程里提供页面、页面接口、数据接口与 MCP 入口）
  router.ts      总路由：/ 跳页面；/console/… 页面与页面接口；/mcp；其余交给运行期的网关
  api.ts         页面接口（/console/api/…）
  session.ts     会话：演示账号、Cookie 的下发与校验
  static.ts      页面文件：读 console/ 目录，TypeScript 即时擦除类型后下发
  mcp-http.ts    MCP 的 HTTP 入口：JSON-RPC 2.0，无状态
  services.ts    列表与详情的视图组装（注册表记录 + 协议文档 + 激活资格 + 兼容性 + 回退目标）
  views.ts       协议文档 → 页面视图（入参、步骤、输出、暴露、用例、事实、调试结果）
  monitor.ts     调用记录、监控统计、审计的视图组装
  seed.ts        演示数据：账号、数据源、四个服务、七天的合成调用历史
  demodata.ts    演示数据源与一个按正则应答的假查询端口
  state.ts       控制台的状态：运行期、账号、模板、每个服务当前的槽位、版本说明
  types.ts       页面与服务端共享的类型（页面只从这里引类型）
  agent/
    types.ts       模板槽位、草稿、一轮对话与完成的结果
    templates.ts   四个演示模板与 XML 渲染
    parse.ts       规则解析：从一句话里认出要改什么
    diff.ts        改动对比：相对当前版本逐段比较
    index.ts       converse（一轮对话）与 finish（完成）
console/
  index.html      页面外壳与图标
  console.css
  src/
    main.ts        入口：会话、哈希路由
    api.ts         调页面接口
    state.ts chrome.ts ui.ts components.ts
    actions.ts     写操作：激活、禁用、启用、回退、触发定时
    debug.ts calls.ts
    views/         login、services、detail、detail-tabs、create、monitor
src/adapters/start.ts   命令行入口（npm run demo）
```

依赖方向：`adapters/console` 只依赖 `adapters` 以内的东西；页面只通过 `/console/api/…` 与服务端说话，类型从 `src/adapters/console/types.ts` 引。页面的运行期代码不出 `console/` 目录（`test/console-front.test.ts` 守着）。

## 路由

| 路径 | 归谁 |
| --- | --- |
| `/` | 302 到 `/console/` |
| `/console/`、`/console/static/…` | 页面文件 |
| `/console/api/…` | 页面接口 |
| `/mcp` | MCP 入口（只接受 POST） |
| 其余 | 运行期的网关（`/v1/…` 的数据接口） |

页面用哈希路由：`#/services`、`#/service/<id>?tab=…&version=…`、`#/create?service=…`、`#/monitor?serviceId=&range=`、`#/login`。

## 页面接口

| 接口 | 作用 |
| --- | --- |
| `GET /session`、`POST /login`、`POST /logout` | 会话；没登录时 `/session` 给出账号列表 |
| `GET /datasources`、`GET /services?ds=`、`GET /services/:id?version=` | 列表与详情 |
| `POST /services/:id/activate`、`disable`、`enable`、`rollback`、`run-schedule` | 写操作 |
| `POST /preview`、`POST /debug`、`POST /call` | 预览、调试、试调用（走网关） |
| `POST /agent/converse`、`POST /agent/finish` | 对话与完成 |
| `GET /calls`、`GET /monitor`、`GET /audit` | 调用记录、监控、审计 |
| `GET /mcp/tools`、`POST /mcp/call` | 页面上试 MCP 调用 |

错误体统一为 `{ error: { code, message, hint, path? } }`；成功体是视图对象本身。

## 智能体替身（离线规则版，没有模型配置时的默认）

- 四个模板：各大区销售汇总、客户销售排行、客户活动汇总、客户联系明细。每个模板有槽位（月数、天数、入参开关、TopN、排序、接口路径、限流、MCP、定时、缓存）和一个按槽位渲染 XML 的函数。渲染出来的 XML 经真正的编译器编译，编译不过就是模板的错。
- 解析：按标点分句，每句过一遍规则；没有任何规则命中的分句算“没看懂”。
- 槽位草稿每次对话由页面原样带回；完成时记为该服务当前的槽位，下次升级在它的基础上叠加。
- 对话接口的形状按接上模型后的样子设计：一句话进，协议 XML、改动清单、建议出。接上模型后页面不变。

## 模型版智能体（`agent/model/`）

装了模型配置（`startConsole({ agent })`，命令行 `npm run demo -- <配置>`) 时替换离线规则版，接口与页面不变。页面上标着“模型版 · 模型名”。

- 装配：`createModelAgent({ client, model, style, maxRepairs })`。`client` 是 `MessagesClient`（`platform/model-gateway/client.ts`，Anthropic Messages 协议）；`style` 决定 sql 步骤教 `<query>`（默认）还是手写 `<sql>`（评测的对照组）。
- 提示词（`prompt.ts`）：角色、工作规则、语言参考（`reference.ts`，按风格）、两份完整示例（`examples.ts`）、回复格式。示例里的暴露方式必须与规则一致——模型照抄示例。
- 每轮的用户消息（`context.ts`）：环境信息（数据源、表、列、两行样例、维度；机密列不给样例值）、能用的工具、已有的服务、当前协议（升级时）、历史（最多 8 条，各截到 300 字）、这一句要求。系统提示词不变，网关用得上前缀缓存。
- 回复格式（`reply.ts`）：一两句说明、一个 `xml` 代码块（完整的 `<protocol>`）、一个 `json` 代码块（`{"done": [], "notDone": []}`）。说明或 json 里顺嘴提到 `<protocol>` 不算给出了协议。
- 回路（`generate.ts`）：模型写 → 编译器 → 默认入参试运行 → 结果检查 → 有问题喂回去改，最多 3 轮。编译器之外再加两条硬性要求：已有服务的验收用例原样带过去；模型改了步骤 id 时追加一条语义错误让它改回去。结果检查（`inspect`）只提醒一次：输出里有整列为空或零行时让模型再看看，它坚持原样就照收，回复里把可疑之处告诉用户。
- 页面视图（`agent.ts` 的 `present`）：编译结果、预览、人话说明（`describe.ts`）、相对最新版本的改动（`diff.ts`）、建议。从详情页点“生成新版本”进来时第一条消息为空，直接摆出当前版本，不调模型。
- 密钥只从配置或环境变量读进内存；启动时只打印网关的主机名，不打印密钥。
- 评测（`eval/`）与页面走同一条路，见 `sdd/decisions.md` 的 D94。

## 激活与回退的页面规则

- 激活资格、兼容性都来自注册表的同一套判断（`decide`、`compare`），页面只负责提前说清楚。
- 详情里带 `rollbackTo`：生效版本之下、与它兼容的最近一个旧版本。没有时“回退到上一版”不可点，悬停说明指路到“版本”页签。
- “版本”页签里，被换下来的旧版本旁有“激活此版本”：走与激活新版本同一个弹层，不兼容时同样要先勾选“接受破坏性变更”。一键回退只回到切回去不会弄坏调用方的旧版本；其余的旧版本从这里显式激活。
- 调试固化的用例名字固定为 `debug-run`，升级时替换上一版带来的那条；只有表格产物才断言行数与字段，文件、文本产物只固化“这组入参能跑通、产物存在”。

## 监控的口径

指标卡与趋势图只数对外调用（没有被别的服务嵌套调用的记录）；服务排行的调用次数含被嵌套调用的部分，并单列“其中嵌套”。

## 测试策略

- `test/console-api.test.ts`：起一个只监听回环地址临时端口的实例，用 `fetch` 走真实 HTTP，覆盖会话、列表详情、激活资格、升级、创建流、停用启用回退定时、监控审计、MCP 入口。
- `test/console-front.test.ts`：页面源文件不超过 500 行；运行期引用不出 `console/`；类型只从共享类型文件引；入口页引用的文件都存在。
- 浏览器走查与直连脚本的证据在 `dsp/verify/`，结论见 `dsp/verify/验证报告.md`。

## 5.14 评审整改设计（2026-12-29，D171）

`FixedCase` 加 `values?: Array<{ field: string; equals: string }>`；`fixTestCase` 为每个值生成一条 `<expect field=… equals=…/>`。`seed.fixedFrom` 与页面 `create.ts` 的固化逻辑：单行表格 → values = 全部列（字符串化），不再只固化第一列。取值在固化时观测，同一实例内重跑必相等；数值公式被改动时用例失败，×12→×24 这类错误在激活前被拦下。

## 5.16 评审整改第二弹设计（2026-12-30，D175/D177）

`xml/canonical.ts` 的 canonicalXml：parseXml 后走节点树，纯空白文本节点丢弃、其余文本与属性值原样（属性顺序保守保留）；agent 的 sameProtocol 优先用它，解析失败退回整篇折叠。diff.ts 的 foldCode 按引号状态折叠：引号外的连续空白折成一个空格，引号内原样。汇总模板拆成 current/prior（sql，日期筛选全在 SQL：当期 last=N，同期 last=N offset=12）/cur_keys/prior_keys/base/target/summary 七步：cur_keys 把月前推 12 个月派生 pair_key（dateFormat(addMonths(concat(month, "-01"), -12), "YYYY-MM")），prior_keys 把月直接当 pair_key 并派生成 last_year_amt，base 按 region_code+pair_key 左连（many-to-one）——数据完整时与 lag 数值等价，缺月时不会错位；formula 不含日期筛选（用户纠偏：筛选能放 SQL 的都放 SQL）。

## 5.17 内网改动清单合入设计（2026-12-30，D178）

`login.ts`：`ssoLogin`（configured 且有 login）驱动 SSO 按钮；`sso.devLogin === true` 时渲染内网账号输入框（`api.login(value)` → `POST /console/api/login`）；描述文字按 configured/devLogin/本机演示三态；三者都没有时给「没有可用的登录方式」提示框。`api.ts` 的 session 返回 `sso: { configured, login?, devLogin? }`。`datasources.ts` 的 `intranetDatasources(ctx, count)`：仅在 `platform.mode === "intranet"` 且 `platform.tools.semantics` 存在时，按 `env.datasources` 逐数据源 `listTables`/`listColumns` 拼 `DatasourceView`（默认密级缺省按 secret）；否则返回 undefined，api 的 datasources 回退 `CONSOLE_DATASOURCES`。

## 5.18 鉴权拦截器与登录跳转设计（2026-12-30，D179）

- 契约 `platform/auth.ts`：`AuthCheckInput{headers,cookies}`、`CookieAuthProvider{name, authenticate(input)→Caller|null}`、`cookieAuthFromAuthenticator(authenticator, name)`。
- 拦截器 `adapters/console/auth-guard.ts`：`isPublicPath(path)`（/、/console、/console/、/console/static/*、/demo-api/*、/console/api/session、/console/api/sso/*、/console/api/login、/console/api/logout）；`authGuard(state, req)`：demoLogin 跳过 → 公开路径跳过 → /mcp 跳过（handleMcp 内用同一 provider 认人，保持 Host/Origin 与版本检查在鉴权之前）→ 调 cookieAuth.authenticate → null/异常/缺提供方 401 `{error:{code:"AUTH"}}` → 认出则返回 caller。router 在分发前调 guard，调用者写入 `req.authCaller`；gateway.authenticate/serveFile、events、async-jobs、upload、mcp-http、handleApi 优先用 authCaller。
- 配置 `AUTH_ENV`：DSP_LOGIN_URL、DSP_DEMO_LOGIN → PlatformOptions.loginUrl/demoLogin → Platform.loginUrl/demoLogin/cookieAuth → ConsoleState；local 的 cookieAuth 由演示令牌的 Authenticator 包出，intranet 由入站鉴权 auth 包出（都可用 options.cookieAuth 覆盖）。
- 演示登录开关（createConsoleState）：session.currentUser 与运行期 auth.authenticate 在原结果为空时兜底为演示管理员 alice（有效 Cookie 仍优先）；router 的拦截器整段跳过。
- 前端：`console/src/redirect.ts` 的 `loginRedirectUrl(loginUrl, backUrl)`（{back} → encodeURIComponent(backUrl)）；`views/login-redirect.ts` 渲染「正在跳转到登录页…」并 window.location.replace；main.ts 路由 `#/login-redirect`（public）；state.ts 的 `bailToLogin()` 在 session.sso.loginUrl 存在时去登录跳转页，否则回 #/login。
