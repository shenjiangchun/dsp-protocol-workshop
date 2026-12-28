# 任务 004：注册表、网关、触发方式与调用监控

- [x] 4.1 注册表存储与内存实现：`src/registry/store.ts`、`src/adapters/memory.ts` 的注册表部分。测试 `test/registry-store.test.ts`。
- [x] 4.2 激活资格：`src/registry/gate.ts`。测试 `test/registry-gate.test.ts`：每条规则一个用例。
- [x] 4.3 兼容性比较：`src/registry/compat.ts`。测试 `test/registry-compat.test.ts`。
- [x] 4.4 注册表：保存、激活、禁用、回退、升级：`src/registry/registry.ts`。测试 `test/registry.test.ts`。
- [x] 4.5 路由与入参校验：`src/gateway/router.ts`、`inputs.ts`。测试 `test/gateway-inputs.test.ts`。
- [x] 4.6 处理流程与交付：`src/gateway/handler.ts`、`deliver.ts`。测试 `test/gateway.test.ts`：鉴权、限流、缓存、三种交付、响应头。
- [x] 4.7 MCP：`src/gateway/mcp.ts`。测试 `test/gateway-mcp.test.ts`。
- [x] 4.8 调用监控：`src/monitor/`。测试 `test/monitor.test.ts`。
- [x] 4.9 装配与端到端：`src/index.ts`、`src/adapters/`。测试 `test/e2e-runtime.test.ts`：保存、激活、接口调用、MCP 调用、禁用、监控统计。
- [x] 4.10 Node http 参考适配器与本机演示：`src/adapters/http-server.ts`、`demo/`。手动验证，并有一个起停服务的测试。

## 依赖

- 4.2、4.3 依赖 `src/protocol` 的 Plan 与 facts。
- 4.4 起依赖 `src/engine` 与 `src/tools`。

## 完成情况

完成于 2026-12-26。激活资格按决策 D66（秘密级可自行激活）；验收用例没过时提示里列出失败用例（决策 D72）；被嵌套调用的服务单独记调用（决策 D76）。演示协议经真正的编译器跑通，端到端测试 test/e2e-json-api.test.ts 16 项，包入口 src/index.ts 的测试 test/index.test.ts 4 项。
