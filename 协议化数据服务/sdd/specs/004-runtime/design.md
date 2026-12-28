# 设计 004：注册表、网关、触发方式与调用监控

## 模块与文件

```
src/registry/
  types.ts      服务、版本、激活决定
  store.ts      注册表存储端口与内存实现
  registry.ts   保存、激活、禁用、回退、升级
  compat.ts     入参与输出的兼容性比较
  gate.ts       激活资格
  index.ts
src/gateway/
  types.ts      网关请求与响应（自有类型）
  router.ts     路径匹配与入参提取
  inputs.ts     入参校验
  handler.ts    处理流程：鉴权 → 限流 → 缓存 → 执行 → 交付
  deliver.ts    三种交付方式
  mcp.ts        MCP 工具描述与调用分发
  index.ts
src/monitor/
  types.ts      调用记录
  store.ts      记录存储端口与内存实现
  recorder.ts   追加记录（异步、尽力而为）与审计事件（同步）
  stats.ts      分桶、分位数、排行
  index.ts
src/adapters/
  memory.ts     内存版端口：数据源目录、查询、语义层、产物库、缓存、限流、鉴权、注册表与记录的存储
  http-server.ts  Node http 的参考适配器，只用于本机演示
src/index.ts    包入口：createRuntime 把各部分装配起来
```

依赖方向：`core`、`ports`、`protocol`、`engine`、`tools` ← `registry`、`gateway`、`monitor` ← `adapters`、`index`。

## 注册表

```ts
interface ServiceRecord { id: string; name: string; ownerId: string; activeVersion?: number; enabled: boolean; alias: Record<string, number> }
interface VersionRecord { serviceId: string; version: number; xml: string; contentHash: string; state: "draft" | "active" | "retired"; createdBy: string; createdAt: string; plan: Plan; review?: { reviewerId: string; contentHash: string; at: string } }
interface RegistryStore {
  getService(id): Promise<ServiceRecord | undefined>; putService(rec): Promise<void>;      // 带修订号条件写入
  listVersions(serviceId): Promise<VersionRecord[]>; getVersion(serviceId, version): Promise<VersionRecord | undefined>;
  putVersion(rec): Promise<void>;                 // 版本号只增
  transaction<T>(fn: () => Promise<T>): Promise<T>;
}
```

保存：`xml` → 加载 → 校验 → 编译。零错误才能成为可激活的草稿；有错误只能存为“不可激活的草稿”，并把问题列表返回给调用方。

激活（`registry.activate(serviceId, version, actor)`）：
1. 取版本的编译计划，问 `gate.decide(plan, env, actor)`：`allow`、`needsReview(reviewerId 不能等于创建人)`、`deny(reasons)`。
2. 跑测试用例（经引擎，用调试模式）。
3. 兼容性：与当前激活版本比较入参与输出。兼容则在同一个事务里切换指针并保持启用；不兼容则只登记为“可激活的新版本”，等显式激活。
4. 写审计事件。

禁用：返回依赖方列表；事务里置 `enabled=false`；取消定时任务；写审计事件。

回退：切到上一个仍然兼容且通过测试的版本。

## 网关

```ts
interface GatewayRequest { method: string; path: string; query: Record<string, string | string[]>; headers: Record<string, string>; cookies: Record<string, string>; body?: unknown; signal?: AbortSignal }
interface GatewayResponse { status: number; headers: Record<string, string>; body: string | Uint8Array }
```

处理流程：路由匹配 → 取生效版本的计划 → 入站鉴权（端口） → 入参校验 → 限流（端口） → 缓存 → 执行（引擎） → 交付 → 记录调用。

入参校验按声明的类型、必填、范围做；`enum` 的候选值问语义层端口；`daterange` 解析成 `{ start, end }`；超出字符集与长度的字符串直接拒绝。

交付：`inline` 输出组成 JSON 对象；`content` 输出作为响应体并设置媒体类型；`download` 输出先存产物库，再由网关在后续的下载请求里逐次校验权限后读出。响应头：`X-Dsp-Run-Id`、`X-Dsp-Elapsed-Ms`、`X-Dsp-Truncated`。

MCP：`describe(plan)` 生成工具描述；入参结构与输出结构由计划的 `inputs`、`outputs` 推出；没有资格的服务返回 undefined。调用分发到与接口相同的执行路径。

## 激活资格（gate.ts）

从计划的 `facts` 推导：

| 条件 | 结果 |
| --- | --- |
| 含 `effect="write"` | 拒绝 |
| 含脚本且沙箱未通过隔离验证 | 拒绝 |
| 密级为机密，或匿名，或含脚本、密钥凭据、调用者凭据、大模型，或数据源被标记强制评审 | 须第二人激活 |
| 秘密级，且以上都不满足 | 创建人可自行激活（调用者的数据权限每次调用时逐表校验） |
| 其余 | 创建人可自行激活 |

## 调用监控

记录追加走队列，异步写；队列满时丢弃并计数。审计事件同步写，失败即拒绝操作。统计在内存实现里对记录做计算；MySQL 实现用 SQL 聚合。分位数用最近邻秩法。

## 装配

```ts
createRuntime(options: { ports: ToolPorts & { auth, rate, cache, scheduler, registryStore, monitorStore }, policy: PlatformPolicy }): Runtime
```

`Runtime` 暴露：`save`、`activate`、`disable`、`rollback`、`handle`（网关）、`mcpTools`、`runDebug`、`stats`。

## 测试策略

注册表：保存、激活、不可变、兼容与不兼容升级、回退、禁用带依赖方。网关：路由、入参校验的每种类型、鉴权、限流、三种交付、响应头、MCP 描述与资格。监控：记录字段完整、不含原始行、统计正确。全部用内存端口，端到端测试把样例 01 从保存、激活到调用跑通。
