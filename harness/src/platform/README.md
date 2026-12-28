# 对接层（src/platform/）

内核（Keel）与平台之间的全部接缝都在这一个目录里。内网对接时只改这里，内核的实现（命令账本、路由、门禁、恢复链、加载计划、只读投影、SDK 绑定层）不动；
`test/architecture.test.ts` 守着方向：只有入口文件 `src/index.ts` 可以引用本目录，内核核心不认识它。

| 文件 | 放什么 | 平台事实 |
| --- | --- | --- |
| `gateway.ts` | 把平台的模型接入配置变成 SDK 的提供方配置：按平台的环境变量名取线路、地址与密钥；别名换内网模型标识；补模型元数据 | B：三种线路协议，别名 opus / sonnet / haiku，密钥是服务级的 |
| `failures.ts` | 平台自有的失败判定规则，接在缺省规则之前 | B5：网关的原始错误体未拿到，拿到后再加 |
| `audit.ts` | 门禁的审阅记录落到平台的审计日志（形状与 `auditLogRepository.append` 同形，谁来写库由接入方给） | H：审计日志 `append()` |
| `mcp-tools.ts` | MCP 桥接：把语义管理平台 MCP 服务上的只读检索工具变成内核认识的平台工具，调用时透传单点登录 Cookie | F：检索工具清单、默认 SSE；C：Cookie 透传 |
| `mysql-command-store.ts` | 命令账本的 MySQL 实现：原生 SQL、连接级事务、修订号条件写入、行锁排队、运行租约 | G：`data_agent_<域名>_<环境>`、`DATETIME(3)`、无租户列 |
| `ddl.ts` | 账本建表语句（来自 `migrations/keel_command_store.sql`）与 `ensureKeelTables`；老版本 MySQL 的降级写法只在这里 | G：建表范式 |

## 对接时

1. 表名后缀由接入方按 `DEPLOY_ENV` 传进来（dsp 的 `platform` 传的是 `_prod` / `_uat` / `_dev`），不要在这里写死。
2. 账本的表两条路选一条：走平台的建表流程执行迁移文件；或启动时调 `ensureKeelTables(db, suffix)`（可重复执行）。两条路建出来的表一样。
3. 模型网关的环境变量名、别名映射有出入时改 `gateway.ts`；平台的审计表列有出入时改 `audit.ts` 的形状转换。
4. 改完跑 `npm run typecheck && npm test`；接了库再跑契约测试：`KEEL_MYSQL_URL=mysql://… npm test`（老版本 MySQL 加 `KEEL_MYSQL_DDL=legacy`）。
5. 不要改本目录以外的文件；需要新能力时回到本地版本里加。
