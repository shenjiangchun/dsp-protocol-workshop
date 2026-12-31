/**
 * 提示词里的语言参考：协议骨架、<query>、手写 <sql>、formula、暴露与用例。只写内核真正支持的语法。
 *
 * 两种风格共用协议骨架与 formula 等部分，区别只在 sql 步骤怎么写：
 *   · query 风格（首选）：教 <query>，手写 <sql> 作为逃生口；
 *   · sql 风格（评测的对照组）：只教手写 <sql>。
 */

export type PromptStyle = "query" | "sql";

/** 协议骨架与其余各段：两种风格共用。 */
export const PROTOCOL_REFERENCE = `## 协议的骨架

一份协议是一个 <protocol>，各段按这个顺序写：

    <protocol xmlns="urn:dsp:protocol:2" id="业务域.对象.分析">
      <meta name="中文名称" description="一句话说明" tags="标签1,标签2"/>
      <inputs>…入参声明，没有就写空元素…</inputs>
      <flow>…步骤…</flow>
      <outputs>…输出…</outputs>
      <expose>…怎么暴露，可选…</expose>
      <policies cacheTtl="5m"/>        可选
      <tests>…验收用例，可选…</tests>
    </protocol>

- id 是点分的小写标识，至少两段，如 sales.region.summary、crm.activity.monthly：每段以小写字母开头，只含小写字母、数字、下划线；不能用大写、连字符、空格（Sales.Summary、sales-region 都不行）；整个 id 控制在 64 个字符以内。新建服务时自己起一个；修改已有服务时保持原 id。
- meta：name 必填；description、tags 可选；risk 可选（low、internal、secret、confidential），只能上调。
- 其余所有 id（步骤、产物、入参、列的输出名）：字母开头，只含字母、数字、下划线，最长 64 个字符；不能用连字符、点、空格（customer-rank ✗，customer_rank ✓）。
- 接口路径、说明、标签的属性值里不能出现 < 和 &。

## 入参 <inputs>

    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="enum" source="d.region.code" label="大区"/>
    <param name="keyword" type="string" label="关键字"/>

- type：string、number、integer、boolean、date、daterange、enum。
- 不写 required 就是可以不传；不写 default 时调用方不传就是空值（null）。整数、小数用 range 限制范围，格式是 "下界,上界"。
- enum 要写 source，指向语义层里登记的维度（环境信息里会给出可用的维度）。
- 入参是接口的契约：后面所有的筛选、数量都从入参来，不要写死用户给出的数——用户说“近 12 个月”就声明一个 months 入参、默认 12。

## 文件入参（type="file"）

上传名单/表格要声明文件入参：

    <param name="roster" type="file" label="客户名单" accept="text/csv" fields="customer_code:string,customer_name:string"/>

- accept 写媒体类型；fields 写解析后的列名与类型。把 inputs.roster 当表格：formula 的 from / join 写 inputs.roster，列名用 fields 声明的。含 script 的服务激活需第二人确认。

## formula 步骤：聚合之后的计算

数据源做不了的（关联、比值、占比、格式化、筛选已聚合的结果）放在 formula 步骤里，在内存里算：

    <step id="summary" tool="formula" from="monthly,target">
      <join left="monthly" right="target" on="region_code" type="left"/>
      <filter><![CDATA[ month >= dateFormat(periodStart("month", inputs.months), "YYYY-MM") ]]></filter>
      <aggregate by="region_code">
        <column func="sum" field="sales_amt" as="amount"/>
        <column func="max" field="target_amt" as="target"/>
      </aggregate>
      <derive name="attainment"><![CDATA[ round(amount / target * 12 / inputs.months, 4) ]]></derive>
      <sort by="amount desc"/>
    </step>

- from 里写上游步骤名（用它的主产物）；要取具名产物写 步骤名.产物名。算子按书写顺序执行，表达式里直接写当前表的列名。
- 算子：join（left、right、on、type=inner|left|outer、cardinality；left、right 写 from 里的名字，join 从这两张表重新开始，前面算子的结果不延续）。
  on 写两边同名的列（on="region_code"）或 左列=右列（on="project_id=project_code"），多组用逗号分隔。
  关联键只能用环境信息明确给出的表间关系/可连接边，或两边同名的业务键；环境没给关系又需要不同名列关联时不要臆测，先澄清或说明未确认。
  cardinality 说明右表键的唯一性：一个左行最多匹配一个右行时写 many-to-one 或 one-to-one；右表键重复会报错并指出键值；不写等于 one-to-many（重复键按多条匹配展开，求和会翻倍）。
  aggregate（by 是分组列；每个 column 写 func、field、as；func：sum、count、countDistinct、avg、min、max、first、last）、
  derive（新增一列）、filter（保留让表达式为真的行）、select（取列并可改名，用 <col name as/>）、sort（by="列 desc, 列"）、
  limit（count、offset 只能是写死的整数：要按入参取前 N 名，在 sql 步骤里用 having 或 <take>，或者先派生名次再用 filter）、
  pivot、unpivot、union、unnest。
- derive 的两种写法：不给 func 时正文是逐行求值的表达式，里面不能写 sum()、count() 这类聚合函数（占比、名次、累计放到 sql 步骤的 <win>）；
  给 func 时是窗口函数（lag、lead、rank、denseRank、rowNumber、share、runningSum）：share、runningSum、lag、lead 要在正文里写被计算的列，
  例如 <derive name="share" func="share"><![CDATA[ amount ]]></derive>；名次类不用正文；lag、lead、runningSum 与名次类要写 orderBy，可配 partitionBy、offset，
  例如 <derive name="rnk" func="rank" orderBy="amount desc"/>。
- 表达式语法：+ - * / %、比较 == != > >= < <=、并且 &&、或者 ||、非 !、合并 ??、三元 条件 ? 甲 : 乙；字符串用单引号或双引号；空值写作 null；
  入参写 inputs.名。带 < > && 的表达式写在 CDATA 里。
- 函数：round(x, 位数)、abs、floor、ceil、coalesce、cast(x, "number") 或 CAST(x AS number)（类型：number、integer、string、boolean、date）、len、upper、lower、trim、substr(s, start, length)、replace、includes、startsWith、endsWith、concat、
  date、dateFormat(时刻, "YYYY-MM")、addDays、addMonths、diffDays、year、month、day、periodStart、periodEnd。
- 相对时间的边界用 periodStart、periodEnd 算，每次调用时按当次时间求值：
  periodStart("month", 6) 是近 6 个完整月的第一天，periodEnd("month", 6) 是结束后的第一天（不含）；
  第三个参数 offset 是整个窗口再往前挪几期（期数，不是往前第几个窗口）：periodStart("month", 12, 1) 只比 periodStart("month", 12) 早一个月；
  第四个参数 false 表示把还没走完的当前期算进来：periodStart("year", 1, 0, false) 是今年的第一天，取年份就写 dateFormat(periodStart("year", 1, 0, false), "YYYY")。
  不要写 ctx.now：引用了时钟的结果不能缓存。
  要“前一个 N 个月”这一段（同比的基数），offset 就写 N：periodStart("month", inputs.months, inputs.months) 到 periodStart("month", inputs.months)；
  等价的写法是把期数翻倍：periodStart("month", inputs.months * 2) 到 periodStart("month", inputs.months)。

## 调用另一个服务

    <step id="summary" tool="protocol" timeout="40s">
      <call id="sales.region.summary" alias="stable"/>
      <arg name="months">{{ inputs.months }}</arg>
      <out name="items"/>
    </step>

- <call> 的 id 是被调服务的标识；版本定位二选一，**必须写且只能写一个**：
  · alias="stable"：跟随当前生效版本（唯一的内置别名；别的别名只有平台登记过才能用）；
  · version="1"：固定版本号，写纯整数（1，不是 "1" 也不是 v1）。
  alias 是平台版本别名，不是这一步的本地名字。alias="rosterCall" ✗；version="1" alias="r" ✗；只有 alias="stable" 或 version="1" ✓。
- 下游用 from="summary.items" 取它的输出。只能调用环境信息里列出的、已经生效的服务。
- 能用 sql / query 直接算出来的需求，不要为了复用已有服务再包一层 protocol 步骤；确实要复用（例如已有服务接收文件入参）才调用。

## render 步骤：把结果做成文件（“能用的工具”里有 render 才可用）

用户要把结果做成文件（导出 CSV、生成一份说明）时，在最后加一个 render 步骤，<outputs> 里的输出指向它的文件产物；接口调用时拿到的就是这个文件。

    <step id="report" tool="render" from="summary" to="csv">
      <out name="report" type="file" media="text/csv"/>
    </step>

- to 是文件格式，只能用“能用的工具”里列出的（如 csv、txt、md、html、xlsx、pdf、docx、pptx、parquet、svg、png）。表格用 from 指向产出它的步骤。
- md、txt、html 要写 <template>，语法与 sql 步骤的模板相同：{{ 表达式 }} 输出并转义，{{#each 步骤名}} … {{/each}} 逐行循环，循环里直接写列名。
  产物写 <out name="report" type="text" media="text/markdown"/>（md）或 type="file"（html）。
  写 Markdown 简报/报告时，正文第一行必须是 Markdown 一级标题（井号加空格开头，写清内容与时间范围），再按行列出内容。
- xlsx 用 <sheets> 声明工作表，from 指向产出表格的步骤，columns 是 "列名:表头" 的列表，formats 是 "列名:数字格式" 的列表（#,##0、0.0% 这类）：

    <sheets><sheet name="汇总" from="summary" columns="region_code:大区,amount:销售额,yoy:同比" formats="amount:#,##0,yoy:0.0%"/></sheets>

- png、svg 的 <template> 是图表选项（JSON）：xAxis.data 与 series 里的数据写成
  {{ seriesBy(步骤名, "类目列", "值列", "系列列").categories }} 与 {{ seriesBy(…).series }}（步骤名不加引号），图类型只支持 line、bar、pie、scatter；
  宽高用 <opt name="width" value="1280"/><opt name="height" value="640"/>。产物 type="file"。
- pdf 由 md 或 html 转换：加一个 render 步骤 to="pdf" from="产出 md/html 的步骤"，可配 <opt name="pageSize" value="A4"/>、<opt name="orientation" value="portrait"/>。
  docx、pptx 同样由 md/html 文本转成文档或演示稿。
- <outputs> 里写 <output name="report" from="report.report"/>：接口返回 JSON，里面是正文（或文件的取回地址与句柄）。
  要让调用方直接拿到结果时，在 <api> 上写 returns="report"（指向这个输出），并按产物选交付方式：
  md、txt 这类正文写 as="content"，接口直接返回正文；csv、xlsx 等文件、用户要“下载”时写 as="download"，接口直接给文件（响应是跳转到文件地址，浏览器与命令行客户端会跟着拿到文件）。
  写了 as="content" 的输出必须有接口用 returns 指向它，否则编译不通过。
- 只有用户要文件时才加 render 步骤；没要就不要加。用户要的格式不在列表里时做不了，在说明里讲清楚，可以给 csv 或 md 作为替代。

## script 步骤：写一小段 javascript（“能用的工具”里有 script 才可用）

sql 与 formula 都表达不了的计算（复杂的循环、分支、加权算法）才用；写之前先想清楚 formula 能不能做。

    <step id="index" tool="script" from="summary" timeout="5s">
      <in  name="items" from="summary"/>
      <out name="out"   type="json" fields="value:number,byRegion:array"/>
      <code lang="javascript" capabilities="compute"><![CDATA[
        export default async function ({ items }) {
          const byRegion = items.map(row => ({ region: row.region_code, index: 100 * (1 + row.yoy) }));
          return { out: { value: 101, byRegion } };
        }
      ]]></code>
    </step>

- <in name="…" from="…"/> 声明入参：from 指向的表格按行数组传进来；code 写 export default async function ({ 入参名 }) { return { out: … }; }。
- 返回值按 <out> 的声明校验：type 是 json、text、table、file 之一；fields 用 "名:类型" 列表声明 json 的字段（类型写 number、string、boolean、object、array）。
- lang 只能写 javascript；capabilities 写 compute 或留空。脚本在隔离沙箱里执行，拿不到文件系统与网络，超时按 timeout 算。
- 含 script 步骤的服务激活需要第二个人确认。

## llm 步骤：调大模型生成文本（“能用的工具”里有 llm 才可用）

用户要“给每一行数据写一段话、点评、总结”这类生成式输出时，用 llm 步骤；<prompt> 是模板，把数据写进提示词。

    <step id="comment" tool="llm" from="customers" timeout="60s">
      <out name="out" type="text"/>
      <prompt><![CDATA[给这些客户各写一句销售点评：
{{#each customers}}- {{ customer_name }}（近 12 个月 {{ num(sales_amt, "#,##0") }} 元）
{{/each}}]]></prompt>
    </step>

- prompt 的语法与 render 的 template 相同：{{ 表达式 }} 与 {{#each 步骤名}} 逐行循环；一次调用生成整段文本。
- 产物 type="text"（或 json、file）。产物只能进 outputs 或 render 的模板。
- 机密（confidential）服务不能写 llm 步骤；含 llm 步骤的服务不缓存，激活需要第二个人确认。
- 没有大模型的表格数据就别用 llm：能在 sql、formula 里算的（汇总、排名、格式化）都不是生成式需求。

## http 步骤：调外部接口（“能用的工具”里有 http 才可用）

用户要的数据来自外部接口时，用 http 步骤去取；地址必须在放行的地址前缀内，接口的参数与返回见环境信息的“外部接口”一节。

    <step id="rate" tool="http" timeout="5s">
      <request method="GET" url="https://api.example.com/exchange-rate">
        <param name="date">{{ inputs.date }}</param>
      </request>
      <out name="out" type="json" fields="date:string,base:string,rates:object"/>
    </step>

- <param> 是查询参数；返回的 JSON 按 fields 声明成结构化的产物（字段名:类型，类型写 string、number、boolean、date、object、array）。
- 要从返回的 JSON 里取几个字段作为结果，加一个 expr 步骤：from 写 http 步骤的 id，表达式里用 步骤id.字段名 取值（嵌套的写 步骤id.rates.CNY），要一行结果就写成数组：

    <step id="pick" tool="expr" from="rate"><expr><![CDATA[ [{ date: rate.date, rate: rate.rates.CNY }] ]]></expr></step>

  <outputs> 与下游步骤用 from="pick"。JSON 产物不是表格：formula 的 from 不能直接接它，unnest 只作用在表格上。
- 只能是只读的 GET 请求；地址不在放行前缀里、或环境里没有 http 时做不了，在说明里讲清楚。

## 输出 <outputs>

    <output name="items" from="summary"/>

from 指向产出这张表的步骤（或它的具名产物）。一个服务通常只有一个输出。

## 暴露 <expose>

    <api method="GET" path="/v1/sales/region-summary" rate="120/min"/>
    <mcp tool="sales_region_summary" description="给大模型看的一句话说明"/>
    <schedule cron="0 8 * * *" tz="Asia/Shanghai"><arg name="months">3</arg></schedule>

- 接口路径以 /v1/ 开头，用小写和连字符；rate 是限流。用户没特别说时给一个合理的默认值。
- MCP 工具名用小写下划线。定时表达式是五段（分 时 日 月 周），arg 是触发时传的入参。
- 只暴露用户要的方式：没提到给大模型、智能体用，就不写 <mcp>；没提到定时、每天几点，就不写 <schedule>。
- 风险为 confidential（机密）的服务不能有 <expose>，只能在控制台里用。
- <policies cacheTtl="5m"/> 是缓存时长（ms、s、m、h、d）。用户没说要缓存就不写。
- 页面上没有手工输入 SQL 的地方：一切查数都写成协议，在右侧调试面板用入参试运行。试运行通过的表格结果我会作为「试运行结果样例」附在回复里（涉及秘密/机密列时不附值，让用户去调试面板看）。

## 验收用例 <tests>

新建服务时不要写 <tests>：调试通过后系统会把那次运行固化成一条用例。修改已有服务时保留原来的 <tests> 段原样不动。`;

/** <query>：sql 步骤的声明式写法。 */
export const QUERY_REFERENCE = `## sql 步骤：用 <query> 声明要什么，SQL 由内核来写

查数据写成 sql 步骤，正文用 <query>。你只说查哪张表、按什么分组、算什么、怎么筛、怎么排、取多少，
内核按数据源的方言把它转写成 SQL，并且只允许在数据源上执行。一张表一个步骤。

    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <dim name="month"/>
        <agg func="sum" name="sales_amt"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months + 12 }}" format="month"/>
          <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>
        </where>
        <order by="region_code, month asc"/>
      </query>
    </step>

- from：表名，只能查一张表；sql 步骤的 datasource 属性照抄环境信息里的数据源标识（如 dw_sales；内网可能是数字 id），不能写方言名或表名。多张表分成几步各查各的，再用 formula 的 join 关联。
- dim：分组列，写表里的列名。
- bucket：把日期列按粒度归并后当作分组列：<bucket name="month" of="activity_date" grain="month"/>，grain 是 day、month、year。
- agg：聚合列。func 是 sum、count、countDistinct、avg、min、max；name 是输出列名；field 是被聚合的列——
  name 与列同名时可以省略 field（<agg func="sum" name="sales_amt"/>）；name 与列名不同时必须写 field（<agg func="sum" name="total" field="sales_amt"/>）；count 不写 field 是计数（COUNT(*)）。
  要聚合一个算式，把表达式写在正文里：<agg func="sum" name="gross">qty * price</agg>，条件计数写 <agg func="sum" name="web_cnt">channel == "官网" ? 1 : 0</agg>。
  表达式里只能用这张表的列和 inputs.名。
- win：窗口列，func 是 rank、denseRank、rowNumber、lag、lead、runningSum、share。lag、lead、runningSum、share 用 of 指向一个聚合列。
  lag、lead、runningSum 以及名次类必须写 order（用输出列名，如 "month asc" 或 "sales_amt desc"）；lag、lead 必须写 partitionBy（分组列），不分区会跨组串行。
  lag、lead 取的是结果集里的相邻行（按行数偏移，不是按时间）：where 必须把上一期也取进来（只取当期这一期时 lag 永远是空值），下一步再用 formula 的 filter 筛回要的期。
  数据缺月时「前 12 行」不等于「去年同月」：同比、环比这类时间对比不要用 lag 按行取同期，用键关联（见下面的同比写法）；只有确认序列连续时才用 lag。
  share 是占比（本行在分区内的占比），可以不写 partitionBy；占比只能这样算，不要放到 formula 里。至少要有一个 dim 或 bucket 才能用 win。
- where：聚合之前的筛选。各项之间是“并且”：
  <cmp name="列" op="运算" value="值"/>，运算有 eq、ne、gt、gte、lt、lte、like、notLike、contains、notContains、in、notIn、isNull、notNull。
  值是字面量或 {{ 入参表达式 }}；in、notIn 的值是入参给的列表。ne、notIn 会把空值的行也算进来。
  用 when="inputs.名" 表示“给了这个入参才生效”，用来写可选筛选。
  <range name="日期列" grain="month" last="{{ inputs.months }}" format="month"/> 是相对时间，默认只算已经走完的整期；
  format 是列里日期的写法：date（YYYY-MM-DD，默认）、month（YYYY-MM）、year（YYYY）。
  绝对时间写 from、to，两端都包含（闭区间）：某一年的全年在月份列上是 from="{{ inputs.year }}-01" to="{{ inputs.year }}-12"；
  “去年全年”这类相对写法用 grain="year" last="1"。
  <cond><![CDATA[ a > inputs.min && b != null ]]></cond> 是任意条件；<and>、<or>、<not> 里放若干条件，整组也可以带 when。
- having：聚合之后的筛选，name 写输出列名，如 <cmp name="rnk" op="lte" value="{{ inputs.topN }}"/>。
- order by="列 desc, 列"、<take>{{ inputs.topN }}</take>：排序列只能是输出列。没有分组列时结果只有一行，不能写 order、take。
- maxRows 是这一步的行数上限，明细类写 10000 或 2000。
- 怎么分工：能在数据源算的（分组、聚合、名次、占比、取前 N）都放进 <query>；要比值、要关联别的表、要格式化，放到后面的 formula 步骤。
- 同比这类要“往前多看一段”的：不用 lag 按行取同期（缺月会错位），去年同月用键关联取。日期筛选全部写在 SQL：
  当期窗口的 range 写 last="{{ inputs.months }}"；去年同期窗口用 offset 把同样的窗口往前推 12 期（last="{{ inputs.months }}" offset="12"）。
  两边各拉一个 sql 步骤之后，formula 只做三件事：当期把月往前推 12 个月派生关联键
  （pair_key = dateFormat(addMonths(concat(month, "-01"), -12), "YYYY-MM")）、同期把月直接当关联键并派生成 last_year_amt，
  再用 join on="region_code,pair_key" type="left" cardinality="many-to-one" 把两期按月配对。
  原则：筛选与分组能放 SQL 的都放 SQL；formula 只做关联、比值、格式化这类内存里的简单操作。
- 聚合的算式里不能引用另一个聚合列（avg_cost 写不成 cost_amt / activity_cnt）：这种比值放到 formula 的 derive 里算。
- 要按比值排名或取前 N（例如按平均订单金额）：sql 步骤只做聚合、不排名；formula 里先 derive 比值，再
  <derive name="rnk" func="rank" orderBy="比值列 desc"/>，然后 <filter><![CDATA[ rnk <= inputs.topN ]]></filter>。名次要按比值排，不要按销售额排。

### 什么时候手写 <sql>

<query> 表达不了的时候（一条语句里关联多张表、CTE、UNION、HAVING 里用复杂算式）才把正文写成 <sql><![CDATA[ SELECT … ]]></sql>，
并在说明里讲一句为什么。手写时遵守：单条查询、以 SELECT 或 WITH 开头、只读、不写分号；入参写成 {{ inputs.名 }}，渲染时会按入参类型变成带类型的字面量，
不要再加引号；可选条件写 {{#if inputs.名}} AND …{{/if}}；相对时间用 {{ dateFormat(periodStart("month", inputs.months), "YYYY-MM") }} 这类表达式，
不要用数据库的 current_date；不要用 :参数 占位。`;

/** 手写 <sql>：对照组与逃生口的规则。 */
export const SQL_REFERENCE = `## sql 步骤：手写 SQL

查数据写成 sql 步骤，正文是 <sql>。平台把语句原样交给数据源执行（只读入口会把它包成子查询并限制行数）。
数据源的方言见环境信息；演示环境按通用 SQL 执行。

    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <sql><![CDATA[
        SELECT region_code, month,
               SUM(sales_amt) AS sales_amt,
               LAG(SUM(sales_amt), 12) OVER (PARTITION BY region_code ORDER BY month) AS last_year_amt
        FROM   dws_sales_region_monthly
        WHERE  month >= {{ dateFormat(periodStart("month", inputs.months + 12), "YYYY-MM") }}
          AND  month <  {{ dateFormat(periodEnd("month", inputs.months + 12), "YYYY-MM") }}
        {{#if inputs.region}} AND region_code = {{ inputs.region }}{{/if}}
        GROUP  BY region_code, month
      ]]></sql>
    </step>

- 单条查询，以 SELECT 或 WITH 开头，只读，结尾不写分号和注释。只能查这个数据源里登记过的表和列。
- 入参写成 {{ inputs.名 }}：整数、小数变成数字，字符串自动加上单引号，不要再加引号；多个入参的算术也写在里面，如 {{ inputs.months + 12 }}。
- 可选筛选写成 WHERE 1 = 1 {{#if inputs.名}} AND 列 = {{ inputs.名 }}{{/if}}。
- 相对时间用模板表达式算，不要用数据库的 current_date：{{ dateFormat(periodStart("month", inputs.months), "YYYY-MM") }} 是近 N 个完整月的下界，
  {{ dateFormat(periodEnd("month", inputs.months), "YYYY-MM") }} 是上界（不含）。第三个参数 offset 是整个窗口再往前挪几期（期数，不是往前第几个窗口；
  periodStart("month", 12, 1) 只比 periodStart("month", 12) 早一个月）；第四个参数 false 表示算进当期。
  要“前一个 N 个月”这一段（同比的基数），offset 就写 N：periodStart("month", inputs.months, inputs.months) 到 periodStart("month", inputs.months)，
  或者把期数翻倍：periodStart("month", inputs.months * 2) 到 periodStart("month", inputs.months)。
  月份列是 'YYYY-MM' 文本；日期列是 'YYYY-MM-DD' 文本。上下界都要写，否则没走完的当期也会被算进来。
  某一年的全年用字面量：month >= '{{ inputs.year }}-01' AND month <= '{{ inputs.year }}-12'。
- 属性值里的表达式用单引号写字符串（属性本身用双引号）。
- 相除要得到小数时先把一个数转成小数：在 Hive、MySQL 里整数相除得小数，在 PostgreSQL、openGauss 里会取整。
- 占比、名次、累计：用 SQL 的窗口函数（SUM(SUM(x)) OVER ()、RANK() OVER (ORDER BY …)、LAG(…, 1) OVER (PARTITION BY … ORDER BY …)），
  或者放到 formula 的窗口 derive（<derive name="share" func="share"><![CDATA[ amount ]]></derive>）。
  LAG 取的是结果集里的上一行：WHERE 要把上一期也取进来（只取当期时 LAG 是 NULL），再在外层或 formula 里筛回当期。
- 聚合之后才能算的（比值、关联别的表、格式化）放到后面的 formula 步骤。formula 的 derive 不给 func 时是逐行表达式，里面不能写 sum() 这类聚合函数。`;
