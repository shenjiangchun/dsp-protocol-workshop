# 设计 001：协议的解析、校验与编译

## 模块与文件

```
src/protocol/
  model.ts        协议的类型模型（与 XML 一一对应）
  load.ts         XML → 模型。只做形状：必填、枚举、属性类型
  structure.ts    结构规则：工具与步骤体匹配等 XSD 表达不了的形状规则
  refs.ts         引用解析：步骤、产物、入参
  graph.ts        依赖图：成环检测、拓扑序、互斥分支
  exprcheck.ts    表达式与模板的编译期检查（委托给表达式模块）
  sql.ts          SQL 模板渲染、单条语句约束、字面量类型
  sqlrefs.ts      从 SQL 提取表与列
  rules.ts        语义规则清单（注册项、密级、触发方式、激活资格）
  compile.ts      模型 + 运行环境 → 编译计划
  index.ts
```

依赖方向：`core` ← `xml`、`formula`、`expr` ← `protocol`。协议模块不依赖引擎、工具、网关。

## 流水线

```
XML 文本 ─parseXml→ XmlElement ─load→ ProtocolDoc ─structure→ 问题列表
                                                     └─graph/refs/exprcheck/sql/rules→ 问题列表 + 告警
                                                     └─compile→ Plan
```

对外三个入口：

```ts
loadProtocol(xml: string): LoadResult            // { doc?: ProtocolDoc; errors: Issue[] }
validateProtocol(doc: ProtocolDoc, env: CheckEnv): ValidationReport
compileProtocol(doc: ProtocolDoc, env: CheckEnv): Plan   // 内部先 validate，有错误即抛
```

`CheckEnv` 是校验时需要的登记信息：数据源目录、已登记的表与列、已注册的工具、渲染目标、凭据来源、出站白名单、沙箱与大模型是否可用、平台策略。

## 路径约定

`path` 定位到 XML 元素：`flow/step[@id='summary']/derive[2]`、`inputs/param[@name='months']`、`expose/api[1]`。控制结构里：`flow/choose/when[1]/step[@id='series']`。加载时把每个模型节点的 `path` 与 `line` 记下来。

## 结构规则（structure.ts）

| 规则 | 错误码 |
| --- | --- |
| `step.tool` 已知时，步骤体必须匹配：sql↔`sql`；formula↔至少一个算子；expr↔`expr`；script↔`code` 且至少一个 `out`；http↔`request`；render↔`to`；llm↔`prompt`；protocol↔`call` | SCHEMA |
| 不属于该工具的步骤体元素不得出现 | SCHEMA |
| sql 必须有 `datasource` | SCHEMA |
| script 的 `capabilities` 只能为空或 `compute` | SCHEMA |
| 属性值里出现运算符（`<`、`>`、`&&`、`\|\|`）而该属性不是字面量属性 | SCHEMA，提示“表达式写到子元素正文里” |

## 语义规则（refs、graph、exprcheck、sql、rules）

| 规则 | 错误码 |
| --- | --- |
| 引用存在；`inputs.名` 只对 file 类型入参有效 | SEMANTIC |
| 依赖不成环；步骤名唯一（`choose` 的互斥分支之间允许同名，且产物列集合须一致） | SEMANTIC |
| 表达式可编译；引用的名字在作用域内（入参、`from` 的步骤名与 `in` 的名字、`item`、`i`、`ctx`、`inputs`） | EXPR |
| SQL 模板可编译；渲染样例入参后满足单条语句约束；不含 `:标识符` 与 `-- @if` | SQL |
| SQL 引用的表都已登记 | SEMANTIC |
| 非 GET 请求已声明 `effect` | SEMANTIC |
| `url` 的协议与主机是字面量且在白名单内 | SEMANTIC |
| 凭据来源已登记；`caller:` 只用于 `auth="sso"` 的接口触发，且协议不能有 `schedule` | SEMANTIC |
| 大模型：协议密级不是机密；输出只流向 outputs 与 render 的模板 | SEMANTIC |
| 渲染目标已登记 | SEMANTIC |
| `outputs` 里每个接口最多一个 `content` 输出；`returns` 指向的输出存在；有接口时每个 `content` 输出都要被某个接口的 `returns` 指向（否则直接调用永远拿不到它，`CONTENT_UNRETURNED`） | SEMANTIC |
| formula 的 join 两侧来自同一个数据源 | 告警 |
| 协议事实里补一条：配了 `cacheTtl` 却缓存不了（表达式引用了 `ctx.now`、`ctx.requestId`；结果依赖调用者；有下载类输出），附改法（`CACHE_INEFFECTIVE`，判断与网关算缓存键的一致） | 告警 |

## 编译计划（compile.ts）

```ts
interface Plan {
  protocolId: string;
  inputs: InputSchema;                       // 名字、类型、必填、默认值、范围
  nodes: PlanNode[];                         // 步骤与控制结构，顺序即声明顺序
  outputs: OutputPlan[];                     // 名字、来源、交付方式、媒体类型
  expose: ExposePlan[];                      // 接口（含入参映射）、MCP、定时
  policies: ResolvedPolicies;                // 协议声明与平台策略取更严者
  facts: ProtocolFacts;                      // 风险等级、是否依赖调用者身份、MCP 资格、是否需要第二人激活、是否可激活及原因
}
```

`PlanNode` 里每个表达式都是编译后的函数：`test(ctx)`、`value(ctx)`、`renderSql(ctx)`、`renderTemplate(ctx)`。表格类算子保留声明形式，由 formula 模块在运行时执行。

编译需要 `ExpressionRuntime`：

```ts
interface ExpressionRuntime {
  compile(src: string, info?: { maxNodes?: number }): (scope: Record<string, unknown>) => unknown;
  compileTemplate(src: string): (scope: Record<string, unknown>) => string;
}
```

## SQL 处理（sql.ts）

1. 用模板引擎的文本模式渲染 `{{#if}}`、`{{#each}}`，但 `{{ 表达式 }}` 走字面量渲染：整数、字符串、布尔、日期、null、数组。
2. 字符串字面量：字符集限定为字母、数字、下划线、连字符、点、空格、冒号、汉字与常见标点；按方言转义单引号；含反斜杠或控制字符直接报错。
3. 单条语句约束：去掉首尾空白与结尾分号后，字符串与注释之外不得有分号；不得以 `--` 行注释结尾；必须以 SELECT 或 WITH 开头。
4. 渲染后的语句里不得再有 `{{`。

## 表与列的提取（sqlrefs.ts）

1. 把语句扫一遍，标记字符串字面量、引号标识符、`--` 与 `/* */` 注释、括号深度；只看深度为 0 的标识符。
2. 记录 `WITH 名字 AS` 定义的 CTE 名，后续排除。
3. 在 `FROM`、`JOIN` 之后取表名：支持 `模式.表`；`FROM a, b`；遇到 `(` 跳到匹配的右括号。
4. 列：对每张提取到的表，用它登记的列名在语句的标识符里做精确匹配。

## 测试策略

- 样例回归：把 `协议设计/examples` 的 11 个文件复制到 `dsp/test/fixtures/protocols/`，全部通过加载与校验。
- 负例：每个规则至少一个用例，断言错误码、`path`、`hint` 存在。
- SQL：字面量渲染逐类型断言；单条语句约束的每个拒绝项；表列提取对含子查询、CTE、注释、字符串的语句断言。
- 属性测试：随机生成入参，渲染后的语句不含 `{{`、`:标识符`，且字符串字面量外的引号成对。
- 交叉校验：开发期用 `协议设计/validate_examples.py`（XSD）与本模块的结构规则同时校验样例，结果一致。


## 对接契约修订（2026-12-28，决策 D142–D150）

- 编译计划里 sql 步骤的正文新增两个可选字段（`protocol/plan.ts`）：
  - `datasourceMaxRows`：数据源的行数上限（平台侧截断点）；编译期从校验环境的数据源登记（`CheckEnv.datasources`）取，运行期截断判断按它取小。
  - `requiresSqlRewrite`：数据源要求 SQL 重写鉴权（行级/维度权限只能靠重写落实）；运行期权限适配器必须实现 `authorizeSql`，禁止回退表级 check。
- 依据：内网评估报告 P0-1/P0-3 与外网修复包；`compile-body.ts` 的 `sqlBody` 在编译期把这两个字段盖上。
- 测试：`test/integration-contract.test.ts`（重写、禁止回退、空语句拒绝、9999/10000/10001 边界）。

## 完成情况（补充，2026-12-28 晚）

对接契约修订后全量测试 dsp 2022 项 0 失败（见验证报告第十节）。

## 1.10 评审整改设计（2026-12-29，D169/D172/D174）

- **D172 行字段收紧**：`exprcheck.ts` 在 `checkExpressions` 里先算一份「步骤输入列集」：产出物声明了 `fields` 用声明的列名；声明式 `<query>` 步骤用 dim/bucket/agg/win 的名字；formula 步骤的输出列 = from 引用列的并集 ∪ 派生名。引用全部可知时，filter/derive 的表达式用 `allowedNames` 严格核对；任一上游不可知则回退放行（动态结构不能在编译期杜撰）。未知名字且与已知列编辑距离 ≤2 时，把相近列名写进提示。
- **D169 兼容扩展**：`compat.ts` 的 `compareOutputs` 增加：输出两边的声明字段（解析 `fields` 词法）比较列名与类型——删除/改名/改类型报破坏，新增可选列不报；`expose` 逐条比：api 的 method+path、mcp 的 tool 名，变化即破坏。未声明字段时不比（不误报）。
- **D174**：夹具 02/04 的 `tests` 段挪到 `expose` 之后；设计稿样例 10 的表述改为「可编译、须第二人激活」。

## 1.11 评审整改第二弹设计（2026-12-30，D176）

join 元素加可选 `cardinality`（one-to-one/many-to-one/one-to-many）：shape.ts ATTRS、load.ts、compile-body.ts 原样带进计划；XSD 加 JoinCardinalityType 与 join 上的属性，两套校验一致。
