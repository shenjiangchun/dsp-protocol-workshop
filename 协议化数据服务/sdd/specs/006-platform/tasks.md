# 任务 006：对接层

这份任务清单是按用户的要求（所有对内网服务的对接接口放到一个统一目录、内网对接只改这个目录、两个环境的提交隔离）做完之后按实际提交内容补记的。

- [x] 6.1 收口：`src/ports/types.ts` → `src/platform/ports.ts`；`adapters/mysql`、`adapters/model-gateway`、`http-client`、`file-input`、`file-artifacts`、`memory-ports`、`model-check` 挪进 `src/platform/`；导入按路径解析改写（73 个文件）。
- [x] 6.2 装配入口：`src/platform/index.ts` 的 `createPlatform`（本机模式）；`config.ts` 的 `PlatformOptions` 与 `platformOptionsFromEnv`；`model.ts`；控制台装配 `src/adapters/console/index.ts` 改经它；命令行入口 `src/adapters/start.ts` 只读环境变量、拼选项。测试 `test/platform.test.ts`。
- [x] 6.3 内网桩：`src/platform/intranet/`（`not-connected.ts` 与九个端口的文件、`index.ts` 的 `createIntranetPlatform`）；`src/platform/README.md`（目录、两边的规则、提交隔离、自检、对接顺序与进度、已知限制）。测试 `test/platform.test.ts`“内网模式”各条。
- [x] 6.4 边界守卫：`test/architecture.test.ts` 新增三条（对接层的边界、内网目录的引用、环境变量只在对接层与命令行入口里读），依赖方向表登记 `platform`；演示数据天数改由命令行入口读。
- [x] 6.5 基线、校验与同步：`scripts/platform-boundary.ts`，`npm run platform:baseline` / `platform:check` / `platform:sync`；`package.json` 的脚本。基线不收录 `verify/` 下跑验证脚本时生成的结果与截图（每跑一次都会重写），内网重跑验证不会被误判成改了实现。测试 `test/platform.test.ts`“边界工具”三条。
- [x] 6.6 端口契约补全：模型客户端的调用形状与“令牌怎么出示”进 `ports.ts`；对话智能体按形状认网关失败。
- [x] 6.7 内核账本的库：`src/platform/kernel-store.ts`；`mysql/pool.ts` 暴露底层连接池；`adapters/console/dialogue-keel.ts` 经它连库并调内核的 `ensureKeelTables`。重启用例接库通过（`test/console-dialogue.test.ts` 10 项）。
- [x] 6.8 内核包收口：`harness/src/store/mysql-command-store.ts` → `harness/src/platform/`；新增 `platform/ddl.ts`（`keelDdl`、`ensureKeelTables`、`needsLegacyDdl`），内核自己的契约测试改用它；`harness/src/platform/README.md`；`harness/test/architecture.test.ts` 的适配器层只剩 `platform`。
- [x] 6.9 内核扩展宿主：`harness/src/load/extensions.ts`；`pi/bootstrap.ts` 的 `openSession` 合并扩展带来的工具；包出口。测试 `harness/test/extensions.test.ts` 12 项。
- [x] 6.10 两处装配缺陷：`src/adapters/runtime.ts` 把产物库并进工具端口（`test/console-assembly.test.ts`）；激活带内容哈希（`src/registry/registry.ts`、`src/registry/types.ts`、`src/adapters/console/api.ts`、`services.ts`、`types.ts`、`console/src/api.ts`、`console/src/actions.ts`；`test/registry.test.ts` 两条）。
- [x] 6.11 可重放的走查：`verify/walkthrough-server.mts`、`verify/walkthrough-check.mjs`、`verify/cdp-lib.mjs`；窄屏样式修复（`console/console.css`）；文件入参的演示服务（`src/adapters/console/seed.ts`）。12 项通过，`verify/walkthrough-report.txt`。

## 依赖

- 6.2 依赖 6.1 与 6.3；6.5 依赖 6.1（基线按目录划分）。
- 6.7 依赖 6.8（建表语句在内核里）。

## 完成情况

完成于 2026-12-27。`test/architecture.test.ts` 6 项、`test/platform.test.ts` 13 项（3 项接库才跑）、`test/console-assembly.test.ts` 1 项、`test/registry.test.ts` 新增 2 项；内核 `test/extensions.test.ts` 12 项、MySQL 契约 15 项。全量 dsp 1919 项、内核 164 项通过；`npm run platform:check` 两个方向都通过；走查 12 项通过。验证记录见 `dsp/verify/验证报告.md` 第七节，决策见 `sdd/decisions.md` 的 D104–D118。

## 内网改动清单合入（2026-12-30）

- [x] 6.10.1 INTRANET_ENV 白名单（D178）
- [x] 6.10.2 pg/@types/pg 依赖（D178）

## 鉴权拦截器与登录跳转（2026-12-30）

- [x] 6.12.1 CookieAuthProvider 契约与两种装配（D179）
- [x] 6.12.2 AUTH_ENV 白名单与选项解析（D179）
