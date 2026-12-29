# 设计 002：表达式、模板与执行引擎

## 模块与文件

```
src/expr/
  decimal.ts      十进制定点数
  ast.ts          语法树类型
  lexer.ts        词法
  parser.ts       优先级爬升解析
  values.ts       取值规则：空值传播、比较、成员访问
  functions.ts    已登记的函数（数字、字符串、日期、列表）
  compile.ts      语法树 → 闭包；对外入口
  errors.ts       ExprError
  index.ts
src/template/
  parse.ts        把模板切成文本、输出、控制块、分片
  compile.ts      → 闭包
  escape.ts       HTML 转义、SafeHtml
  helpers.ts      模板助手：num、pct、date、json、md、table、column、seriesBy、image
  markdown.ts     Markdown 子集 → HTML，只产出白名单标签
  index.ts
src/engine/
  runtime.ts      一次运行的上下文：产物、运行信息、计数器、事件
  executor.ts     调度：依赖、并发、控制结构、超时、重试、失败策略
  limits.ts       行数、单元格、字节、节点、调用次数的上限
  trace.ts        轨迹
  types.ts        Tool、ToolCall、ToolResult
  index.ts
```

依赖方向：`core` ← `expr`、`formula`、`template` ← `protocol`、`engine` ← `tools`。模板依赖表达式；formula 通过注入的求值器使用表达式。

## 表达式

### 语法

```
表达式   := 三元
三元     := 逻辑或 ( "?" 表达式 ":" 表达式 )?
逻辑或   := 逻辑和 ( "||" 逻辑和 )*
逻辑和   := 位或 ( "&&" 位或 )*
位或     := 相等 ( "??" 相等 )*
相等     := 关系 ( ("=="|"!="|"==="|"!==") 关系 )*
关系     := 加减 ( ("<"|"<="|">"|">=") 加减 )*
加减     := 乘除 ( ("+"|"-") 乘除 )*
乘除     := 一元 ( ("*"|"/"|"%") 一元 )*
一元     := ( "!"|"-"|"+" ) 一元 | 后缀
后缀     := 主 ( "." 标识符 | "?." 标识符 | "[" 表达式 "]" | "?." "[" 表达式 "]" | 调用 )*
主       := 数字 | 字符串 | true | false | null | 标识符 | "(" 表达式 ")" | 数组 | 对象
调用     := 标识符 "(" (表达式 ("," 表达式)*)? ")"
```

标识符黑名单：`__proto__`、`constructor`、`prototype`。函数只认登记表里的名字。

### 求值规则（values.ts）

| 运算 | 规则 |
| --- | --- |
| 算术 | 两侧转成 Decimal；任一侧为 null、非数值则结果为 null；除零、模零为 null |
| 比较 | 两侧同类才比较（Decimal、字符串、布尔）；任一侧为 null 则 null |
| 相等 | 严格；`==` 与 `===` 相同；null 与 undefined 互相相等 |
| 逻辑 | 按“是否为空或假”判断：null、undefined、false、Decimal 零、空串为假；`&&`、`\|\|` 返回操作数本身；`??` 左侧为 null 时取右侧 |
| 成员访问 | 对象为 null 时结果为 null；数组点 `.length` 可用 |
| 下标 | 越界或对象为 null 时结果为 null |
| 加号 | 两侧都是数值做加法；任一侧是字符串做拼接（null 当空串）；否则 null |

### Decimal（decimal.ts）

内部是 BigInt 定标整数（18 位小数）加一个是否为空的标记。38 位有效数字上限。提供 `from`、`add`、`sub`、`mul`、`div`（半偶舍入）、`mod`、`cmp`、`neg`、`abs`、`round`、`toNumber`（超过 15 位有效数字返回 null）、`toString`、`toJSON`（能转就转数字，否则字符串）。JS 的 `number` 与数值字符串在参与算术时转成 Decimal；`Infinity`、`NaN` 视为 null。

### 函数（functions.ts）

| 类别 | 函数 |
| --- | --- |
| 数学 | `abs`、`round`、`floor`、`ceil`、`min`、`max`、`sum`、`avg`、`coalesce` |
| 字符串 | `len`、`upper`、`lower`、`trim`、`substr`、`split`、`join`、`replace`、`includes`、`startsWith`、`endsWith`、`concat` |
| 日期 | `date`（ISO 字符串转毫秒）、`dateFormat`（毫秒按格式与时区转字符串）、`addDays`、`addMonths`、`diffDays`、`year`、`month`、`day` |
| 期间 | `periodStart(grain, last, offset?, complete?)`、`periodEnd(…)`：相对时间的边界，取协议的运行时钟（`ctx.now`，按协议时区；引擎给的是 ISO 文本，Date、毫秒数也认），默认只算已经走完的整期；`offset` 是整个窗口再往前挪的期数。`<query>` 的 `<range>` 与手写 SQL 用的是同一个实现。读不到运行时钟才用系统时钟 |
| 列表 | `sumBy`、`avgBy`、`filterBy`、`sortBy`、`groupBy`、`pluck`、`unique`、`first`、`last`、`flatten`、`keys`、`values` |
| 输出 | `num`、`pct`、`json`、`table`、`column`、`seriesBy`、`md`、`image` |

`substr(s, start, length)` 的起点从 1 起，与 SQL 的 SUBSTR 一致（起点小于 1 或长度不大于 0 得到空串）。原因：`<query>` 把表达式原样翻成 SQL 推到数据源，同一个表达式在数据源上和在内存里必须算出同一个结果。

函数表是封闭的，模块初始化时登记，运行期不能增删。

## 模板

把源文本切成片段：文本、`{{ 表达式 }}`、`{{#if}}`、`{{else}}`、`{{/if}}`、`{{#each}}`、`{{/each}}`、`{{> 分片 名=值…}}`。编译成闭包，表达式预编译。`{{#each}}` 体内，当前项的字段合并进作用域，`item`、`i` 也可用。分片登记表：`layout`（平台版式）。值渲染器默认是“转义后输出”；传入自定义渲染器时（SQL 用）走自定义。

转义：HTML 模式转义 `& < > " '`；文本模式不转义。`SafeHtml` 是一个只带 `value` 的类，只有 `md`、`table`、`layout` 这些登记过的助手能产生它。

Markdown 子集（markdown.ts）：标题、段落、无序列表、有序列表、表格、粗体、斜体、行内代码、链接、图片。原始 HTML 一律转义。链接只放行 http、https、相对路径。

## 执行引擎

### 类型

```ts
interface Tool {
  name: string;
  run(call: ToolCall): Promise<ToolResult>;
}
interface ToolCall {
  stepId: string;
  node: PlanNode;                 // 该步骤的编译结果
  inputs: Record<string, unknown>;
  bindings: Record<string, unknown>;   // 依赖的产物，按步骤名与 in 绑定
  rt: Runtime;                    // 端口、主体、上限、时钟、时区、请求号、中止信号、日志、事件
}
interface ToolResult {
  products: Record<string, unknown>;    // 产物名 → 值
}
```

### 调度（executor.ts）

1. 按声明顺序遍历计划节点；步骤节点在它的 `from` 依赖全部完成后进入就绪队列。
2. 就绪队列按并发上限并行执行。
3. 控制结构在到达时求值：`choose` 只走一个分支；`parallel` 的分支并发；`forEach` 与 `repeat` 逐项或逐轮执行循环体，循环体内的步骤每轮重新执行，产物按轮累积成数组。
4. 每个步骤外面包一层：超时、重试、失败策略、运行信息、上限核算、事件。
5. 取消：一个 AbortController 贯穿整次运行；步骤超时用步骤级的控制器。

### 上限（limits.ts）

| 上限 | 检查时机 | 超限错误里附带的建议 |
| --- | --- | --- |
| 行数（单源） | sql 步骤返回后 | “在 SQL 里聚合，或用 repeat 分批” |
| 内存表行数、单元格、字节 | 每个产出表格的步骤之后 | “把计算下推到数据源；同源的表并成一条 SQL” |
| 节点数、数据源调用数、出站调用数 | 每次调用前 | “减少步骤数” |
| 总时长 | 每个步骤结束后 | — |

### 截断

sql 工具向上游请求 `maxRows + 1` 行（不超过平台上限）。返回行数大于 `maxRows` 即为截断：截掉多余的行，标记 `truncated`。`onTruncate="error"` 的步骤直接报 `TRUNCATED`；`allow` 的继续。formula 的 join、aggregate、script 遇到输入表带截断标记时报 `TRUNCATED`。

### 轨迹（trace.ts）

每次运行一条：运行号、服务与版本、触发方式、主体标识（不含凭据）、状态、起止时间、每个步骤的运行信息、数据源与出站调用次数、错误。不记录任何产物的原始行；调试模式下额外保留每步最多 100 行样本。

## 测试策略

- 表达式：每个运算符与规则有用例；拒绝项每个一个；解析器做性质测试（随机生成的 AST 序列化后再解析，求值结果相同）。
- Decimal：与整数 BigInt 的已知结果对照；半偶舍入的边界；38 位溢出。
- 模板：四种块、转义、SafeHtml、值渲染器、长度上限、Markdown 子集的每种子集与注入用例。
- 引擎：用假工具（按固定时延与固定结果）测并发度、超时、重试、三种失败策略、四种控制结构、截断、上限、取消、事件顺序。全部用 `node:test` 的模拟定时器或短时延。


## 对接契约修订（2026-12-28，决策 D142–D150）

执行引擎本身不改；与对接契约相关的两处事实记在这里：

- sql 步骤的执行顺序仍是 渲染 → 权限（authorizeSql 重写 / 表级 check）→ 查询 → 截断判断；权限拒绝即不执行（fail-closed）。
- 截断判断的上限取 步骤声明、平台上限与数据源上限（`datasourceMaxRows`）三者的最小值；适配器回传的 `truncated` 标记优先于启发式。
- 宿主前缀（`DSP_BASE_PATH`）只影响网关交付与控制台路由，不进引擎。

## 2.9 评审整改设计（2026-12-29，D168/D170/D173）

- **D168 写替身**：`ExecutionRequest` 加可选 `stubWrites`；执行器看到它时把 `ports.http` 换成记录替身——effect 为 write 的请求记下 method/url/body 并返回成功，绝不外发。`acceptance.ts` 固定 `allowWrites:false + stubWrites:true`；记录进 trace（可选字段 `stubbedWrites`），验收测试可用计数端口断言真实发送为 0。
- **D170 回退**：`ServiceRecord` 加可选 `activeBefore`（切换时由 switch 写入）。`rollback` 目标 = activeBefore：存在、兼容且验收通过才切换；不可用时报错并列候选（旧数据没有 activeBefore 时按旧逻辑往下找，保证兼容迁移）。
- **D173 候选预跑**：`PlanCatalog` 加 `setCandidate(serviceId, plan)`/`clearCandidate`——lookup 对「跟随生效版本」的引用（没给版本号、别名是 stable/缺省）返回候选计划。`activate` 在切换前：对启用的直接依赖方逐个 setCandidate → 跑其验收 → clearCandidate；任一失败则中止激活，报依赖链与失败步骤。固定版本引用不参与。
