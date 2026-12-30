# 任务 005：协议工坊控制台

这份任务清单是做完之后按实际的提交内容补记的。

- [x] 5.1 控制台的状态与装配：`src/adapters/console/state.ts`、`index.ts`、`router.ts`、`src/adapters/start.ts`。
- [x] 5.2 会话与页面文件：`session.ts`、`static.ts`、`console/index.html`。测试 `test/console-api.test.ts` 的“页面”与“会话”两例。
- [x] 5.3 演示数据：`seed.ts`、`demodata.ts`（三个账号、两个数据源五张表、四个服务、七天的合成调用历史）。
- [x] 5.4 列表与详情的视图组装：`services.ts`、`views.ts`、`types.ts`。测试同上“数据源与服务列表”“详情”两例。
- [x] 5.5 激活与升级的页面规则：激活资格的提前判断、不兼容时的显式确认、回退目标。测试“激活”“验收不通过”“不兼容升级”三例。
- [x] 5.6 调试、试调用与 MCP 的 HTTP 入口：`api.ts` 的 preview、debug、call、mcp/tools、mcp/call；`mcp-http.ts`。测试“MCP 入口”一例与 `test/console-api.test.ts` 的创建流。
- [x] 5.7 离线规则版智能体：`agent/types.ts`、`templates.ts`、`parse.ts`、`diff.ts`、`index.ts`。测试“创建流”与“不兼容升级”两例。
- [x] 5.8 调用记录与监控：`monitor.ts`。测试“监控、调用记录与审计”一例。
- [x] 5.9 页面：`console/src/` 的登录、服务列表、详情（六个页签）、新建服务、调用监控。测试 `test/console-front.test.ts` 3 例。
- [x] 5.10 本机启动并验证：`npm run demo`；浏览器自动化走查三条主线；`verify/http-check.mjs` 直连核对 47 项；报告 `verify/验证报告.md`。
- [x] 5.11 （2026-12-27 追记）模型网关适配与模型版智能体：`src/platform/model-gateway/`（2026-12-27 晚挪进对接层，见 006）、`src/adapters/console/agent/model/`（agent、generate、prompt、reference、examples、context、describe、expose、reply）、`src/query/`（`<query>` 按方言转写）。测试 `test/model-agent.test.ts` 19 项、`test/model-prompt.test.ts` 22 项、`test/query.test.ts` 23 项。
- [x] 5.12 （追记）协议生成评测：`eval/cases.ts` 47 条、`eval/run.ts`；十轮迭代修掉的问题记在决策 D94 到 D103、D118 与 `verify/验证报告.md` 第四、七节。
- [x] 5.13 （追记）模型版走查与复验：`verify/lib-model.mjs`、`verify/model-results.jsonl`、`verify/shots/model/` 17 张。
- [x] 5.14（2026-12-27 晚追加）控制台补上：相似服务提示（`src/registry/similar.ts`、`src/adapters/console/similar.ts`、`similar-api.ts`、`console/src/similar.ts`；测试 `test/console-similar-caliber.test.ts`、`test/registry-similar.test.ts`）；口径指纹面板（`src/protocol/caliber.ts`、`src/adapters/console/caliber.ts`、`console/src/views/caliber-panel.ts`；测试 `test/protocol-caliber.test.ts`）；监控 30/90 天（`src/monitor/collect.ts`、`console/src/views/monitor.ts`；测试 `test/monitor-collect.test.ts`、`test/console-monitor-range.test.ts`）；详情页的下一次触发；文件入参选文件与演示服务 `sales.customer.roster`（`console/src/components.ts`、`src/adapters/console/seed.ts`）。
- [x] 5.15（追加）可重放的走查与窄屏：`verify/walkthrough-server.mts`、`verify/walkthrough-check.mjs`、`verify/cdp-lib.mjs`，12 项；`console/console.css` 末尾重新声明窄屏单列。见规格 006 与 `verify/验证报告.md` 第七节。

## 依赖

- 5.4 起依赖 `src/registry` 的 `decide`、`compare`。
- 5.6、5.7 的调试与试调用依赖 `runtime.runDebug` 与运行期的网关。
- 5.11 的智能体依赖协议编译器与调试运行（同一个编译器、同一个执行器），模型调用经 `model-gateway` 的客户端。

## 完成情况

完成于 2026-12-26。测试 16 项（接口 11 项、页面 3 项，另有架构测试里对页面源文件的约束），全量 1589 项通过。浏览器走查发现 15 处界面与交互问题，全部修复并复验；其中影响到规则的有三处：不兼容的版本未勾选不能确认（D80）、没有兼容的旧版本时不能一键回退（D80）、监控页的口径要能加得起来（D82）。实现细节记在决策记录 D77 到 D89。

2026-12-27 追记 5.11 到 5.13：控制台与智能体的测试 55 项，全量 1669 项通过（到当天收尾时分别是 82 项与 1919 项，见规格 006）。评测最后一轮两种写法（声明式 `<query>` 与手写 `<sql>`）都是 42 条可做的全部正确、5 条该拒绝的全部拒绝；模型版走查 14 步通过，暴露方式核对加上之后复验了创建与升级两步。实现细节记在决策记录 D90 到 D103。

## 评审整改（2026-12-29）

- [x] 5.15.1 固化多列关键值断言（D171）：fixTestCase 多值测试 + 固化全列断言

## 评审整改第二弹（2026-12-30）

- [x] 5.17.1 节点级比较与指纹折叠（D175）
- [x] 5.17.2 模板与参考的同比写法（D177）

## 内网改动清单合入（2026-12-30）

- [x] 5.19.1 devLogin 登录页与会话暴露（D178）
- [x] 5.19.2 数据源页语义精确目录（D178）

## 鉴权拦截器与登录跳转（2026-12-30）

- [x] 5.21.1 CookieAuthProvider 契约与鉴权拦截器（D179）
- [x] 5.21.2 登录跳转页与 DSP_LOGIN_URL/DSP_DEMO_LOGIN（D179）
