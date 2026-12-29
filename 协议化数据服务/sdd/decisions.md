# 决策记录

2026-12-26。两位专家（A：数据平台架构；B：智能体工程）独立判断了 20 项待决策项并补充了漏掉的项，本文件是汇总后的结论。用户定下的硬约束不在此列：不做内存 SQL、不用 DuckDB；非必要直接在数据源执行 SQL；必须做内存计算时用表达式或 formula，仍不够再用脚本；一切用 TypeScript。

2026-12-27 更新：接入模型网关、让真实模型写协议之后新增的决策 D90–D103（声明式 `<query>`、相对时间、模型版智能体、评测与据此修的内核问题）。

2026-12-27 第二次更新：按“内网对接只改一个目录、两个环境的提交隔离”的要求重组了代码，并补齐了剩下能在本地验证的能力，新增 D104–D118（见文末“对接与落地”）。

2026-12-27 第三次更新：按“启动前后端、浏览器自动化做真实用户仿真、跑真代码真模型、整理验收清单”的要求做了一轮整体验收，走查中发现并修复 15 处（D119–D128），验收做法记在 D129，评测扩到 49 条后的三轮记在 D130、D131（其中第十一、十二轮各看出一处问题：D126 的按提法判、D130 的比值规则）。

“来源”一栏：**用户** 是用户明确定的；**A**、**B** 是哪位专家的主张；**我** 是我的判断；多项并列表示意见一致。凡两位专家意见不同的地方，在“备注”里写明怎么取舍。

## 一、协议形态

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D01 | 计算分三层：数据源 SQL；表达式与 formula；脚本。不做内存 SQL | 用户 | — |
| D02 | 同一数据源的关联必须并成一条 SQL；formula 关联两侧同源时，激活时告警并要求合并 | A | 已落实（V2.2）：SAME_SOURCE_JOIN 告警；演示、示例与 01 号样例的关联并成一条 SQL；12 号样例保留 formula 关联教语法 |
| D03 | 属性里只放标识、枚举、数字和字面量；表达式一律写在子元素的文本或 CDATA 里 | B | 原因：`test="a < 12"` 在 XML 里不合法 |
| D04 | 一套模板语法贯穿 SQL、提示词、Markdown、HTML：`{{ 表达式 }}`、`{{#if}}`、`{{#each}}`；取消 SQL 里的 `-- @if` 指令 | B | 原来的协议里有四套语法 |
| D05 | 依赖只在步骤的 `from` 一处声明，取代 `depends`；主产物用步骤名引用；具名产物写 `步骤名.产物名`；循环变量固定叫 `item`，轮次叫 `i`；接口上指定输出用的属性改名 `returns` | B | 原来引用同一个产物有四种写法 |
| D06 | 模型只写五段：meta、inputs、flow、outputs、expose。其余段可选，由系统补全；版本号、来源、风险等级由程序写入 | B | 模型原来要写十来个策略属性、内部编号、测试 |
| D07 | 八个工具：sql、formula、expr、script、http、render、llm、protocol。expr 独立，负责 JSON 造型；render 不再提供 json 目标 | A、B | expr 不需要沙箱，确定性，可缓存 |
| D08 | formula 的算子：select、filter、derive（含窗口函数 lag、lead、rank、denseRank、rowNumber、share、runningSum）、join、aggregate、sort、pivot、unpivot、limit、union、unnest | A、B | 没有窗口函数时，分区统计只能写脚本 |
| D09 | 表达式语言是 JS 表达式子集，自研解析器。只许字面量、标识符、成员访问、下标、运算符、三元、对象与数组字面量、已登记的函数调用。不许箭头函数、循环、赋值、new、this、原型链访问。编译成闭包执行，禁止 new Function | A、B | 列表函数用字段名做参数，如 `sumBy(orders, "amount")` |
| D10 | 数值用十进制定点：BigInt 定标，38 位有效、18 位小数、半偶舍入。输出时有效数字不超过 15 位才转成 JSON 数字，否则输出字符串 | A、我 | 我原倾向用双精度；接受 A 的意见，因为“错而不报”是最大的风险 |
| D11 | 空值按 SQL 规则传播：null 参与算术和比较得 null，除零得 null；`==` 与 `===` 都是严格比较，null 与 undefined 互相相等 | 我 | — |
| D12 | SQL 入参由编译器渲染成类型化字面量：整数只许数字串；字符串限定字符集并按方言转义，拒绝反斜杠和控制字符；数组渲染成括号列表；转型只许写 CAST | A、B | 平台只读入口只透传语句，不带绑定参数；`:参数` 还会和 PostgreSQL 的 `::` 冲突。已核对平台资料第 1163 至 1213 行 |
| D13 | SQL 必须是单条查询、能被包成子查询、不以行注释结尾 | A | 入口会把语句包成子查询，尾部注释会吃掉右括号 |
| D14 | 取 N+1 行判断是否截断。被截断的表不得进入 formula、脚本和聚合输出，除非步骤显式声明允许。每个步骤自带行数、截断标记、耗时，通过响应头、MCP 的 _meta 和调试界面呈现 | A、B | 取消原来只为拼元信息而写的脚本 |
| D15 | 规模上限：单源一万行；一次执行的内存表按峰值行数 5 万、单元格 100 万、字节 64MB 三个指标封顶；超限报错并附下推建议 | A、我 | — |
| D16 | JSON 拍平不用脚本：formula 的 unnest 与 expr 的列表函数负责 | A、B | 原来三个样例靠脚本拍平 |
| D17 | 文件入参由平台解析器端口负责。CSV 按 RFC 4180，识别 UTF-8、GBK 与 BOM；默认字符串类型，入参上声明 fields 才转换；XLSX 只读首个工作表，单元格一律当数据；不超过一千项的小名单优先下推成 IN 列表 | A、B | — |
| D18 | md、html、txt 用模板；csv、jsonl、parquet 是序列化器；xlsx、png、svg、pdf、docx 走渲染端口。Markdown 默认转义、不放行原始 HTML；HTML 第一版不含脚本，内容安全策略为 default-src 'none'；只有已登记的助手函数能产出不转义的 HTML，取消三重大括号；导出表格对以等号、加号、减号、@ 开头的单元格做中和 | A、B | 自研转义器出错就是脚本注入 |

## 二、鉴权与身份

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D19 | 鉴权分三个方向：入站、运行身份、出站凭据。凭据只写引用，不写值 | 我 | — |
| D20 | 运行身份不写进协议，由触发方式决定：接口与 MCP 是调用者，定时是服务负责人。负责人必须是具体用户标识，每次定时触发前校验其仍有效 | B、A | 原设计把它写成 policies 的属性，等于给模型留一个出错点 |
| D21 | 调用者的数据权限由模块自己执行：激活期提取每个 sql 步骤的表与列并存入版本，运行期按主体逐表校验，拒绝即不执行 | A | SQL 以数据源账号执行，调用者身份不会自动生效。提取方式是去掉注释与字符串后按 FROM、JOIN 取，提取失败即拒绝 |
| D22 | 入站鉴权第一版只做单点登录。匿名访问是全局开关，默认关；只许低敏且出参不含秘密、机密列；独立路径前缀；强制限流；禁文件入参与调用者凭据；只许管理员激活。结构定义的默认值改为 sso | B、A | 平台没有入站的 OAuth2 与令牌设施 |
| D23 | Cookie 透传：只转发单点登录那一个 Cookie；地址的协议与主机必须是字面量；白名单精确到主机、端口、路径前缀，禁止登记网关与代理类主机；只限只读请求；只限单点登录入站；定时触发禁用；含透传的服务校验 Origin | A、B | — |
| D24 | 依赖调用者身份的服务默认不缓存；确需缓存时按 userId 分键 | A | B 主张按数据权限指纹分键。取 A 的做法：同角色的两个人在下游可见范围可能不同，按 userId 最简单也最安全 |
| D25 | 下载产物经网关代理下载，每次校验调用者权限；链接短时效并绑定用户 | A | 不用“持有即可访问”的签名链接 |
| D26 | 出站凭据来源四种：`caller:`、`secret:`、`oauth2:`、`service:`，外加 `none` | 我 | — |

## 三、治理

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D27 | 评审就是激活权。低敏且测试通过的服务，创建人可自行激活；机密、匿名、含脚本、含密钥凭据、含 Cookie 透传、含大模型的版本须第二人激活。评审绑定协议内容哈希，改动即失效 | A、B、我 | 平台没有审批流，不新建评审页面 |
| D28 | 升级：入参与输出向后兼容的变更，测试通过后单事务切换并保持激活；不兼容的变更不自动激活，依赖方重跑测试；旧版本保留可回退 | A、B | 我原来主张无条件保持激活。接受 A 的修改：破坏性变更不能直达调用方 |
| D29 | 不提供删除；已激活版本不可变，未激活的草稿可被智能体覆盖 | A、B | — |
| D30 | MCP：只读的 sql、formula、expr、render 服务可以注册；含脚本、Cookie 透传、大模型、写操作、密钥凭据的服务不可；工具标注只读并给出输出结构 | A、B | A 建议 MCP 进第一版，采纳 |
| D31 | 写操作：协议保留 `effect="write"` 声明位；激活期与运行期双重拒绝；查询类的 POST 声明为 read 放开 | A、B | B 指出运行期拒绝等于让用户激活一个必然失败的服务 |
| D32 | 风险等级由系统推导，作者只能上调。数据源可设默认密级，未分级列继承它；没有默认值按秘密处理 | A | 平台 2654 个活动列里 1621 个未分级 |
| D33 | 大模型：机密禁止；秘密级只许走登记为可承接的线路并强制评审；输出只能流向 outputs 与模板；行内容加分隔符并声明为数据；策略里加每日调用次数与 token 上限；含大模型的服务整体不缓存 | A、B | 已落实（V2.2）：DSP_LLM_SECRET_OK 线路登记 + LLM_SECRET_ROUTE；llmCallsPerDay、llmTokensPerDay 在 llm 工具执行（进程内计数） |
| D34 | 所有权：创建人即负责人；所有登录用户可调用已激活服务，数据权限逐次判定；只有负责人与管理员能发新版、禁用 | B | — |
| D35 | 禁用前列出依赖方；运行期报“依赖已禁用”；禁用生效时延秒级 | A | — |

## 四、运行期与工程

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D36 | 脚本第一版只有 JS，能力只有 compute 或为空。隔离测试通过前 script 不可激活；node:vm 适配器在生产拒绝启动；开发态用 worker_threads 包住 vm 以便终止和限内存。Python 不进第一版 | A、B | 已落实（V2.2）：内置沙箱 = worker 线程 + vm 空白上下文，构造器逃逸封死，超时与内存上限，启动自检全过才可用；只支持 JS、能力只有 compute；Python 不提供 |
| D37 | 执行模式第一版只做同步；结构定义的默认值改为 sync | A | 异步需要持久化任务与恢复 |
| D38 | 定时触发由模块内置调度器执行；租约放 MySQL，以库时间为准，带心跳，错过的触发直接跳过 | A、B | 生产可用性放第二版 |
| D39 | 开发形态：单包多模块，零运行时依赖；自研严格 XML 解析器，拒绝 DTD 与实体；结构校验用 TypeScript 规则，XSD 只作规约并在开发期交叉校验；沿用内核包的架构适应度测试与契约测试的写法 | A、B、我 | — |
| D40 | 网关是框架无关的请求处理端口，入参出参是自有类型；生产适配器走平台扩展注册表；限流属于端口 | A、B | — |
| D41 | 持久化：存储端口，加内存实现与 MySQL 实现；按“幂等键加修订号条件写入”设计；激活时编译成执行计划并缓存；审计写入失败即拒绝；监控写入尽力而为、异步、按月清理、默认不存原始行 | A、B | — |
| D42 | 与内核的关系：本轮聚焦运行期，只定两个契约：调试运行（草稿、入参、步级事件）与幂等的完成命令（带草稿哈希） | B、我 | — |
| D43 | 智能体改协议：每次整份重出，系统按步骤 id 做差异并展示给用户；校验错误带路径与修复提示回灌，最多自动修两轮；不做补丁语法 | B | 已实现为模型版智能体（D93）：按编译与试运行的反馈最多改 3 轮，另加一次结果检查提醒（D100）；差异按 D79、D98 的规则展示 |
| D44 | 调试运行与生产同一执行器、同一权限路径，只是不推送、不写审计；每步样本最多 100 行；轨迹保留 7 天；时区取协议级设置，默认上海 | B | — |
| D45 | 统一错误模型：每个错误含错误码、步骤标识、路径、给用户的中文说明、给智能体的修复提示；界面按步骤实时推送状态 | B | 再描述能否收敛取决于错误信息 |
| D46 | 第一版范围：三条主线；sql、formula、expr、protocol；render 的 md、html、txt、csv；接口与 MCP（只读）；调试闭环；激活闸门。script、http、llm、xlsx、png、pdf、文件入参、定时、写操作按端口定契约并给桩，放第二版 | 我、A、B | A 主张 MCP 进第一版，采纳 |

## 五、评估与质量

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D47 | 生成评测集：30 到 50 条真实说法接模型，统计结构合法率、检查通过率、一次跑通率；每次改语法都回归 | B | 已执行：接入模型网关后跑了十三轮真实模型评测（前十轮 47 条，后三轮 49 条，见 D94、D130、D131），每次改内核、提示词都回归，逐轮的数字留在 D94 |
| D48 | 差分测试：同一逻辑在数据源上跑 SQL 作金标准，对 formula 做一致性回归；解析器、十进制、转义器做属性测试 | A | 已落实（V2.2）：test/formula-differential.test.ts 在固定时钟下对照演示数据源 SQL（join+达成率、share 两个场景） |
| D49 | 可观测的评估口：统计脚本占比、formula 超限率、同源未合并告警数；超过阈值就重新评估约束 | A | 已落实（V2.2）：GET /console/api/assess 出三个口径，阈值判断与动作留给评审流程 |

## 六、开发期决策

2026-12-26。实现与测试过程中定下的细节，前五节没有覆盖到。来源都是 **开发**：由我在写代码与跑测试时定下，没有经过两位专家评审。用户把握总体方案时只需要扫一眼“决策”一栏。

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D50 | 表达式里引用只有一个产物的步骤，直接写步骤名；有多个产物才写 `步骤名.产物名`。写错了在编译期报错，并提示改法 | 开发 | 引擎的作用域按这条规则实现；样例 03、07、08、10 原先写成了 `trend.out` 这类，已改正 |
| D51 | 模板里的格式化助手 `num`、`pct`、`date` 输出的是不转义的文本；`json` 带着数据原文，照样按目标转义 | 开发 | 否则 Markdown 目标里日期会变成 `2026\-12\-26` |
| D52 | `image(引用)` 只给出地址，图片的写法由模板自己写；`image(引用, 说明文字)` 给出当前目标的完整图片写法 | 开发 | 样例里用的是 `![说明]({{ image(trend) }})`，两种写法都要能用 |
| D53 | 默认版式的网页内容安全策略写成 `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:` | 开发 | 对 D18 的细化：仍然不放行脚本与外部来源，但版式自己的样式、同源与内嵌的图片要能显示 |
| D54 | html 目标的模板在编译时拒绝脚本：`script` 标签、`on*` 事件属性、`javascript:` 地址 | 开发 | Markdown 转换器本身从不输出这些；这一条管的是模板正文 |
| D55 | 导出表格防公式注入只处理文本单元格；数值单元格不动 | 开发 | 对 D18 的细化：负数 `-5` 不是公式，加了单引号反而变成文本 |
| D56 | SQL 模板里的值按“表达式引用到的那个入参”的类型写字面量；没有引用入参时按值的运行时类型。空数组写成 `(NULL)`，`IN` 永远匹配不到任何行 | 开发 | 对 D12 的细化。字符串里的控制字符与反斜杠直接拒绝；单引号写成两个，各方言通用 |
| D57 | SQL 静态检查再加两条：只读（出现 INSERT、UPDATE、DELETE、INTO 等关键字即拒绝）；不能用 `:参数` 与 `::` 转型，转型只写 `CAST` | 开发 | 对 D31 与设计稿 6.3 的落实。关键字在字符串或注释里不算 |
| D58 | 行注释只有在“后面没有换行”时才算结尾违规 | 开发 | 入口把语句包成子查询，注释后面只要换行就不影响右括号 |
| D59 | 编译期核对表达式引用的名字；三类名字编译期不可知，不核对：formula 行内表达式的列名、模板循环体里的字段名、分片的参数 | 开发 | 其余名字不在作用域内就报错，并提示“要引用别的步骤的产物，把步骤名写进 from” |
| D60 | `createTools()` 默认带文本渲染（md、html、txt）与表格序列化（csv、jsonl）；平台版式与产物地址通过 `createTools({ textRender: { partials, fileUrl } })` 配 | 开发 | 装配时零配置就能跑样例 |
| D61 | `unnest` 的语义：不给 `field` 时，当前产物的每个元素成为一行（元素是数组就再展开一层，是标量就包成 `value` 列）；给 `field` 时，该字段的数组逐元素成行，元素是对象就是这一行，是标量就并回父行 | 开发 | 设计稿只说了“把数组展开成行”；样例 10 是 `<unnest/>` 之后 `<unnest field="data"/>` |
| D62 | 值进入 formula 的运算就是十进制数：输入表格里的 JS 数值先规范成 Decimal，分组与关联的键按数值文本比较 | 开发 | 对 D10 的落实。数据源返回的数与表达式算出的数才能落到同一组 |
| D63 | 引擎：被 `fallback` 引用的步骤不在正常流程里执行；LIMIT 错误不重试、不走 `onError`，整次运行失败；整次运行的总超时按 `cancelled` 结束并带 TIMEOUT 错误；子协议运行有独立的调用计数 | 开发 | 规格没有写到的边角 |
| D64 | 表达式：`??` 与 `&&`、`||` 混用时不要求加括号，按规格的产生式结合（`??` 更紧） | 开发 | JS 里这样混写是语法错误，所以不存在“写法相同、结果不同”的情况 |
| D65 | 统一错误模型的运行期错误（`DspError`）带上行列，与校验期的问题（`Issue`）对齐 | 开发 | 模板与 XML 的错误位置能一路带到调试界面 |
| D66 | 对 D27 的补全：低敏、内部、秘密级的版本，创建人都可自行激活；须第二人的只有机密级、匿名接口、含脚本、含密钥凭据、含调用者凭据、含大模型，以及用到了被标为强制评审的数据源。含写操作的不能激活 | 开发 | D27 只写了低敏与须第二人的情形，中间两级没有写。调用者的数据权限在每次调用时逐表校验（D21），所以秘密级不因暴露本身升级评审 |
| D67 | 含 protocol 步骤的服务第一版不能注册为 MCP，严格按 D30 的字面（只认 sql、formula、expr、render） | 开发 | 被调协议本身只可能是只读的，第二版可以考虑放开；MCP 客户端可以分别调用各个子服务 |
| D68 | 排序方向：`orderBy` 没写方向时，名次类（`rank`、`denseRank`）按降序（最大值是第 1 名），其余（`sort`、`lag`、`lead`、`rowNumber`、`runningSum`）按升序；显式 `asc`、`desc` 都支持 | 开发 | 设计稿只写了 `desc`。计划里保留“是否显式写了方向”，样例与模型生成的内容写明意图时不丢信息 |
| D69 | http：地址模板里每个表达式的值做 URL 编码；`<param>` 渲染后追加到查询串（空值不带）；`<header>`、`<body>` 是模板。实参（protocol 的 `<arg>`、schedule 的 `<arg>`）：整段正好是一个表达式时取表达式的值（数字还是数字），否则按文本渲染 | 开发 | 不这样数字 6 会变成字符串 `"6"`，被调协议的整数入参校验不过 |
| D70 | 引用没声明的入参（`inputs.名`）是编译错误（INPUT_REF）；SQL 模板、表达式、文本模板、http 地址模板、定时实参都查 | 开发 | 原先只有表达式查；SQL 里的 `{{ inputs.month }}` 拼错要到运行时才暴露 |
| D71 | `effect="write"` 在校验期就报错（HTTP_WRITE），比 D31 的“激活期拒绝”更早一步；样例 10（回写外部系统）因此不能编译。`facts.hasWrite` 仍然计算，注册表对“不能激活”的原因照常给出 | 开发 | 保存时就给智能体明确的修复提示，不用等到激活；带错误的版本仍可存为草稿 |
| D72 | 验收用例：`<case name="…" label="…">`，`name` 是标识（小写字母、数字、连字符），`label` 是给人看的说明；入参写成 `<with><param name="…">值</param>`（值在正文）；`<expect from="步骤名" rowsMin rowsMax field between equals hash/>`。激活前至少一个用例且全部通过；没过时错误的提示里列出失败的用例与原因 | 开发 | 设计稿的 tests 段没有区分标识与说明。`between` 是闭区间，按十进制比较（表格里的数值是 Decimal，不转双精度） |
| D73 | 文本渲染目标（md、html、txt、csv、jsonl）的计划只带模板原文，由文本渲染工具在装配时按平台版式与文件地址编译；图表目标（png、svg）的模板在编译期就编译成文本函数 | 开发 | 版式（partials）与产物地址是装配层的配置，编译器看不到；图表模板的输出与版式无关 |
| D74 | 入参值是 NaN 时，表达式里规范成 null，SQL 里渲染成 `NULL` | 开发 | 对 D12 的细化：NaN 不是任何方言的字面量，按缺失处理 |
| D75 | `dependsOnCaller` = 用了调用者凭据，或表达式引用了 `ctx.caller`；`nondeterministic` = 引用了 `ctx.now` 或 `ctx.requestId`。两者只让结果缓存不生效，不影响激活资格 | 开发 | 设计稿只给了名字，没有说怎么判定。D91 之后另加一条事实 `relativePeriod`（表达式里用了 periodStart、periodEnd）：结果仍可缓存，缓存的键按天区分（D97） |
| D76 | 被嵌套调用的服务单独记一条调用记录：运行号是调用方的运行号加序号，触发方式与调用者沿用调用方的，并带 `callerServiceId`；调试运行不记。嵌套调用不经过网关（不重复鉴权与限流），走同一个执行器递归执行 | 开发 | 契约里早有 `callerServiceId`，开发时发现没有人写；不记的话被调服务的调用量与出错都看不见。统计里调用方与被调方各算一次 |
| D77 | 控制台“协议工坊”与运行期同进程：页面、页面接口（`/console/api/…`）、数据接口（`/v1/…`）与 MCP 入口由同一个 HTTP 服务提供，只监听本机回环地址，共用一个会话 Cookie。页面是不依赖框架的 TypeScript，由服务端即时擦除类型后下发，类型从服务端的共享类型文件引 | 开发 | 用户要求“本地启动并浏览器验证全量功能可用”。零运行期依赖的约束下不起前端工程；页面只有十来个源文件，接进平台单体仓库时可以整段搬过去，只换会话与路由 |
| D78 | 对话里的智能体是离线规则版替身：四个演示模板，加正则规则认修改（月数、天数、入参增删、TopN、排序、接口路径、限流、缓存、定时、达成率）；听不懂的分句明确说“没看懂、先没有动”。每次对话把槽位草稿带回，给已有服务出新版本时在上一轮槽位的基础上叠加。页面上一直标着“离线规则版 · 未接模型网关” | 开发 | 起初没有模型网关可接。接口的形状（一句话进，协议 XML、改动清单、建议出）按接上模型后的样子设计，接上模型后页面不变；模型读的是语义管理平台里的术语、指标、表与字段定义，这里由模板代替。接上模型网关后另有模型版智能体（D93），离线版保留为没有模型配置时的默认 |
| D79 | 完成的规则：没调试通过不能完成；升级草稿沿用目标服务已有的 `<tests>` 段；页面调试通过的那次运行固化成一条验收用例，名字固定为 `debug-run`，升级时替换上一版带来的那条 | 开发 | 否则升级会把验收用例丢掉，或者每个版本都多一条内容相同的用例 |
| D80 | 激活的兼容性规则照注册表：入参默认值变化、删入参都算破坏性。页面上不兼容的版本要勾选“接受破坏性变更”才能确认，确认后依赖方用新版本重跑用例；验收用例先跑，不过就拒绝，勾选也救不了。接受过破坏性变更后，没有与生效版本兼容的旧版本时“回退到上一版”不可点，要回旧版本只能在“版本”里显式激活（版本页签里旧版本旁的“激活此版本”，走同一个弹层，不兼容时同样要先勾选） | 开发 | 浏览器走查发现不勾选也能点、回退被拒时页面没有提示。详情接口给出回退目标，页面据此决定按钮能不能点。全流程验收时又发现页面上漏了显式激活旧版本的入口（D127） |
| D81 | 调试面板：同一份产物只展示一次（运行期按引用名与输出名各登记一次，面板合并，标题用输出名并注明引用名）；入参没通过校验时不运行，但回显这次提交的入参 | 开发 | 走查发现同一张表显示两遍、入参越界时显示成“空，取默认值” |
| D82 | 监控页的口径：指标卡与趋势图只数对外调用，嵌套调用的次数单列；服务排行的调用次数含被嵌套调用的部分，并单列“其中嵌套”。对外调用加嵌套调用等于排行里的调用次数，有测试断言守着 | 开发 | 走查发现指标卡 569 次、排行里同一个服务 722 次。运行期的统计把嵌套调用算在被调服务名下，页面必须把这一点说清楚 |
| D83 | 页面上的写操作（激活、禁用、启用、回退、触发定时）失败时，把服务端给的原因（错误码、说明、怎么修）用提示条说出来；能提前判断的（资格、兼容性、回退目标）在弹窗里就说清楚，不让用户点了才知道不行 | 开发 | 走查发现回退被拒时页面没有任何提示（没有接住的 Promise 拒绝） |
| D84 | 样例 01 的达成率公式改为 `amount / target * 12 / inputs.months`（原为 `* inputs.months / 12`）：目标表存的是全年目标，看的月数越少达成率应该越高，原来写反了 | 开发 | 浏览器走查时发现近 6 个月的达成率只有全年的一半。样例、智能体模板、设计稿、原型、文档与演示一并改正 |
| D85 | 内核修复：`derive` 用窗口函数（rank、denseRank、rowNumber）且只写 `orderBy`、不写表达式时，不再把空表达式送去编译 | 开发 | 智能体模板第一次生成“客户销售排行”时编译报错 |
| D86 | 机密（confidential）协议不能带 `<expose>` 段，校验期报 EXPOSE_CONFIDENTIAL，只能在控制台内调试与即席使用 | 开发 | 规则来自设计稿；开发时发现模板给机密协议也渲染了暴露段。演示用的“客户联系明细”因此不对外暴露 |
| D87 | 控制台的 MCP 入口：`POST /mcp`，无状态 JSON-RPC 2.0，协议版本 2025-06-18；只接受单个请求对象（批量回 400），通知回 202，未知方法回 -32601；鉴权与会话 Cookie 共用 | 开发 | 平台默认 SSE，传输由平台提供；这里要验证的只是工具描述与调用这一层能从 HTTP 打通 |
| D88 | 页面上显示的数量一律按数据计算，不写死；服务列表显示的是每个服务当前生效的版本；按数据源筛选只算直接查这个数据源的服务（只嵌套调用别的服务的不算） | 开发 | 直连脚本发现页面写“六张表”而实际是五张 |
| D89 | 交付前的验证分三层，证据留在 `dsp/verify/`：浏览器自动化把三条主线一步步走一遍（截图与逐步记录）；直连脚本对刚启动的实例核对接口（47 项）；自动化测试 1669 项（后来增至 1919 项）。接上模型后又加两层：浏览器自动化走一遍模型版的生成、修改、调试、激活（M01–M14），真实模型按评测集写协议（D94）。报告里明确列出没有验证的部分：真实数据源与平台端口、内核装载、MCP 的 SSE 传输、定时器到点触发、持久化 | 开发 | 用户要求“不只是单测用例”。走查发现的 15 处界面与交互问题都是单测看不出来的；评测发现的十多处内核与提示词问题也是 |
| D90 | sql 步骤的正文二选一：声明式 `<query>`（首选）或手写 `<sql>`（逃生口）。`<query>` 只说查哪张表、怎么分组、算什么、怎么筛、怎么排、取多少；编译期由 `src/query/` 按数据源方言转写成一条 SQL 模板，之后与手写走同一条路（模板编译、静态检查、表列登记、运行期渲染、截断判断）。SQL 仍然只在数据源执行 | 用户 + 开发 | 用户判断“先生成 DSL、再按数据源类型转写，可靠性更高”。评测证实了结构上的好处：`<query>` 风格下模型为新建类写的 35 个 sql 步骤全部是声明式，没有一个回落到手写；两种写法的最终正确率在把问题修完之后相当（最后一轮都是 42/42），`<query>` 的价值在方言可移植、单表与列登记的硬约束、相对时间只有一种写法，而不在这一套单表演示题的正确率上 |
| D91 | 相对时间不在编译期算成固定日期：`<range last>` 转写成 `periodStart`、`periodEnd` 的模板表达式，每次调用时按当次运行时钟求值；默认只算已经走完的整期，`complete="false"` 才把当期算进来；`offset` 是整个窗口再往前挪的期数（不是往前第几个窗口） | 用户 + 开发 | 用户指出写成固定日期会破坏协议的可复用性（之后每次调用查的都是同一段）。结果缓存相应按天区分（D97）；“当次时钟”必须是注入的运行时钟（D103） |
| D92 | `<query>` 保持小而正交：单表、一层分组聚合，聚合后的筛选、排序、取前 N 自动套成两层；跨表关联、比值、格式化放到 formula。不做 join、CTE、UNION | 我的判断 | DSL 越小，模型写对率越高、转写器越可靠；数据源侧多走一步的代价可接受。表达不了时留手写 `<sql>` 作为逃生口，并要求模型在说明里讲明为什么 |
| D93 | 模型版智能体：系统提示词 = 角色 + 规则 + 语言参考（按风格）+ 两份完整示例 + 回复格式；环境信息（数据源、表、列、样例、维度、工具、已有服务）每轮作为用户消息的开头，系统提示词不变，网关用得上前缀缓存。回路：模型写 → 真编译器 → 默认入参试运行 → 核对 → 有问题喂回去改，最多 3 轮。判对错的永远是编译器与试运行，模型只负责写和改。没有模型配置时仍是离线规则版（D78） | 开发 | 用户要求接真实模型测试协议生成效果。模型网关按 Anthropic Messages 协议接入，密钥只读进内存、不进日志 |
| D94 | 评测：49 条一句话需求（新建 35、修改 9、该拒绝 5；前十轮是 47 条），参考答案由 JavaScript 从演示数据直接算，比对只看值不看列名与顺序；每条走与页面相同的路径；结果按批次留存（`eval/out/*-<批名>`）。共跑十三轮（第三、四轮各连跑两遍；前十轮见 D118，后三轮见 D130、D131），每一次的失败样本都回到内核、提示词或评测程序里修 | 开发 | 逐轮数字与每轮修了什么见 `dsp/verify/验证报告.md`。`<query>` 的正确数逐次是 29 → 38 → 39 → 39 → 39 → 39 → 38 → 41 → 41 → 42 → 42 → 42（前六次题量 41，之后 42），扩到 49 条（44 条可做）之后是 43 → 43 → 44；手写 `<sql>` 是 29 → 34 → 39 → 38 → 40 → 39 → 39 → 42 → 42 → 42 → 42 → 42，之后是 43 → 44 → 44。最后一轮两种写法都是 44/44、暴露方式 35/35、该拒绝的 5/5 |
| D95 | 演示数据源换成 Node 内置 SQLite 真执行 SQL（`src/adapters/demo-sql.ts`）：补 Hive、MySQL 风格的日期函数，`left`、`right` 改写成 `substr`，整数相除改写成先转小数，`CAST(… AS DECIMAL(p, s))` 改成 `REAL`；装完数据后拒绝一切读取之外的动作。它只是数据源一侧的替身，不属于内核，内核仍不做内存 SQL | 开发 | 模型接进来后 SQL 是任意的，只能认几种写法的假端口让“调试通过”说明不了任何问题 |
| D96 | 内核 `substr(s, start, length)` 改为从 1 起（与 SQL 一致），start<1 或 length≤0 得空串 | 开发 | 评测发现模型按 SQL 习惯取年份 `substr(month, 1, 4)` 得到 "024-" |
| D97 | 用了相对时间的协议，结果缓存的键追加协议时区下的当天日期；引用 `ctx.now`、`ctx.requestId`、调用者凭据的协议照旧不缓存 | 开发 | 相对时间不在编译期固定之后，缓存必须跟着日期走，否则跨天返回昨天的“近 N 个月” |
| D98 | 升级守卫：已有服务的验收用例原样带到新版本；模型改了步骤 id 时，编译器之外追加一条语义错误喂回去（“不要改步骤的 id”）；删了入参时旧用例照旧带着，回复里点明哪几条会被挡住 | 开发 | 评测发现升级后旧用例引用的步骤名对不上，激活被拒却说不清原因 |
| D99 | 提示更具体：`join` 缺 `left`/`right`、`limit` 的 `count` 里写了模板（应改用 having、take 或 filter）、`<range>` 的 last 与 from/to 混用或都没写，各给针对性的修复提示 | 开发 | 这几类错误模型反复改不对，提示具体之后一轮就改对 |
| D100 | 试运行通过之后再核对：输出里整列为空或零行、新建服务多暴露了需求没要的 MCP 或定时、话说了一半（没有协议也没有 json），各提醒模型一次；它坚持原样就照收，回复里把可疑之处告诉用户。提醒的那一轮不算“按反馈改” | 开发 | 编译与试运行都拦不住“只取了当期一期、lag 取不到上一期”这类错误（环比两种写法都栽在这里），也拦不住照抄示例多加的 `<mcp>`；加上之后模型自己改对了 |
| D101 | `<query>` 里时间区间的边界（from、to）一律并成 `concat(…)` 表达式，渲染出来一定是带引号的文本；SQL 模板的字面量渲染对 `concat` 的结果不按入参类型转成数字。绝对区间的 from、to 两端都包含 | 开发 | 模型写 `from="{{ inputs.year }}-01"`，原样交给渲染器成了算式 `month >= 2025-01`，一行都查不到 |
| D102 | 示例决定暴露方式：提示词里的示例只暴露“用户那句话”里要的东西（没说给大模型用就不写 `<mcp>`），规则里同步写明；评测新增“暴露方式与需求一致”一项 | 开发 | 模型照抄示例，规则文字压不过示例：33 条新建里 32 条多暴露了 MCP。改了示例之后降到 0 到 1 条，再由 D100 的守卫兜底 |
| D103 | 协议里的“现在”只有运行时钟 `ctx.now`（引擎注入的 ISO 文本），`periodStart`、`periodEnd` 必须解析它；内核任何地方都不直接读系统时钟。有回归测试守着（时钟定在 2025-06-15 跑“近 30 天”） | 开发 | 以前只认 Date 和数字，遇到文本就悄悄退回系统时钟，注入的时钟不生效。日期碰巧相同时看不出来（前四轮评测都在同一天跑），跨过零点后“近 N 天”整体错位一天才暴露 |
| D119 | 对话智能体的工具范围按环境给：有渲染目标才教 `render`，登记了出站白名单才教 `http`（`agent/model/context.ts` 的“能用的工具”）。语言参考补两段：文件怎么交付（下载写 `as="download"`、正文写 `as="content"`，都要有接口用 `returns` 指向它）；外部接口返回的 JSON 怎么取字段（加一个 `expr` 步骤，`from` 写 http 步骤的 id，表达式里写 步骤id.字段名） | 开发 | 之前让它导出 CSV、查汇率一律回绝，尽管协议与环境都支持。评测新增 c48（导出下载）、c49（Markdown 简报），两种写法都对。JSON 产物不是表格、不能直接接 formula，模型曾改 3 轮改不对 |
| D120 | 新建不能撞已有服务的 id：提示词写明；模型仍撞时提醒它换一个（`idClash`）；没换就按“给旧服务出新一版”处理，回复里说明白 | 开发 | 在新建页描述一个与已有服务相同的需求，模型沿用了已有服务的 id，流程变成了给旧服务出新一版，回复里却说“我来创建” |
| D121 | 编译器告警 `CACHE_INEFFECTIVE`（`protocol/facts.ts` 的 `cacheTtlWarnings`）：配了缓存时长，却引用了时钟或请求号、结果依赖调用者、或有下载类输出——缓存不会生效，告警附改法；示例与模板改用相对时间；智能体看到告警提醒模型改一次 | 开发 | 用户要“结果缓存 5 分钟”，模型照示例在取年度目标时引用了 `ctx.now`：协议配了缓存时长，网关却不缓存，编译器一个字没提 |
| D122 | 编译错误 `CONTENT_UNRETURNED`（`protocol/rules.ts`）：content 输出必须有接口用 `returns` 指向它。智能体再守一道（`missingDelivery`）：需求说了要文件，而输出还是 inline 或没有接口 `returns` 它，提醒一次 | 开发 | 教了交付方式之后，模型仍有一两次把 `as` 写到 `<api>` 上，调用接口拿不到文件 |
| D123 | 点完成时固化验收用例（`fixTestCase`）：只有表格产物才断言行数与字段范围；文件、文本产物只固化“这组入参能跑通、产物存在” | 开发 | 对话生成的导出服务调试、完成都正常，激活却被拒：“产物「report.report」不是表格，不能断言行数或字段范围” |
| D124 | 模型的说明要与协议对得上：现状已满足时第一句讲明“已经是这样，这次没有改动”；协议与改动前只差空白时沿用原来那一份（不用重新调试），回复末尾如实写明“这一轮协议没有变化”（`sameProtocol`） | 开发 | 模型原样交回协议，回复却写“我加了可选入参 region”；只差空白的协议还会让页面要求重新调试 |
| D125 | 完全看不出要什么数据时不猜着写：问清楚要查哪方面的数据、怎么用。看得出要什么、只是说得含糊时，按最常见的业务含义理解并写明假设 | 开发 | 说“帮我做个好用的东西”，规则只说“含糊时按最常见的业务含义理解”，模型随便猜了一个服务写出来 |
| D126 | 结果核对再添两条：需求提了定时而协议里没有 `<schedule>`（`missingExposure`）、需求没要却暴露了 MCP 或定时，各提醒一次。判“需求要了什么”按提法判（`asksFor`）：「去掉 MCP，只保留接口」是在说不要它 | 开发 | “每分钟统计一次”没写成定时任务。第十一轮评测里按关键词判，把「去掉 MCP」反过来当成要加，模型被提醒后把它补了回去；改成按提法判之后第十二轮恢复 |
| D127 | 版本页签加“激活此版本”：被换下来的旧版本可以显式激活，不兼容时先勾选确认（与激活不兼容的新版本同一个流程）；一键回退的悬停说明指路到它 | 开发 | 不兼容升级之后“回退到上一版”不可点，悬停说明指向的按钮在页面上并不存在，而接口其实支持显式激活旧版本 |

## 对接与落地（2026-12-27 第二次更新）

| 编号 | 决策 | 来源 | 备注 |
| --- | --- | --- | --- |
| D104 | 所有对内网服务的接缝收进一个目录 `src/platform/`。`ports.ts` 是端口契约（协议平台的实现唯一直接引用的文件）；`index.ts` 是装配入口并再导出全部实现；`config.ts` 是对接层认的全部环境变量；`local/` 本机假实现、`mysql/` 存储、`model-gateway/` 网关客户端；`intranet/` 是内网对接桩，每个文件头写明平台事实与要做的事。协议平台的实现（内核、装配层、控制台）一行不动 | 用户 | 你要求：所有对内网服务的对接接口放到一个统一目录下，内网对接时仅改这个目录内的东西，不修改任何协议平台实现逻辑 |
| D105 | 边界写成会失败的测试（`test/architecture.test.ts`）：依赖方向单向（对接层不依赖装配层与包出口）；协议平台的实现只引用 `platform/ports.ts`，直接用 `platform/index.ts` 里实现的只有四个装配入口文件（`start.ts`、`demo.ts`、`console/index.ts`、`index.ts`），其余只能 `import type`；内网目录只被 `platform/index.ts` 引用；协议平台的实现不读环境变量（只有 `start.ts` 例外） | 开发 | 挪文件是一次性的，边界会被下一次改动磨掉；写成测试才守得住。演示数据的天数 `DSP_HISTORY_DAYS` 原来在 `seed.ts` 里读，也改成由命令行入口读、经选项传进去 |
| D106 | 两个环境的提交隔离：`npm run platform:baseline` 记录基线 `platform-baseline.json`——对接目录以外每个文件、内网对接目录每个文件的 SHA-256（文本先统一换行符，Windows 与 Linux 记出的结果一样；依赖、运行产物与 `verify/` 下生成的验证证据不计）；内网侧 `npm run platform:check` 逐文件比对，改了、少了、多了都列出来；本地侧 `-- --intranet` 证明本地提交没碰内网目录；`npm run platform:sync -- <目录> --apply` 把本地新版本复制过去，内网的 `src/platform/intranet/` 一个字节都不动，本地新增的桩只列出不带过去 | 用户 | 你要求把两个环境的提交隔离开、不会冲突。做法是让两边改的文件集合不相交：本地从不提交内网目录的正文，内网只提交 `src/platform/`；同步不整包覆盖 |
| D107 | 装配入口 `createPlatform(options)`：`mode` 是 `intranet` 时用内网实现，否则本机假实现（可选 MySQL 存储、目录产物库、模型网关）。选项全部显式给；命令行入口用 `platformOptionsFromEnv` 从环境变量拼出来（只认 `DSP_PLATFORM`、`DEPLOY_ENV`、`DSP_MYSQL_URL`、`DSP_ARTIFACT_DIR`、`DSP_OUTBOUND`、`DSP_DIALOGUE`、`DSP_HISTORY_DAYS`、`DSP_LLM_*`），写错的值直接报错 | 开发 | 库代码不读环境变量：测试里 `createConsoleState()` 不会因为环境里设了 `DSP_MYSQL_URL` 就去连库 |
| D108 | 内网桩“用到即报未对接”：没接的端口装成一个每个方法都抛 `DspError`（TOOL）的对象，错误里写明改 `intranet/` 下哪个文件、接平台的什么；启动时列在 `Platform.pending` 里。鉴权没接时返回 null（一律 401）；沙箱按不可用处理；渲染的目标列表为空；缓存不缓存、限流是单实例的临时实现；文件解析先用本机的。内网模式缺库、缺产物目录、缺编译器都起不来，也不种演示数据、没有演示账号 | 开发 | 可以一项一项接、接好一项验一项，不必一次全接完才第一次启动；但内网的库里绝不能出现编造的服务 |
| D109 | 模型客户端的调用形状（`ChatMessage`、`CompleteRequest`、`CompleteResult`、`MessagesClient`、失败形状 `ModelGatewayFailure`）与“令牌怎么出示”（`SESSION_COOKIE`、`presentedToken`）声明在 `ports.ts`；对话智能体按错误对象的形状（name 与 kind）认网关失败，不再 `instanceof` 实现里的类 | 开发 | 不改这一条，控制台的智能体与会话就得直接引用网关实现与假实现，D105 的边界第一个破口就在这里 |
| D110 | 内核账本的库由对接层给：`platform/kernel-store.ts` 交出地址、表名后缀（跟 `DEPLOY_ENV`，与协议平台的表同一个环境）、连接与建表；dsp 对内核包只有动态加载；账本的建表语句与老版本 MySQL 的降级写法只在内核的 `platform/ddl.ts` 一处（`ensureKeelTables`），内核自己的契约测试与 dsp 的绑定共用 | 开发 | 以前账本的表名不带环境后缀，建表靠手工执行迁移文件；对话经内核的重启用例曾因表没建好而超时，现在接库 10/10 |
| D111 | 内核包同样收口：MySQL 账本存储（`mysql-command-store.ts`）与建表（`ddl.ts`）并进 `harness/src/platform/`（原来在 `src/store/`），适配器层只剩这一个目录，只有包入口 `index.ts` 可以引用它；目录里的 `README.md` 列出每个文件对应的平台事实 | 开发 | 与 dsp 同一个约定，接内网的人只记一件事：改 `src/platform/` |
| D112 | 激活时带上看过的那一版的内容哈希（`ActivateOptions.expectedHash`）：与当前记录的内容哈希不一致就报 CONFLICT“内容在你确认之后变了：草稿被重新保存”；详情接口给出 `contentHash`，页面的激活弹窗原样带回去 | 开发 | 保存时最新的草稿会被覆盖（同一个版本号、内容换了）；两个人同时在一个草稿上工作时，不带上就会激活一份没人看过的协议 |
| D113 | 运行期把产物库接进工具端口：`createRuntime` 把 `ports.artifacts` 并进交给执行器的工具端口；声明成文件的文本产物（`<out type='file'>`）与 HTTP 响应体存进产物库，不再报“产物库未启用” | 开发 | 装配时漏接的一根线，接库与目录产物库都验过之后才在走查里露出来；`test/console-assembly.test.ts` 守着（撤掉修复它会失败） |
| D114 | 内核扩展宿主（`harness/src/load/extensions.ts`）：扩展是加载计划里显式的一项对象，声明标识、版本、带来的工具与失败规则；验签先查形状合不合契约（标识、版本、工具名与效果、规则的种类与匹配式），再算签名——对“声明了什么”算的哈希，与键的书写顺序和执行代码无关；加载计划里固定的签名与加载出来的不一致就拒绝；登记表把各扩展的工具并成一张表（门禁的能力集与交给 SDK 的工具定义看到的必须是同一张），同一个扩展登记两次、两个工具重名都在登记时报错；先全部验过再登记，出错时不留一半 | 开发 | 照 Piora 的 extension-config 与平台的扩展注册表：不做目录扫描、不自动发现；扩展开启了却变了样（多了一个有副作用的工具）宁可起不来 |
| D115 | 控制台补上五处：新建时要求与已有服务相似就提示“可能已有相似的服务”，逐条说明像在哪里（标识同域、查同样的表、名称重合、接口路径相近）；详情页的口径指纹面板比较这一版与上一个激活过的版本引用的语义定义；监控页加近 30 天、近 90 天（`DSP_HISTORY_DAYS` 控制合成多少天）；暴露里的定时写明下一次触发的时刻；文件入参在调试页有选文件的控件。另加一个文件入参的演示服务（上传客户名单，比对近 N 个月销售额） | 开发 | 平台的口径是原地更新的，没有版本链，需要指纹巡检才知道引用的定义变没变；重复建设是这类产品最常见的浪费 |
| D116 | 窄屏：样式表里“1024 以下单列为准”的规则写在按 1400 宽收窄服务列表的规则之前，被后者盖掉；在文件末尾重新声明一次。走查在 390 宽下验服务列表、详情、监控、新建四个页面都没有整页横向滚动 | 开发 | 以前的走查只在 1440 宽下看；这次系统地验窄屏才发现 |
| D117 | 可重放的浏览器走查：`verify/walkthrough-server.mts` 起一个控制台，配一个按脚本回答的智能体替身（与模型版智能体同一个接口，只对一句话回一份新建模式的草稿）；`verify/walkthrough-check.mjs` 用独立的无头 Edge 按 DevTools 协议走 12 项（登录、列表、相似提示、下次触发、口径指纹、选文件、监控 30/90 天、手机宽度四个页面），结论写进 `verify/walkthrough-report.txt`，截图在 `verify/shots/walk-v22/`。接库的测试按文件分开跑 | 开发 | 离线规则版对已存在的模板服务一律按“修改”处理，相似提示只在“新建”模式出现，离线走不到；带着 `DSP_MYSQL_URL` 跑全量时几个测试文件并行写同一组表会互相等锁 |
| D118 | 评测第十轮（批名 full10，提示词补了 id 规则之后重跑）：两种写法仍然 42/42 正确、暴露方式 33/33、该拒绝的 5/5；一次就对 38/42（声明式）与 37/42（手写）；第一轮就编译通过 38/42 与 40/42；平均模型耗时 6.1 秒与 8.4 秒 | 开发 | 结果没有退步，这一轮没有再改提示词 |
| D128 | 下载链接的登记跟着产物库走：`ArtifactStore` 端口多一个可选的登记保管处 `links`（`put`、`active`）；网关的 `FileRegistry` 登记时写穿进去、启动时把没过期的装回内存表（`ready`，`handle` 先等它）；目录产物库把它落在 `links/` 下并随清理一起清，内存产物库留在内存；没给保管处的产物库行为不变 | 开发 | 验收的重启核对（S13-04）里发现：重启前导出的 CSV 按原链接去取是 404，文件本身还在目录里——登记只在网关的进程内存里 |
| D129 | 验收做法：起一个贴近真实部署的实例（MySQL 5.5、产物目录、内核账本、真调度器、90 天调用历史、真实模型），独立的无头 Edge 以真实用户的操作方式从头走一遍 142 项（`verify/acceptance.mjs`、`verify/acceptance-agent.mjs`），再直连接口核对；逐项的操作、预期、实际、截图落盘，`verify/acceptance-report.mjs` 生成验收清单 | 用户 | 你要求启动前后端、用浏览器自动化做真实用户仿真、跑真代码真模型、整理验收清单。13 节 142 项全部通过；走查中发现并修复 15 处，另在评测里发现并修复 2 处（D126 的按提法判、D130 的比值规则），都补了自动化测试；修完在空库上把整轮从头重跑 |
| D130 | 评测扩到 49 条（`eval/cases.ts`：新建 35、修改 9、该拒绝 5），新增 c48（导出 CSV 下载）与 c49（Markdown 简报）。第十一轮（full11）：声明式 43/44、手写 43/44，没对的是声明式的 u25（“去掉 MCP，只保留接口”被守卫反过来提醒成补上 MCP，见 D126）与手写的 c47（累计值：模型把时间窗口的起止写反）。第十二轮（full12）：声明式 43/44、手写 44/44，没对的是声明式的 c16（同比：只有当期一段数据，硬凑出 `current / (current / (1 + 0)) - 1` 这样的比值）。规则第 11 条补一句：比值的分子分母要各自真的取到数，同比、环比先照示例多取一段再相除 | 开发 | 累计与同比都是“往前多看一段”的时间对比，是模型最不稳的一类；示例里本来就有可靠写法（多取 12 个月、`lag`、两段分别求和再相除），模型偶发偏离。编译与试运行拦不住这类错误：公式能跑通，只是算的不是用户要的数 |
| D131 | 评测第十三轮（full13，规则补了比值那一句之后复跑）：两种写法都是 44/44 正确、暴露方式 35/35、该拒绝的 5/5；一次就对 38/44（声明式）与 39/44（手写）；第一轮就编译通过 39/44 与 40/44；平均模型耗时 6.5 秒与 14.2 秒 | 开发 | 结果没有退步。三轮合计声明式 130/132、手写 131/132；手写的耗时各轮在 6 到 14 秒之间，网关的波动比写法之间的差别大，耗时上的结论只宜说“相当” |

## 两位专家意见不同、我没有完全采纳的地方

1. **小表下推**（A）：不超过两千行的维表参数化下推到事实表所在的库。与本轮“字面量渲染”可以并存，但实现复杂，列为第二版的优化项。
2. **加载器宽容修复**（B）：对属性值里裸露的小于号与与号自动修复。本轮表达式已经移出属性，这类错误会很少，解析器保持严格，先不放宽。
3. **取消 `in` 元素**（B 的方案里依赖全靠 `from`）：保留了 `in`，但只用于改名和取具名产物。
| D132 | 写操作开放：effect="write" 照常编译，出站白名单按 write 放行；含写操作须第二人激活、不能注册 MCP、整体不缓存；接口、MCP、定时调用放行写步骤，调试运行默认不放行（runDebug 的 allowWrites），验收用例在激活时放行 | 开发 | 10 号样例从「编译被拒」改成全链路可用 |
| D133 | 异步调用：Prefer: respond-async → 202 加任务号；JobStore（内存 + MySQL 第六张表 data_agent_dsp_job）；GET /dsp/jobs/:id 只给发起者与管理员；重启对账：纯读重跑、含写标 interrupted；调用记录 trigger=async | 开发 | 用重建的 MySQL 5.5 实例验证跨重启恢复 |
| D134 | 内置文件类渲染：纯 TS 零依赖实现 xlsx、docx、pptx、pdf、parquet、svg、png（自带 ZIP 写入器、PDF 写入器、Parquet 写入器、图表引擎 + TrueType 光栅化）；本机与内网默认都用，平台有自己的渲染服务时替换 | 用户 | 你点名「沙箱和文件类渲染差什么」；png 需要本机字体（DSP_FONT_FILE 可指定） |
| D135 | 内置脚本沙箱：worker + node:vm 空白上下文，构造器逃逸封死，死循环超时、内存上限，启动自检全过才 isAvailable；脚本入参的表格按行数组传入；本机与内网默认都用 | 用户 | 你点名「沙箱差什么」；只跑 javascript，不提供 Python |
| D136 | 对话生成 script 与 llm 步骤：按环境列出；llm 须第二人激活、不缓存、机密不可；评测 r33 转正向、r35 转「能做的做 + 做不到的说明」，验收对应两节同步 | 用户 | 你点名「产品里建不出来大模型和脚本步骤」：是提示词不让写 |
| D137 | 同源关联的落实口径（D02 落地）：演示、示例与 01 号样例合并成一条 SQL；query 风格示例改单表纯 <query>（验收 S6-04 曾因示例含手写 SQL 连续失败）；12 号样例保留 formula 关联教语法并预期一条告警 | 开发 | 教学材料要身体力行：示例里的写法模型会照抄 |
| D138 | 事件触发：<event topic> + POST /dsp/events/<topic>（载荷 JSON、固定 arg 优先、sso 鉴权、trigger=event）；topic 形状层校验、入参声明查 EVENT_ARG；MQ 消费是内网端口 | 开发 | 生产上也可以不经 HTTP 直接交给执行器 |
| D139 | 接口签名：HMAC-SHA256 签名/校验工具（X-Dsp-Signature: t=,v1=；容差 5 分钟、定时安全比较）；入站验签挂在平台网关 | 开发 | 密钥来源在平台，不在协议里 |
| D140 | 通知端口：NotifyPort + 发件箱替身（DSP_NOTIFY_DIR 或产物目录 notify/），本机与内网默认；平台有自己的通知服务时替换 | 开发 | 协议里暂无消费点，留给平台内部与后续协议 |
| D141 | 流式输出：Accept: text/event-stream 推 step/result/error（SSE）；流只做观测，正式交付走普通接口 | 开发 | SSE 响应形状收进 gateway/types |
| D142 | 对接缺陷 P0-1：DataPermissionPort 加可选 authorizeSql（auth_sql 语义）；sql 工具先走重写、拒绝即不执行，没实现才回退表级 check | 开发 | 只接表级 check 会静默丢行级权限，属安全缺陷；保持向后兼容 |
| D143 | 对接缺陷 P0-2：SemanticsPort 精确目录契约（listTables / listColumns / enumValues / definitionsFingerprint，保留 describeTable）；禁止用 MCP 模糊检索充数 | 开发 | 平台侧要精确目录 REST 或只读直查语义库（PG-1），内网二选一 |
| D144 | 对接缺陷 P0-3：QueryResult.truncated?——给了信它，没给保留多取一行与平台上限的保守判断；演示查询显式 false 消除假阳性 | 开发 | queryReadOnly 一万行静默截断且无标记；平台侧补标记（PG-2）后照搬 |
| D145 | 对接缺陷 P0-4：宿主契约——SessionPort 进 platform/session.ts（契约文件，守卫白名单加它）；控制台会话全走端口；DSP_SESSION_COOKIE / DSP_BASE_PATH / DSP_TRUST_PROXY；部署形态按报告建议 A（独立 Node + nginx 反代 SSO 透传） | 开发 | SSO 发 Cookie 与页面跳转属于平台宿主 |
| D146 | 边界版本化：ports.ts / session.ts 只做向后兼容增量，破坏性变更升版本并同步基线；本地可跟随契约变更更新 intranet 桩签名与接法文档，不做对接实现 | 开发 | 改契约必须回本地发版，内网基线才不失效 |
| D147 | 对接缺陷 P0-5 / P0-6 核实：DDL 迁移与产物下载代理 DSP 侧早已就绪（migrations/dsp_tables.sql + harness 内核迁移 SQL；GET /dsp/files/{handle} 鉴权 + 时效 + 归属 + 流式）；本轮重新生成核对、补文档 | 开发 | 评估报告按文档判断（本机无源码） |
| D148 | 探索性测试发现两处真实缺陷：① 宿主前缀下下载/交付地址缺前缀（deliver.ts 硬编码 FILES_PREFIX）→ GatewayOptions.basePath 贯通网关与 MCP 交付；② 前缀下上传被当 JSON 解析（http-server 按裸路径判 raw）→ toGatewayRequest 等支持 basePath。另修文档漂移：表 3-14 十七个端口 → 二十二个端口契约，表 3-18 补 session.ts，架构测试表述与演示图过时句一并改 | 开发 | 宿主契约 13 项实测全过；intranet 启动 CheckEnv 未对接时按设计 fail-closed；Git Bash 路径转换被配置守卫正确拒绝 |
| D149 | 外网修复包 P0-1：数据源登记 requiresSqlRewrite；编译期从 CheckEnv 盖到计划，运行期适配器没实现 authorizeSql 一律拒绝，禁止回退表级 check | 开发 | 只接表级 check 会静默丢行级权限 |
| D150 | 外网修复包 P0-2：authorizeSql 放行必带语句，只回「允许」不给语句按适配器协议错误拒绝执行（fail-closed） | 开发 | 走重写入口就交语句 |
| D151 | 外网修复包 P0-3：截断上限取步骤/平台/数据源三者最小值（DatasourceInfo.maxRows → datasourceMaxRows）；适配器行数等于上限时置 truncated；补 9999/10000/10001 边界测试 | 开发 | 平台源静默压一万行，边界会误判 |
| D152 | 外网修复包 P1-1：DSP_TRUSTED_PROXIES（IP/CIDR 清单）取代布尔信任；请求带 remoteAddress；只对可信来源采信转发头、放开 MCP 回环检查；DSP_TRUST_PROXY=1 兼容保留 | 开发 | 布尔信任等于信任伪造的转发头 |
| D153 | 外网修复包 P1-2：会话 Cookie Path 跟宿主前缀、HTTPS 带 Secure；控制台非只读接口 Origin 与 Host 同源校验，跨站拒绝 | 开发 | 前缀部署下 Cookie 只发给前缀 |
| D154 | 外网修复包 P1-3/P1-4：.gitattributes（eol=lf）防 CRLF 假失败；四份规格（001/002/003/006）补齐 SSO、精确目录、截断、authorizeSql、宿主契约与迁移说明 | 开发 | 内网侧 SsoProvider 与 /console/api/sso/* 随 sync 合并 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D149 | 外网修复包 P0-1：数据源登记 requiresSqlRewrite；编译期从 CheckEnv 盖到计划，运行期适配器没实现 authorizeSql 一律拒绝，禁止回退表级 check | 开发 | 只接表级 check 会静默丢行级权限 |
| D150 | 外网修复包 P0-2：authorizeSql 放行必带语句，只回「允许」不给语句按适配器协议错误拒绝执行（fail-closed） | 开发 | 走重写入口就交语句 |
| D151 | 外网修复包 P0-3：截断上限取步骤/平台/数据源三者最小值（DatasourceInfo.maxRows → datasourceMaxRows）；适配器行数等于上限时置 truncated；补 9999/10000/10001 边界测试 | 开发 | 平台源静默压一万行，边界会误判 |
| D152 | 外网修复包 P1-1：DSP_TRUSTED_PROXIES（IP/CIDR 清单）取代布尔信任；请求带 remoteAddress；只对可信来源采信转发头、放开 MCP 回环检查；DSP_TRUST_PROXY=1 兼容保留 | 开发 | 布尔信任等于信任伪造的转发头 |
| D153 | 外网修复包 P1-2：会话 Cookie Path 跟宿主前缀、HTTPS 带 Secure；控制台非只读接口 Origin 与 Host 同源校验，跨站拒绝 | 开发 | 前缀部署下 Cookie 只发给前缀 |
| D154 | 外网修复包 P1-3/P1-4：.gitattributes（eol=lf）防 CRLF 假失败；四份规格（001/002/003/006）补齐 SSO、精确目录、截断、authorizeSql、宿主契约与迁移说明 | 开发 | 内网侧 SsoProvider 与 /console/api/sso/* 随 sync 合并 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D148 | 探索性测试发现两处真实缺陷：① 宿主前缀下下载/交付地址缺前缀（deliver.ts 硬编码 FILES_PREFIX）→ GatewayOptions.basePath 贯通网关与 MCP 交付；② 前缀下上传被当 JSON 解析（http-server 按裸路径判 raw）→ toGatewayRequest 等支持 basePath。另修文档漂移：表 3-14 十七个端口 → 二十二个端口契约，表 3-18 补 session.ts，架构测试表述与演示图过时句一并改 | 开发 | 宿主契约 13 项实测全过；intranet 启动 CheckEnv 未对接时按设计 fail-closed；Git Bash 路径转换被配置守卫正确拒绝 |
| D149 | 外网修复包 P0-1：数据源登记 requiresSqlRewrite；编译期从 CheckEnv 盖到计划，运行期适配器没实现 authorizeSql 一律拒绝，禁止回退表级 check | 开发 | 只接表级 check 会静默丢行级权限 |
| D150 | 外网修复包 P0-2：authorizeSql 放行必带语句，只回「允许」不给语句按适配器协议错误拒绝执行（fail-closed） | 开发 | 走重写入口就交语句 |
| D151 | 外网修复包 P0-3：截断上限取步骤/平台/数据源三者最小值（DatasourceInfo.maxRows → datasourceMaxRows）；适配器行数等于上限时置 truncated；补 9999/10000/10001 边界测试 | 开发 | 平台源静默压一万行，边界会误判 |
| D152 | 外网修复包 P1-1：DSP_TRUSTED_PROXIES（IP/CIDR 清单）取代布尔信任；请求带 remoteAddress；只对可信来源采信转发头、放开 MCP 回环检查；DSP_TRUST_PROXY=1 兼容保留 | 开发 | 布尔信任等于信任伪造的转发头 |
| D153 | 外网修复包 P1-2：会话 Cookie Path 跟宿主前缀、HTTPS 带 Secure；控制台非只读接口 Origin 与 Host 同源校验，跨站拒绝 | 开发 | 前缀部署下 Cookie 只发给前缀 |
| D154 | 外网修复包 P1-3/P1-4：.gitattributes（eol=lf）防 CRLF 假失败；四份规格（001/002/003/006）补齐 SSO、精确目录、截断、authorizeSql、宿主契约与迁移说明 | 开发 | 内网侧 SsoProvider 与 /console/api/sso/* 随 sync 合并 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D149 | 外网修复包 P0-1：数据源登记 requiresSqlRewrite；编译期从 CheckEnv 盖到计划，运行期适配器没实现 authorizeSql 一律拒绝，禁止回退表级 check | 开发 | 只接表级 check 会静默丢行级权限 |
| D150 | 外网修复包 P0-2：authorizeSql 放行必带语句，只回「允许」不给语句按适配器协议错误拒绝执行（fail-closed） | 开发 | 走重写入口就交语句 |
| D151 | 外网修复包 P0-3：截断上限取步骤/平台/数据源三者最小值（DatasourceInfo.maxRows → datasourceMaxRows）；适配器行数等于上限时置 truncated；补 9999/10000/10001 边界测试 | 开发 | 平台源静默压一万行，边界会误判 |
| D152 | 外网修复包 P1-1：DSP_TRUSTED_PROXIES（IP/CIDR 清单）取代布尔信任；请求带 remoteAddress；只对可信来源采信转发头、放开 MCP 回环检查；DSP_TRUST_PROXY=1 兼容保留 | 开发 | 布尔信任等于信任伪造的转发头 |
| D153 | 外网修复包 P1-2：会话 Cookie Path 跟宿主前缀、HTTPS 带 Secure；控制台非只读接口 Origin 与 Host 同源校验，跨站拒绝 | 开发 | 前缀部署下 Cookie 只发给前缀 |
| D154 | 外网修复包 P1-3/P1-4：.gitattributes（eol=lf）防 CRLF 假失败；四份规格（001/002/003/006）补齐 SSO、精确目录、截断、authorizeSql、宿主契约与迁移说明 | 开发 | 内网侧 SsoProvider 与 /console/api/sso/* 随 sync 合并 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D155 | 对话过程可见：新建服务页状态行按阶段走、思考过程默认折叠可展开（模型正文增量 + 每轮协议）；generate 进度事件、converse 第四参、agent/converse 的 SSE 分支、页面 converseStream | 用户 | 你提出「永远只显示模型正在写协议」要改成可见进展与中间产物；探索语义与写协议共用一条路 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D156 | 建服务的历史会话可回看：每轮记一条（消息、回复、当时的协议、服务标识），侧栏「会话记录」点一条载入调试区；GET /console/api/agent/history；未登记数据源错误列出已登记清单、环境信息明写「只能用清单里的 id」；内存保存重启清空 | 用户 | 你问「为什么不能查看建服务的历史会话」；与 D155 同属对话可见性 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D157 | 统一配置读取：进程环境 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值；默认仓库根 .env，DSP_ENV_FILE 显式指定，DSP_ENV_FILE_REQUIRED=1 缺即失败；只读白名单键；密钥不进说明 | 开发 | 外网需求 2026-12-29；start.ts 改 await loadPlatformCli 并打印配置来源 |
| D158 | 配置中心扩展接口：ConfigProvider{name, load, watch?} + registerConfigProvider + DSP_CONFIG_PROVIDER；没登记/不可用回退 .env 并写日志；核心不引入任何配置中心 SDK | 开发 | 只设计不实现，外部 overlay 注入 |
| D159 | 真实华为 SSO 契约：intranet/sso.ts 的 SsoProvider + SSO_ENV 三键进白名单；核心不写华为域名与 W3 参数；devLogin 仅本地；未对接桩一律没配好、不认人 | 开发 | 生产须配 authorize/logout 地址并关 devLogin |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D160 | 对话回复附试运行样例：表格前 3 行附在回复里（机密/秘密级不附、指路调试面板）；语言参考补「没有手工 SQL 输入框」；验收等待上限 150→240 秒 | 用户 | 你问「为什么不能帮我查询」：模型不直查是设计（只编排协议），试运行数据其实已查到，补上展示；harness 是命令账本不是 SQL 执行器 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D161 | 语义检索端口：platform/retrieval.ts 契约 + available() 降级 + 隔离强制（datasourceIds 必填、回填二次校验）；内网桩 available=false、演示检索（中文 2 字滑动窗口） | 开发 | 检索找相关、目录把关；不可用回退全量目录并写明 |
| D162 | 数据源范围：Draft.datasourceIds + 页面多选（记住上次）+ 换范围清上下文；范围收口三层（检索/环境信息/范围过滤的编译环境，CheckEnv.tableDatasources） | 开发 | 范围外数据源与表编译直接「未登记」拒绝 |
| D163 | 结构化澄清：questions 进回复 json、status=need_input 不生成协议、answers 下轮回传、轮次上限 3 强制生成、页面卡片必填门 | 开发 | 提示词列六条触发规则 |
| D164 | 检索接入上下文：命中替代全量目录（分段 payload 精简）、没命中/不可用回退；提示词加检索格式与「线索非事实源」 | 开发 | S2/S5/S8/S9 平台侧 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D165 | 单点登录页面框架：SsoProvider 契约提到 platform/sso.ts；console 三入口（login 带 state 302、callback 换票下 Cookie、logout 跳提供方）+ session 暴露 configured/login + 登录页 SSO 按钮；生产无 devLogin 时页面登录 400 | 用户 | 内网注入真实实现即得真实 SSO Cookie；核心零华为依赖 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |
| D166 | 推理过程可见：thinking/onThinking 进契约，Collector 单独收推理不进正文，anthropic 处理 thinking_delta/thinking 块，agent 打开 thinking，SSE thinking 事件 + 思考气泡「推理过程」区块 | 开发 | 修推理被吞与推理占 max_tokens 致正文截断 |
| D167 | 试运行身份：converse 第五参 principal，api 两入口传登录用户，dryRun 透传 runDebug；没给仍按 owner debug 兜底 | 开发 | 修内网权限适配器拿 ownerId 当 account_code 致「有权限也说没权限」 |

