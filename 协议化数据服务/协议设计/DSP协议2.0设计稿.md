# DSP 协议 2.0 设计稿

2026-12-26 定稿。依据见 `..\sdd\decisions.md`。同日补充：声明式查询 `<query>`（7.1.1）、期间函数与相对时间、缓存按天分开。

| 文件 | 说明 |
| --- | --- |
| `dsp-protocol-2.0.xsd` | 结构定义（规约）。只约束形状 |
| `examples\01–12*.dsp.xml` | 十二个场景样例，全部通过结构校验与语义规则检查 |
| `validate_examples.py` | 校验脚本：结构校验加语义规则 |

## 0. 一页看懂

一份协议描述一个数据服务。模型只写五段，其余由系统补全；流程由步骤组成，步骤只有一种格式。

| 项 | 结论 |
| --- | --- |
| 计算分三层 | 数据源 SQL；表达式与 formula；脚本。不做内存 SQL，不用 DuckDB |
| 查数据怎么写 | 首选 `<query>`：说清查哪张表、分组、聚合、筛选、排序、取多少，内核按数据源方言转写成 SQL。表达不了才手写 `<sql>` |
| 工具 | 八个：sql、formula、expr、script、http、render、llm、protocol |
| 模型写哪几段 | meta、inputs、flow、outputs、expose。其余段可选 |
| 产物类型 | 表格、JSON、文本、文件 |
| 步骤间引用 | `步骤名` 或 `步骤名.产物名`；依赖只在 `from` 一处声明 |
| 表达式 | JS 表达式子集，写在子元素的正文里；属性里只放标识与字面量 |
| 模板 | 一套语法贯穿 SQL、提示词、Markdown、HTML |
| 数值 | 十进制定点；空值按 SQL 规则传播 |
| 凭据 | 只写引用，不写值 |
| 鉴权 | 入站、运行身份、出站三个方向；运行身份由触发方式决定 |
| 触发方式 | 接口、MCP、定时 |
| 控制结构 | 条件、遍历、重复、并发 |

## 1. 设计原则

1. **能在数据源算的，不拿到内存算。** 重计算交给数据源的一条 SQL；必须做内存计算时先用表达式与 formula，仍不够再用脚本。脚本是需要沙箱的最高风险节点，数量应当最少。
2. **产物只有四种类型，步骤之间只传产物。** 图表、页面、报告都是文件或文本。
3. **步骤只有一种格式。** 属性分三类：编排、守卫、工具主参数。每个工具一个正文元素。
4. **契约写在协议里，实现写在代码里。** 步骤的来源、脚本的出入参、凭据的引用、产物的声明都在 XML 里，可以提前校验。
5. **模型要写的东西越少越好。** 默认值由系统补，内部编号由系统查，验收用例由用户认可的那次调试固化。
6. **一种语法。** 表达式只有一种，模板只有一种，SQL 里的动态片段也用模板。
7. **安全默认拒绝。** 未声明的能力、未登记的地址、未登记的凭据一律拒绝。写操作与匿名访问默认关闭。
8. **封闭与开放分开。** 控制结构、产物类型、交付方式、操作性质、算子是封闭的；工具名、渲染目标、凭据名是开放的，由语义检查对照已登记项。

## 2. 计算三层怎么选

| 层 | 用什么 | 典型场景 |
| --- | --- | --- |
| 一 | 数据源上的一条 SQL：`<query>` 转写出来的，或手写的 | 过滤、聚合、窗口函数、排名、占比、取前 N |
| 二 | 表达式、formula、expr | 跨数据源的关联与汇总；比值；JSON 拍平与造型；透视；小表之间的胶水 |
| 三 | 脚本 | 需要循环与分支的算法；formula 表达不了的逻辑 |

规则：

- 同一数据源的关联必须并成一条 SQL。formula 关联两侧同源时，激活时告警并要求合并。
- 单个数据源一次最多取一万行（平台上限）。超过就在 SQL 里聚合，或用 repeat 分批。
- 一次执行的内存表按峰值行数 5 万、单元格 100 万、字节 64MB 三个指标封顶；超限报错并附下推建议。
- 脚本第一版只能调试、不能激活；沙箱隔离验证通过后才放开。

## 3. 场景清单与覆盖

| # | 场景 | 步骤组合 | 样例 |
| --- | --- | --- | --- |
| 1 | 纯 JSON 接口（多源取数、关联、汇总） | sql ×2 → formula → 输出 | 01 |
| 2 | 同一份数据暴露为 MCP 工具 | 在 1 的基础上加 mcp | 01 |
| 3 | 导出 Excel（多个工作表） | protocol → sql → render xlsx | 02 |
| 4 | 导出 CSV | sql 或 formula → render csv | 写法同 3 |
| 5 | Markdown 报告 | protocol → render md | 03、07 |
| 6 | HTML 页面或报告 | render md → render html | 03 |
| 7 | PDF | render html → render pdf | 03 |
| 8 | ECharts 图导出 PNG 或 SVG | sql → render png | 04 |
| 9 | 分析：统计加文字解读 | sql（窗口函数）→ llm | 06 |
| 10 | 调内部接口并透传触发者 Cookie | http（caller:cookie） | 05 |
| 11 | 用平台保管的密钥调外部接口 | http（secret:） | 08、10 |
| 12 | 外部接口数据与库表关联 | http → formula unnest → formula join | 05 |
| 13 | 分页拉取、轮询 | repeat | 10 |
| 14 | 回写外部系统 | http POST（effect="write"） | 10 |
| 15 | 上传名单与库表比对 | file 入参 → formula join | 09 |
| 16 | 定时生成并推送 | schedule + deliver | 07 |
| 17 | 复用已有服务 | protocol | 02、03、07 |
| 18 | 分支、并发、遍历 | choose、parallel、forEach | 08 |
| 19 | 自定义算法 | script | 11 |
| 20 | 只供其他协议调用的内部件 | 省略 expose | 规则 |

第一版不覆盖、已留扩展位的：事件触发、消息队列、流式输出与异步执行、PPT、邮件与即时消息直发、需要计算签名的接口（凭据登记时带上使用方式）、Python 脚本。

## 4. 协议总览

| 段 | 谁写 | 回答的问题 |
| --- | --- | --- |
| `meta` | 模型 | 是什么：名称、说明、标签。负责人与风险等级由系统写入 |
| `intent` | 模型，可选 | 回答什么：原始问题与改写问法 |
| `inputs` | 模型 | 输入什么：入参即对外契约 |
| `semantics` | 系统推导，可选 | 依赖什么语义：指标、维度、术语 |
| `flow` | 模型 | 怎么算：步骤与控制结构 |
| `outputs` | 模型 | 输出什么：每个输出来自哪个产物、怎么交付 |
| `expose` | 模型，可选 | 怎么触发；省略表示只在控制台用 |
| `policies` | 可选 | 受什么约束：超时、行数、调用次数、缓存、时区 |
| `tests` | 可选 | 如何验证。激活前至少一个用例且全部通过，可由调试一键固化 |
| `provenance` | 系统 | 从哪里来 |

根元素只有 `id` 是必填。版本号由系统在保存时分配，`schemaVersion` 默认 2.0。

## 5. 步骤的统一格式

```xml
<step id="summary" tool="formula" from="monthly,target" timeout="5s"
      retry="2" retryOn="timeout,5xx" onError="abort" fallback="backup">
  <in  name="items" from="base.items"/>
  <out name="meta"  type="json" fields="generated_at:string,row_count:integer"/>
  <!-- 工具正文：sql、若干算子、expr、code、request、template、prompt、call -->
</step>
```

| 属性 | 作用 | 适用 |
| --- | --- | --- |
| `id` | 步骤名，全流程唯一；互斥分支里的同一逻辑产物可以同名 | 全部 |
| `tool` | 工具名 | 全部 |
| `from` | 依赖，逗号分隔。每个依赖的主产物以步骤名为名绑定到本步骤 | 全部 |
| `timeout`、`retry`、`retryOn`、`onError`、`fallback` | 超时、重试次数、可重试的错误类别、失败策略、备用步骤 | 全部 |
| `datasource` | 数据源，必填 | sql |
| `maxRows` | 行数上限 | sql |
| `onTruncate` | 结果被截断时的处理：报错（默认）或允许 | sql |
| `to` | 渲染目标 | render |

### 5.1 产物

| 类型 | 含义 | 默认产物 |
| --- | --- | --- |
| `table` | 表格，列有序 | sql、formula |
| `json` | 任意结构化数据 | http、expr、protocol |
| `text` | 带媒体类型的文本 | render 的文本目标 |
| `file` | 产物库里的文件 | render 的文件目标 |

每个步骤还自带运行信息：行数、是否截断、耗时、尝试次数。它们通过响应头、MCP 的 `_meta` 和调试界面呈现，表达式里用 `meta("步骤名")` 取，不需要为它们写脚本。

### 5.2 引用规则

- 主产物用步骤名引用；具名产物写 `步骤名.产物名`。
- `in` 只用来改名或取具名产物。
- 表格类文件入参在流程里是 `inputs.入参名`。
- 运行期信息在表达式里是 `ctx.now`、`ctx.requestId`、`ctx.caller`。`ctx.now` 是运行时钟的 ISO 文本，由引擎注入（测试与评测可以固定）；`periodStart`、`periodEnd` 取的就是它。
- 循环：forEach 的当前项是 `item`；repeat 的轮次是 `i`，从 0 开始。循环体内步骤的产物在循环外是数组。
- **表达式和模板里能引用谁**：入参 `inputs`、`ctx`、本步骤 `from` 里的步骤、`in` 声明的名字、所在循环的 `item` 与 `i`。要用别的步骤的产物，必须先把它写进 `from`。只有一个产物的步骤直接写步骤名（表格就是行数组），写成 `步骤名.out` 在编译期报错。

### 5.3 控制结构

| 结构 | 写法 |
| --- | --- |
| 条件 | `<choose><when><test><![CDATA[ 表达式 ]]></test> … </when><otherwise> … </otherwise></choose>` |
| 遍历 | `<forEach over="表格或数组" maxIterations="50" concurrency="4"> … </forEach>` |
| 重复 | `<repeat maxIterations="50"><until><![CDATA[ 表达式 ]]></until> … </repeat>` |
| 并发 | `<parallel><branch name="…"> … </branch> … </parallel>`，最多 8 个分支 |

## 6. 表达式与模板

### 6.1 表达式

语法是 JS 表达式子集，写在子元素的正文或 CDATA 里：`when` 的 `test`、`repeat` 的 `until`、`filter` 的正文、`derive` 的正文、`expr` 的正文。

| 允许 | 不允许 |
| --- | --- |
| 字面量、标识符、成员访问、下标、可选链 | 箭头函数、循环、赋值 |
| 算术、比较、逻辑、三元 | new、this、原型链访问 |
| 对象与数组字面量 | 模板字符串、正则字面量 |
| 已登记的函数调用 | 任何未登记的名字 |

语义规则：

- **数值**是十进制定点：38 位有效、18 位小数、半偶舍入。输出时有效数字不超过 15 位才转成 JSON 数字，否则输出字符串。
- **空值**按 SQL 规则传播：null 参与算术和比较得 null，除零得 null。`==` 与 `===` 都是严格比较，null 与 undefined 互相相等。
- **表格**在表达式里是行数组。
- **函数**用字段名做参数：`sumBy(orders, "amount")`、`filterBy(orders, "region", "east")`、`sortBy(orders, "-amount")`、`groupBy(orders, "region")`、`pluck`、`unique`、`first`、`last`、`len`。另有数字、字符串、日期函数，如 `round`、`num`、`pct`、`date`、`addDays`、`diffDays`。
- 单个表达式有长度与嵌套深度上限；超限的检查会提示拆步骤。
- 空值运算符 `??` 可以与 `&&`、`||` 直接混写，不必加括号。

### 6.2 模板

| 写法 | 含义 |
| --- | --- |
| `{{ 表达式 }}` | 求值并输出，按目标格式转义 |
| `{{#if 表达式}} … {{else}} … {{/if}}` | 条件 |
| `{{#each 表达式}} … {{/each}}` | 循环，循环体内直接写字段名 |
| `{{> 分片 参数=值 }}` | 已登记的分片，例如平台版式 `layout` |

只有已登记的助手函数能产出不转义的 HTML，例如 `md(doc)` 把 Markdown 转成 HTML 片段。其余一律转义，所以不存在三重大括号。

模板助手：

| 助手 | 作用 |
| --- | --- |
| `num(值, 样式或小数位)` | 数字格式，样式如 `#,##0`、`#,##0.00`；缺省千分位、最多两位小数 |
| `pct(值, 样式或小数位)` | 比例转百分比，缺省 `0.0%` |
| `date(值, 样式)` | 按协议时区格式化，缺省 `YYYY-MM-DD` |
| `json(值, 缩进)` | 输出 JSON；十进制数有效数字不超过 15 位时是数字，否则是字符串 |
| `md(文本)` | html 目标里把 Markdown 转成安全的 HTML 片段；md 目标里原样输出 |
| `table(行, 列声明)` | 表格，按目标输出网页表格、Markdown 表格或制表符分隔文本；列声明如 `region_code:大区,amount:销售额:#,##0` |
| `column(行, 列名)`、`seriesBy(行, 类目列, 取值列[, 系列列])` | 整理数据，配合 `json` 写进图表选项 |
| `image(引用)`、`image(引用, 说明文字)` | 前者只给产物库里文件的地址，图片写法由模板自己写；后者给出当前目标的完整图片写法 |

`num`、`pct`、`date`、`table`、`image` 输出的是不转义的文本，`json` 带着数据原文、照样转义。独占一行的块标签连同它所在的那一行一起去掉，输出里不留空行。html 目标的模板不能有脚本：`script` 标签、`on*` 事件属性、`javascript:` 地址在编译时就报错。默认版式的内容安全策略是 `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:`，平台可以用自己的版式替换。

### 6.3 SQL 里的模板

平台的只读查询入口只透传语句、不带绑定参数，所以 SQL 模板里的 `{{ 表达式 }}` 渲染成类型化字面量：

| 入参类型 | 渲染结果 |
| --- | --- |
| 整数 | 数字串 |
| 字符串 | 加引号，单引号写成两个；含控制字符或反斜杠直接报错 |
| 布尔、日期 | `TRUE` / `FALSE`；`'YYYY-MM-DD'` |
| null | NULL |
| 数组 | 括号列表，用在 IN 后面，模板里写 `IN {{ inputs.名 }}`；空数组写成 `(NULL)`，永远匹配不到任何行 |

值的类型取表达式引用到的那个入参；没有引用入参时按值的运行时类型。日期范围分别引用 `.start` 与 `.end`。两个例外：复合表达式算出来的不是数值时（比如日期函数得到的 `'2026-06'`）按运行时类型写；`concat(…)` 的结果一定是文本，即使长得像数字也加引号。

```xml
WHERE  month >= {{ dateFormat(periodStart("month", inputs.months), "YYYY-MM") }}
  AND month <  {{ dateFormat(periodEnd("month", inputs.months), "YYYY-MM") }}
{{#if inputs.region}} AND region_code = {{ inputs.region }}{{/if}}
```

相对时间建议写成 `periodStart`、`periodEnd`，按协议的运行时钟每次调用时算。直接用数据库的 `current_date`、`add_months` 也能编译，但数据库的时钟与会话时区不受协议控制，结果缓存也没法按天区分；1.0 沿用下来的样例里还有这种写法，新写的协议（尤其是模型写的）不要再用。

SQL 必须是单条查询、能被包成子查询、不以行注释结尾。入口会把语句包成子查询，尾部注释会吃掉右括号。转型只许写 CAST。

## 7. 八个工具

### 7.1 sql：在数据源执行

sql 步骤的正文二选一：`<query>`（声明式，首选，见 7.1.1）或 `<sql>`（手写）。

```xml
<step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
  <sql><![CDATA[ SELECT … ]]></sql>
</step>
```

- 只能引用语义层已登记的表与列，激活期提取并存入版本，运行期按主体逐表校验。
- 取 N+1 行判断是否截断。被截断的表不能进入关联与聚合，除非步骤声明 `onTruncate="allow"`（只用于展示明细）。

### 7.1.1 声明式查询 `<query>`

模型（或人）只说“查哪张表、按什么分组、算什么、怎么筛、怎么排、取多少”，不写 SQL。内核按数据源方言把它转写成一条 SQL 模板，之后走原有的一切校验与执行：**SQL 仍然只在数据源执行**，没有内存 SQL。工具还是八个，`<query>` 只是 sql 工具的另一种正文。

```xml
<step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
  <query>
    <from table="dws_sales_region_monthly"/>
    <dim name="region_code"/>
    <dim name="month"/>
    <agg func="sum" name="sales_amt"/>
    <win func="lag" name="last_year_amt" of="sales_amt" partitionBy="region_code" order="month asc" offset="12"/>
    <where>
      <range name="month" grain="month" last="{{ inputs.months + 12 }}" format="month"/>
      <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>
    </where>
    <order by="region_code, month asc"/>
  </query>
</step>
```

| 元素 | 属性 | 说明 |
| --- | --- | --- |
| `from` | `table` | 只查一张表。多表分成几步各查各的，再用 formula 的 join 关联（还能跨数据源） |
| `dim` | `name` | 分组列，表里的一列 |
| `bucket` | `name`、`of`、`grain`、`store` | 把日期列按天、月、年归并后当作分组列；文本日期列与真正的日期类型都支持 |
| `agg` | `func`、`name`、`field`，或正文 | sum、count、countDistinct、avg、min、max。`name` 与列同名时可省略 `field`；count 不写 field 是计数；正文写算式（如 `qty * price`、条件计数），里面只能用这张表的列与 `inputs.名` |
| `win` | `func`、`name`、`of`、`partitionBy`、`order`、`offset` | rank、denseRank、rowNumber、lag、lead、runningSum、share；lag、lead、runningSum、share 用 `of` 指向一个聚合列 |
| `where`、`having` | 里放若干条件，之间是“并且” | where 在聚合之前（列是表里的列），having 在聚合之后（列是输出列） |
| `cmp` | `name`、`op`、`value` 或 `field`、`when` | eq、ne、gt、gte、lt、lte、like、notLike、contains、notContains、in、notIn、isNull、notNull；`when` 表示“给了才生效”，用来写可选入参 |
| `range` | `name`、`grain`、`last`（相对）或 `from`、`to`（绝对）、`format`、`complete` | 时间范围；`format` 是列里日期的写法（date、month、year） |
| `cond` | 正文写表达式 | 任意条件，内核翻成各方言通吃的 SQL |
| `and`、`or`、`not` | 里放若干条件，整组可带 `when` | 条件组 |
| `order` | `by="列 desc, 列"` | 排序列只能是输出列 |
| `take` | 正文写行数 | 取前几行 |

转写规则（`dsp/src/query/sql.ts`）：

- 需要时分两层：内层做 WHERE、GROUP BY、聚合、窗口；外层做 HAVING（引用别名）、ORDER BY、LIMIT。
- 窗口的排序键可以是输出列：聚合别名展开成聚合表达式，分组列追加为并列时的次序键。
- `runningSum` 用 `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`；`share` 是本行在分区内的占比，写成 `CAST(x AS DECIMAL(38, 10)) / SUM(x) OVER (PARTITION BY …)`。
- `ne`、`notIn`、`notLike`、`notContains` 把空值的行也算进来（`OR col IS NULL`）；`contains` 翻成 `LIKE CONCAT('%', 值, '%')`。
- 有 `order` 没有 `take` 时，安全起见加 `LIMIT maxRows`（默认一万）。
- 模板固定以 `WHERE 1 = 1` 开头，可选条件写成 `{{#if when}} AND …{{/if}}`；入参渲染成类型化字面量，与手写 SQL 同一套规则。
- `range` 的绝对写法 `from`、`to` **两端都包含**（闭区间）：某一年的全年在月份列上是 `from="{{ inputs.year }}-01" to="{{ inputs.year }}-12"`。边界里写了模板时并成一个 `concat(…)` 表达式，渲染出来一定是带引号的文本（列里的日期按 `format` 是文本）；表达式和文字混着写时尤其要这样，原样交给渲染器会变成 `2025-01` 这样的算式，一行都查不到。

方言之间真正不同的只有三处（`dsp/src/query/dialect.ts`）：

| | 通用 | mysql | hive | postgres、openGauss |
| --- | --- | --- | --- | --- |
| 字符长度 | `LENGTH(x)` | `CHAR_LENGTH(x)` | `LENGTH(x)` | `LENGTH(x)` |
| 真正的日期列按月归并 | `SUBSTR(d, 1, 7)` | `DATE_FORMAT(d, '%Y-%m')` | `date_format(d, 'yyyy-MM')` | `to_char(d, 'YYYY-MM')` |
| 标识符引号 | 不加 | 反引号 | 反引号 | 双引号 |

文本日期列（`'YYYY-MM-DD'`、`'YYYY-MM'`）的归并四个方言相同，都是 `SUBSTR`。相对时间不在方言差异里，见下。

**相对时间**：`range` 的相对写法与表达式里的 `periodStart`、`periodEnd` 是同一个实现。转写时它变成模板表达式 `{{ dateFormat(periodStart("month", N, 0, true), "YYYY-MM") }}`，**每次调用时按当次时钟求值**，再作为字面量写进这一次的 SQL。

- 协议里不出现写死的日期。同一份协议换一天调用，就是另一段的“近 N 个月”；编译只做一次，计划可以复用。
- 默认只算已经走完的整期：近 12 个月是 `[当月 − 12, 当月)`。要把当期算进来写 `complete="false"`。
- SQL 里不出现日期函数，不依赖数据库的时钟与会话时区；Hive、MySQL、openGauss 算出来是同一段。
- “当次时钟”是协议的运行时钟 `ctx.now`，由引擎注入（测试与评测可以固定它），内核任何地方都不读系统时钟。
- `periodStart`、`periodEnd` 的第三个参数 `offset` 是整个窗口再往前挪的**期数**，不是往前第几个窗口：`periodStart("month", 12, 1)` 只比 `periodStart("month", 12)` 早一个月。要“前一个 N 个月”这一段（同比的基数），offset 就写 N：`periodStart("month", N, N)` 到 `periodStart("month", N)`；等价的写法是把期数翻倍：`periodStart("month", 2N)` 到 `periodStart("month", N)`。
- 缓存：用了相对时间的协议可以缓存，缓存键带上协议时区里的当天，跨了日期不会命中旧结果；直接引用 `ctx.now` 的协议仍然不缓存。

刻意做小的几处：

- 单表。多表分两步再用 formula 关联。
- 表达式只出现在度量的正文与 `cond` 里。
- 聚合的算式里不能引用另一个聚合列：比值（人均、达成率）放到 formula 的 derive。
- 没有分组列时结果只有一行，不能写 `order`、`take`。
- having 只用输出列做简单比较。

什么时候手写 `<sql>`：一条语句里要关联多张表、CTE、UNION，或 having 里要用复杂算式。手写时入参写 `{{ inputs.名 }}`，可选条件写 `{{#if}}`，相对时间同样用 `periodStart`、`periodEnd`，不要用数据库的 `current_date`。

### 7.2 formula：声明式表运算

```xml
<step id="summary" tool="formula" from="monthly,target">
  <join left="monthly" right="target" on="region_code" type="left"/>
  <aggregate by="region_code">
    <column func="sum"  field="sales_amt"  as="amount"/>
    <column func="max"  field="target_amt" as="target"/>
    <column func="last" field="yoy" as="yoy" orderBy="month"/>
  </aggregate>
  <derive name="attainment"><![CDATA[ round(amount / target * 12 / inputs.months, 4) ]]></derive>
  <sort by="amount desc"/>
</step>
```

算子按书写顺序执行，前一个的输出是后一个的输入：

| 算子 | 作用 |
| --- | --- |
| `select` | 取列并可改名 |
| `filter` | 正文是条件表达式 |
| `derive` | 派生列。正文是表达式；给 `func` 时是窗口函数：lag、lead、rank、denseRank、rowNumber、share、runningSum |
| `join` | 哈希关联。两侧都有的列名，右表的改名为 `步骤名.列名` |
| `aggregate` | 分组聚合：sum、count、countDistinct、avg、min、max、first、last |
| `sort` | 稳定排序，空值一律排在最后 |
| `pivot`、`unpivot` | 行列互转 |
| `limit`、`union` | 取前几行；纵向拼接 |
| `unnest` | 把数组展开成行。当前产物是数组时省略 `field`：每个元素成为一行，元素是数组就再展开一层，是标量就包成 `value` 列。给 `field` 时展开那个字段里的数组：元素是对象就是这一行，是标量就并回父行 |

示例里目标值取 `max` 而不是 `sum`：目标表一个大区只有一行，关联到月度行之后被重复，求和会乘上月数。

`orderBy` 的方向：名次类（`rank`、`denseRank`）不写方向时按降序，最大值是第 1 名；其余（`sort`、`lag`、`lead`、`rowNumber`、`runningSum`）不写时按升序。显式写 `month asc` 或 `month desc` 都可以。

值一旦进入 formula 的运算就是十进制数：数据源返回的数值先规范成十进制，分组与关联的键按数值文本比较，所以 `1`（来自数据源）与 `1`（来自表达式）落在同一组。舍入与表达式一致，是半偶舍入：`num(1234.5, "#,##0")` 得 `1,234`，`num(1235.5, "#,##0")` 得 `1,236`。

### 7.3 expr：对一个表达式求值

```xml
<step id="report" tool="expr" from="orders">
  <out name="out" type="json"/>
  <expr><![CDATA[{ bizDate: inputs.bizDate, generatedAt: ctx.now, regions: orders }]]></expr>
</step>
```

负责 JSON 造型，取代“用模板拼 JSON”。不需要沙箱，确定性，可缓存。

### 7.4 script：自定义逻辑

```xml
<step id="index" tool="script" from="summary" timeout="5s">
  <in  name="items" from="summary"/>
  <out name="out"   type="json" fields="value:number,byRegion:array"/>
  <code lang="javascript" capabilities="compute"><![CDATA[
    export default async function ({ items }) { return { out: { … } }; }
  ]]></code>
</step>
```

- 入口：`export default async function (绑定, ctx)`。返回对象的键必须与 `out` 声明一致。
- 第一版只接受 JS；能力只能是 compute 或留空；第三方库只能用已登记的。
- 沙箱隔离验证通过前，含脚本的版本可以调试，不能激活。

### 7.5 http：调用接口

```xml
<step id="tickets" tool="http" timeout="8s" retry="2" retryOn="timeout,5xx">
  <request method="GET" url="https://crm.internal.example.com/api/v1/tickets">
    <param  name="region">{{ inputs.region }}</param>
    <header name="X-Request-Id">{{ ctx.requestId }}</header>
  </request>
  <auth cred="caller:cookie"/>
  <body media="application/json">{{ json(payload) }}</body>
</step>
```

- `url` 的协议与主机必须是字面量；地址必须登记在出站白名单里，白名单精确到主机、端口、路径前缀；不跟随重定向。
- `url` 里可以写 `{{ }}`：每个表达式的值做 URL 编码后放进地址。
- `<param>` 渲染后追加到查询串，值为空的参数不带。`<header>` 与 `<body>` 都是模板。
- `effect` 标明操作性质。省略时 GET 视为读；非 GET 必须显式声明。含 `write` 的步骤在校验期就报错（决策 D71）。
- 产物默认是 JSON。

### 7.6 render：把数据变成某种格式

| `to` | 正文 | 产物 | 第一版 |
| --- | --- | --- | --- |
| `md`、`html`、`txt` | `template` | 文本 | 内置 |
| `csv`、`jsonl` | 无正文，序列化器 | 文本或文件 | 内置 |
| `png`、`svg` | `template`，内容是 ECharts 选项 | 文件 | 渲染端口 |
| `xlsx` | `sheets` | 文件 | 渲染端口 |
| `pdf`、`docx` | 无正文，由文本转换 | 文件 | 渲染端口 |

- Markdown 默认转义、不放行原始 HTML。
- HTML 第一版不含脚本，内容安全策略为 default-src 'none'。
- 导出表格对以等号、加号、减号、@ 开头的单元格做中和。

### 7.7 llm：生成叙述或抽取结构

- 机密级禁止；秘密级只许走登记为可承接的线路。
- 输出只能流向 `outputs` 与模板。行内容包在分隔标签里并声明为数据。
- 每日调用次数与 token 数在 `policies` 里限制。含大模型的服务整体不缓存。

### 7.8 protocol：复用已有服务

- `alias` 指向被调协议的生效版本，`version` 固定版本。
- 被调协议的输出默认按原名成为本步骤的产物。
- 调用深度不超过 3，编译期检测环。
- `<arg>` 的值：整段正好是一个 `{{ 表达式 }}` 时取表达式的值，数字还是数字；否则按文本模板渲染。定时 `schedule` 的 `<arg>` 同理。
- 被调服务的每一次运行单独记一条调用记录，带调用方服务的标识（决策 D76）。

## 8. 鉴权与身份

| 方向 | 写法 | 结论 |
| --- | --- | --- |
| 入站 | `api` 的 `auth` | 第一版只做单点登录。匿名访问是全局开关，默认关 |
| 运行身份 | 不写进协议 | 接口与 MCP 是调用者；定时是服务负责人，每次触发前校验其仍有效 |
| 出站 | `<auth cred="…"/>` | 只写引用 |

| 凭据引用 | 含义 |
| --- | --- |
| `caller:cookie` | 调用者的登录 Cookie。只转发单点登录那一个 |
| `secret:名称` | 平台保管的密钥 |
| `oauth2:名称` | 平台托管的客户端凭据 |
| `service:名称` | 服务自身的身份 |
| `none` | 不带凭据 |

规则：

- **调用者的数据权限由模块执行。** SQL 以数据源账号执行，调用者身份不会自动生效。激活期提取每个 sql 步骤的表与列，运行期按主体逐表校验，拒绝即不执行。
- **Cookie 透传**只允许只读请求、只允许单点登录入站、定时触发禁用、校验 Origin。
- **缓存**：依赖调用者身份的服务默认不缓存；确需缓存按 userId 分键。
- **下载**经网关代理，逐次校验调用者权限，链接短时效并绑定用户。

## 9. 输出、交付与触发

```xml
<outputs>
  <output name="items" from="summary"/>
  <output name="file"  from="workbook.out" as="download" filename="各大区销售汇总.xlsx" ttl="7d"/>
</outputs>
<expose>
  <api method="GET" path="/v1/sales/{region}/summary" rate="120/min" returns="items"/>
  <mcp tool="sales_region_summary" description="…"/>
</expose>
```

| `as` | 含义 |
| --- | --- |
| `inline`（默认） | 放进 JSON 响应 |
| `content` | 作为响应体原样返回，带媒体类型 |
| `download` | 经网关代理下载 |

- 接口默认返回全部 inline 输出组成的 JSON；`returns` 指定作为响应体的那个输出。同一个服务可以声明多个接口，各返回一种格式。
- 路径里 `{region}` 绑定到同名入参。POST 接口的入参取自 JSON 请求体，文件入参用表单上传。
- MCP 只接收 inline 与 download 两种输出，只读，带输出结构。
- `schedule` 内含固定入参 `arg` 与推送 `deliver`。`deliver` 默认发送 `{ id, version, runAt, outputs }`；对方要求固定报文时用 `body` 指定一个输出原样发送。
- 执行模式第一版只做同步。

## 10. 治理规则

| 事项 | 规则 |
| --- | --- |
| 激活权 | 低敏、内部、秘密级且测试通过的服务，创建人可自行激活。机密、匿名、含脚本、含密钥凭据、含调用者凭据（Cookie 透传）、含大模型、用到强制评审数据源的版本须第二人激活。评审绑定协议内容哈希 |
| 升级 | 入参与输出向后兼容的变更，测试通过后单事务切换并保持激活；不兼容的变更不自动激活，依赖方重跑测试；旧版本保留可回退 |
| 版本 | 已激活版本不可变；未激活的草稿可被智能体覆盖；不提供删除 |
| MCP 资格 | 只读的 sql、formula、expr、render 服务可以注册；其余不可 |
| 写操作 | 校验期即报错，运行期也拒绝 |
| 风险等级 | 系统推导，作者只能上调。数据源可设默认密级；未分级列继承它；没有默认值按秘密处理 |
| 所有权 | 创建人即负责人；所有登录用户可调用已激活服务；只有负责人与管理员能发新版、禁用 |
| 禁用 | 先列出依赖方；运行期报“依赖已禁用” |

## 11. 校验规则

结构校验只管形状。语义检查在激活前执行，错误带路径与修复提示：

1. **引用**：`from`、`in`、`outputs`、`expect`、`join`、`union` 引用的步骤与产物都存在；依赖不成环；步骤体与工具匹配。
2. **表达式**：能解析；引用的名字都在作用域内（见 5.2），`inputs.名` 必须是已声明的入参（SQL 模板、http 地址模板、定时实参里的表达式同样检查），长度与嵌套深度在上限内。有三类名字编译期不可知，不核对：formula 行内表达式里的列名、模板循环体里的字段名、分片的参数。
3. **SQL**：能渲染成单条查询，以 SELECT 或 WITH 开头，字符串与注释之外没有分号，最后一行不以行注释结尾；只读，出现 INSERT、UPDATE、DELETE、INTO 等关键字即拒绝；不用 `:参数` 与 `::` 转型；引用的表与列都已登记；入参字面量符合类型与字符集。
4. **http**：地址在白名单内；非 GET 已声明 `effect`；`caller:` 的使用满足第 8 节。
5. **script**：语言、能力、库已登记；返回值与 `out` 一致；代码里不出现 require、import、process、eval、Function。
6. **llm**：密级允许；输出不流向确定性步骤；规模在上限内。
7. **render**：模板只调用已登记的助手与分片；图表选项不含函数。
8. **expose**：机密级默认不能暴露；每个接口最多一个 content 输出；MCP 资格符合第 10 节。
9. **tests**：激活前至少一个用例且全部通过。`<case name="…" label="…">`，`name` 是标识（小写字母、数字、连字符），`label` 是给人看的说明；入参写在 `<with><param name="…">值</param>`；断言写 `<expect from="…" rowsMin rowsMax field between equals hash/>`，`between` 是闭区间。
10. **query**（`QUERY_*`）：表已登记；至少一个输出列；名字不缺失、不重复；列都在表里；聚合的 `field` 与正文不同时给（count 可以都不给）；正文表达式能翻成 SQL；窗口列有分组列、目标聚合列与排序，lag、lead 必须分区；比较条件有值；时间范围不空、相对与绝对不混写、粒度合法；条件组不为空；`when` 不嵌套；having 引用的是输出列且查询里有聚合；单行结果不写排序与行数。转写出的 SQL 再过第 3 条 SQL 规则。

## 12. 与 1.0 的差异

| 1.0 | 2.0 |
| --- | --- |
| 12 个顶层段，模型全写 | 10 段，模型只写 5 段 |
| `data` 段的数据集加流程里的步骤 | 直接写成 sql 步骤，一个结果集只有一个名字 |
| 步骤间靠隐式的表和未定义的 `ctx` | `步骤名.产物名`；`in`、`out` 写在协议里 |
| 属性里各写各的表达式，SQL 另有 `-- @if` 指令 | 一种表达式写在正文里；一种模板贯穿全部文本 |
| echarts、html、template、export 四类工具 | 一个 render，按 `to` 区分 |
| JSON 靠模板或脚本 | expr |
| 没有 expr、unnest、unpivot、窗口函数 | 补齐 |
| 数值是双精度 | 十进制定点 |
| 没有凭据定义 | 三个方向，只写引用 |
| 输出的类型与交付方式混在一起 | 四种类型加 `as` |
| 只有接口与 MCP | 加定时；接口用 `returns` 指定输出 |
| 条件、遍历、并发 | 加 repeat |

## 13. 第一版范围

**做**：三条主线；sql、formula、expr、protocol；render 的 md、html、txt、csv；接口与 MCP（只读）；调试闭环；激活闸门。

**按端口定契约并给桩，放第二版**：script 的沙箱、http、llm、xlsx、png、svg、pdf、docx、文件入参、定时、写操作、异步执行。

## 14. 样例清单

| 文件 | 场景 | 用到的工具 |
| --- | --- | --- |
| `01-json-api.dsp.xml` | 纯 JSON 接口，同时暴露接口与 MCP | sql、formula |
| `02-excel-export.dsp.xml` | Excel 导出，两个工作表 | protocol、sql、render |
| `03-report-md-html-pdf.dsp.xml` | Markdown、HTML、PDF 三种报告 | protocol、sql、render |
| `04-chart-png.dsp.xml` | ECharts 图导出 PNG | sql、render |
| `05-api-call-cookie-passthrough.dsp.xml` | 调内部接口并透传触发者 Cookie | http、formula、sql |
| `06-analysis-insight.dsp.xml` | 统计找异常，大模型写解读 | sql、llm |
| `07-schedule-push.dsp.xml` | 每周定时生成报告并推送 | protocol、render |
| `08-control-flow.dsp.xml` | 条件、并发、遍历 | sql、formula、http |
| `09-file-input-match.dsp.xml` | 上传名单与库表比对 | sql、formula |
| `10-paged-pull-and-writeback.dsp.xml` | 分页拉取、拼报文、回写 | http、formula、expr |
| `11-script-format.dsp.xml` | 脚本的写法 | sql、script |
| `12-declarative-query.dsp.xml` | 声明式查询：与 01 是同一个服务，查数据用 `<query>` 声明而不手写 SQL | sql、formula |

样例 01 与 12 带完整的 `tests` 段。样例 10 含回写步骤，能编译出计划，但须第二人激活、不能注册为 MCP 工具（写操作默认关闭，决策 D131）；其余十一个都能编译出计划。
