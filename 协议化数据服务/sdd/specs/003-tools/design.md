# 设计 003：通用工具

## 模块与文件

```
src/tools/
  registry.ts     工具登记表：按名字取工具
  sql.ts
  formula.ts
  expr.ts
  protocol.ts
  render/
    text.ts       md、html、txt
    csv.ts        csv、jsonl
    files.ts      经端口的目标
  http.ts
  script.ts
  llm.ts
  index.ts
```

依赖方向：`core`、`expr`、`formula`、`template`、`ports` ← `tools` ← `engine`、`gateway`。工具之间不互相依赖，只有 render 的几个文件在目录内互相引用。

## 工具接口

```ts
interface Tool {
  name: string;
  run(call: ToolCall): Promise<ToolResult>;
}
```

工具不解析 XML、不做语义检查，那些在编译期完成。工具拿到的是编译后的步骤节点，里面已经是函数与声明。

## 各工具的要点

| 工具 | 输入 | 处理 | 输出 |
| --- | --- | --- | --- |
| sql | `node.renderSql(inputs)` → 语句；`node.tables` | 权限校验 → `ports.query.query` → 截断判断 | 主产物 `out`：table |
| formula | 绑定里的表格 | `runFormula`，算子里引用 `from` 的步骤名取表 | `out`：table |
| expr | `node.expr(scope)` | 求值，按 `out` 校验类型 | 声明的产物 |
| protocol | `node.call`、`node.args(inputs)` | `rt.callProtocol(id, alias 或 version, args)` | 被调协议的输出 |
| render | `node.to`、模板或工作表声明 | 文本目标本地渲染；文件目标走 `ports.render` 再 `ports.artifacts.put` | `out`：text 或 file |
| http | `node.request(inputs)` | 白名单 → 凭据 → `ports.http.send` | `out`：json、text 或 file |
| script | `node.code` | `ports.sandbox.run` → 按 `out` 校验 | 声明的产物 |
| llm | `node.prompt(scope)` | `ports.llm.complete` | `out`：text |

### sql

0. 正文二选一：`<query>`（声明式）在编译期由 `src/query/sql.ts` 按数据源方言转写成 SQL 模板，与手写 `<sql>` 走同一条后续路径（SQL 模板编译、静态检查、表列登记、运行期渲染）。SQL 仍然只在数据源执行。语法、转写规则与方言差异见 `协议设计/DSP协议2.0设计稿.md` 的 7.1.1。`<query>` 里时间区间（`range`）的绝对写法两端都包含；边界与比较值里表达式和文字混着写时并成一个 `concat(…)` 表达式，渲染出来才是带引号的文本（`range` 的边界一律如此）。
1. 权限：`ports.permission.check({ principal, tables })`。没有权限端口时，按章程“安全默认拒绝”，在开发模式下可显式放行（`rt.devNoPermissionCheck`，只在测试里出现）。
2. 截断：`maxRows = min(步骤的 maxRows, 平台上限)`；向上游请求 `maxRows + 1`，但不超过平台上限。上游返回平台上限的行数时，标记“可能截断”。
3. 行数计数交给引擎的运行上下文。

### formula

- 当前表初始为 `from` 里第一个表格产物。
- `join` 的 `left`、`right`、`union` 的 `with` 是引用名，取绑定里的表格。`join` 从这两张表重新开始，前面算子的结果不延续：`left`、`right` 都是必填，缺了时的修复提示里说明这一点。
- 输入带截断标记时：join、aggregate、pivot、unpivot 报 `TRUNCATED`；select、filter、sort、limit、derive 允许（只是展示明细）。

### expr

类型校验：`table` 要求值是 Table；`json` 任意；`text` 要求字符串；`file` 要求 FileRef。`fields` 只校验顶层键存在与基本类型。

### protocol

引擎提供 `rt.callProtocol`：用同一个执行器运行被调协议，主体沿用当前主体，触发方式记为“被调用”。深度与环在编译期检查，运行期再防一次（深度计数器）。

### render

- `md`、`html`、`txt`：`compileTemplate(node.template, { escape })`。`html` 的转义是 HTML；`md`、`txt` 不转义，但 `md` 目标里来自数据的值已经由 Markdown 子集转义。
- `csv`：RFC 4180，UTF-8 带 BOM，CRLF；防公式注入。
- 文件目标：`ports.render.targets()` 不含该目标时报 `TOOL`，说明“渲染目标未启用”。成功后 `ports.artifacts.put`，得到 FileRef。

### http（契约与桩）

1. 白名单：`ports.outbound.check(url, effect)`；`write` 直接拒绝。
2. 凭据：`node.auth` 存在时 `ports.credentials.resolve(ref)`，把结果放进请求头。`caller:` 前缀且主体不是调用者时报 `FORBIDDEN`。
3. `caller:cookie` 只转发单点登录那一个 Cookie，由凭据端口决定是哪一个。
4. 响应：状态码 2xx 才成功；4xx、5xx 归为可重试与否两类；响应体超过 `maxBytes` 报 `LIMIT`。
5. 产物类型：默认 json（解析失败的报 `TOOL`）；声明 `text`、`file` 时按声明。

### script、llm（契约与桩）

端口不可用时报 `TOOL`，错误信息说明能力未启用。可用时按规格执行。

## 测试策略

每个工具一个测试文件，全部用假端口：假查询端口按 SQL 文本里的表名返回固定表格，并能模拟截断、超时、拒绝；假沙箱直接 `eval` 一个受控函数；假出站端口返回固定响应。http、script、llm 的测试只验证契约：调用了哪个端口、带了什么、拒绝时是什么错误。


## 对接契约修订（2026-12-28，决策 D142–D150）

`tools/sql.ts` 的权限与截断两处收紧：

- 权限：优先走 `DataPermissionPort.authorizeSql`（平台 SQL 重写，行级/维度条件在重写语句里）；**放行必须同时给出要执行的语句**（重写后的或原句），只回「允许」不给语句按适配器协议错误拒绝执行；数据源登记 `requiresSqlRewrite` 时适配器没实现 `authorizeSql` 一律拒绝，禁止回退表级 check。
- 截断：`QueryResult.truncated` 给了信它；没给保留「多取一行」与上限取满的保守判断；上限按 步骤/平台/数据源 三者取小（`datasourceMaxRows`）。
- 测试：`test/integration-contract.test.ts` 专项 22 项（重写、拒绝、fail-closed、回退、禁止回退、空语句、截断标记、9999/10000/10001 边界）。

## 3.9 评审整改第二弹设计（2026-12-30，D176）

join.ts 建完右表哈希桶后：cardinality 是 one-to-one/many-to-one 时扫桶，长度大于 1 的桶取第一行的键列值拼成「列=值（N 行）」报 FormulaError（最多列 5 组）。不声明或 one-to-many 保持多条匹配展开。
