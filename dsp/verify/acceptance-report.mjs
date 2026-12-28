// acceptance-report.mjs — 把验收走查（acceptance.mjs）与补充验证的结果整理成一份 Markdown 验收清单。
// 用法：node --no-warnings verify/acceptance-report.mjs --out <输出的 .md> [--model <模型名>] [--eval <评测批名，默认 full11>] [--skip multi-node,load]
// 读的都是 verify/ 下各脚本落盘的结果（评测读 ../eval/out/report-<批名>.md）；追加写的 jsonl 只取最后一批（与最后一条相差 30 分钟以内的）。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const arg = (name, fallback) => { const at = process.argv.indexOf(name); return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback; };
const OUT = arg("--out", "");
const MODEL = arg("--model", "模型网关上的真实模型");
const EVAL = arg("--eval", "full11");
const SKIP = arg("--skip", "").split(",").filter((x) => x !== "");
/** 结果文件：默认是走查脚本写的那一份；要回顾留底的旧结果时换一个路径。 */
const RESULTS_FILE = arg("--results", "");
if (OUT === "") { console.error("要用 --out 给出输出的 .md 路径"); process.exit(2); }

const readJson = (name) => (existsSync(`${HERE}${name}`) ? JSON.parse(readFileSync(`${HERE}${name}`, "utf8")) : undefined);
const readJsonl = (name) => readJsonlPath(`${HERE}${name}`);
const readJsonlPath = (path) => (existsSync(path) ? readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line)) : []);
const latestBatch = (rows) => {
  if (rows.length === 0) return [];
  const last = Date.parse(rows.at(-1).at);
  return rows.filter((row) => Math.abs(Date.parse(row.at) - last) < 30 * 60_000);
};
const cell = (text, max = 420) => {
  const flat = String(text ?? "").replace(/\|/g, "｜").replace(/\r/g, "").trim();
  return (flat.length > max ? `${flat.slice(0, max)}…（全文见结果文件）` : flat).replace(/\n/g, "<br>");
};
const pct = (part, total) => (total === 0 ? "—" : `${Math.round((part / total) * 1000) / 10}%`);
const time = (iso) => new Date(iso).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });

const rows = RESULTS_FILE === "" ? readJsonl("acceptance-results.jsonl") : readJsonlPath(RESULTS_FILE);
const multiNode = SKIP.includes("multi-node") ? [] : latestBatch(readJsonl("multi-node-results.jsonl"));
const load = SKIP.includes("load") ? undefined : readJson("load-results.json");
const httpExtra = SKIP.includes("http-extra") ? [] : latestBatch(readJsonl("http-results-extra.jsonl"));
const mcpSdk = SKIP.includes("mcp-sdk") ? undefined : readJson("mcp-sdk-results.json");

// 模型评测（eval/run.ts 跑出来的汇总表）：两种写法各取几项指标
const EVAL_METRICS = ["编译通过（最终）", "默认入参试运行通过（最终）", "结果正确（最终）", "一次就对（没让它改，结果就对）", "该拒绝的拒绝对了", "平均轮数", "平均模型耗时（秒）"];
const evalReport = (() => {
  const path = `${HERE}../eval/out/report-${EVAL}.md`;
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const setLine = (text.match(/^- 评测集：(.+)$/m) ?? [])[1] ?? "";
  const styles = (text.match(/^\| 指标 \| (.+) \|$/m) ?? [])[1]?.split("|").map((s) => s.trim()).filter((s) => s !== "") ?? [];
  const pick = (metric) => (text.match(new RegExp(`^\\| ${metric.replace(/[（）()]/g, "\\$&")} \\| (.+) \\|$`, "m")) ?? [])[1]?.split("|").map((s) => s.trim()) ?? [];
  return { tag: EVAL, setLine, styles, metrics: EVAL_METRICS.map((metric) => [metric, pick(metric)]) };
})();

// ───────────── 走查中发现并已修复的问题（这一轮验收里修的；回归方式写在最后一列） ─────────────
const FIXED = [
  ["页面没有图标", "每次打开页面，浏览器都会去要 /favicon.ico，拿到 404，控制台多一条报错", "入口页没有声明图标", "加了一个图标文件并在页面入口声明", "console-api 测试：入口声明了图标、图标能取到"],
  ["演示调用历史与缓存策略对不上", "各大区销售汇总 v2 引用了时钟，网关不缓存，演示历史里却有「命中缓存」的记录；详情页不管配没配缓存一律写「按策略缓存」", "合成历史时按固定比例给所有服务造命中；页面只区分「引用了时钟」一种情况", "合成历史只给能缓存的版本造命中；客户销售排行的演示协议配上 5 分钟缓存；详情页「缓存」一行分三种情况写明（缓存 N 分钟 / 没配缓存时长 / 引用了时钟 / 结果依赖调用者）", "console-monitor-range 测试：不缓存的版本没有命中记录、配了缓存时长的有"],
  ["试调用面板带不了文件", "客户名单销售比对这种带文件入参的服务，在详情页试调用会报文件类型不对；POST 接口的普通入参也被丢掉（只放进了查询串）", "试调用只把入参拼进查询串，文件对象被转成了文字", "文件先上传拿句柄再放进请求体（和真实调用方一个走法）；非 GET 的入参一律进请求体", "console-api 测试：试调用带文件入参返回名单比对结果；验收 S5-07"],
  ["本机演示不校验枚举入参", "入参 region=mars 也能查（返回空结果），因为本机没有提供枚举维度的取值", "枚举取值是对接层的端口，本机演示没给", "本机给出演示维度的取值，清单外的值被拒；内网没对接上时仍只校验格式", "console-api 测试：清单外的值 400、清单内的 200；验收 S10-05"],
  ["源码里有一个原始 NUL 字节", "gateway/inputs.ts 被 grep 等工具当成二进制文件；文件名正则也没排除反斜杠", "正则里直接写了一个 NUL 字符", "改成 \\x00 转义写法，并把反斜杠一并排除", "file-input 测试：含反斜杠、NUL 的文件名被拒"],
  ["对话智能体撞用已有服务的 id", "在新建页描述一个与已有服务相同的需求，模型沿用了已有服务的 id，流程变成「给旧服务出新一版」，回复里却说「我来创建」，重复识别提示也没有出现", "提示词没有说新建时不能撞 id；智能体把「写出来的 id 是已有服务」一律当成修改", "提示词写明新建不能撞 id、相近也另起一个；撞了提醒模型换一个；仍撞则按出新一版处理并在回复里说明白", "model-agent 测试：换了按新建、没换按出新一版、点名修改不提醒；验收 S6-03 到 S6-06"],
  ["对话智能体一律拒绝导出与外部接口", "让它「导出 CSV」「调汇率接口」都被回绝，尽管协议支持 render、http 步骤，环境也配了渲染目标与出站白名单", "工具范围写死在提示词里，不看环境", "工具范围按环境给：有渲染目标才教 render，登记了出站白名单才教 http；语言参考补了两段语法；环境信息里写明演示接口的参数与返回。大模型与脚本步骤仍不由对话生成", "model-agent 测试：工具范围跟着环境走；验收 S6-19 到 S6-23e；评测新增 c48、c49"],
  ["声明了缓存却不会生效", "用户要「结果缓存 5 分钟」，模型照示例在取年度目标时引用了时钟 ctx.now：协议配了缓存时长，网关却不缓存，第二次调用没有命中；编译器一个字没提", "提示词示例自己用了时钟；编译器不检查「配了缓存却缓存不了」", "示例与规则版模板改成相对时间 periodStart(\"year\", 1, 0, false)；编译器对「配了缓存时长却引用了时钟或请求号、结果依赖调用者、有下载类输出」给出告警并附改法；智能体看到告警提醒模型改一次；详情页「缓存」一行补上下载类输出这种情况", "protocol-compile 测试：告警的四种情况、相对时间不告警；model-agent 测试：提醒一次、没改则告警随草稿给页面；验收 S6-15（第二次调用命中缓存）"],
  ["导出、简报这类产物是文件的服务激活不了", "对话生成「导出 CSV」的服务，调试、完成都正常，点激活被拒：「验收用例未全部通过 … 产物「report.report」不是表格，不能断言行数或字段范围」", "完成时把那次调试固化成验收用例，不分产物类型一律断言「至少 1 行、至多 N 行」；文件产物上这条断言必然失败", "只有表格产物才断言行数与字段；文件、文本产物只固化「这组入参能跑通、产物存在」", "console-api 测试：导出类服务固化不断言行数、能激活、接口直接给文件；验收 S6-19 到 S6-23e"],
  ["下载类需求没有教交付方式", "语言参考只说「输出指向文件产物」，没说 as=\"download\" 与接口的 returns；照此写出来的导出接口只返回一段带文件地址的 JSON，不是用户要的「下载」；教了之后模型仍会有一两次把 as 写到 <api> 上", "参考里缺这一段；交付方式的两个属性分散在两处，模型容易漏", "参考写明：用户要下载时输出加 as=\"download\"、接口用 returns 指向它，调用接口直接拿到文件；md、txt 这类正文写 as=\"content\"。智能体再守一道：需求说了要文件而输出还是 inline、或没有接口 returns 它，提醒模型一次。编译器新增一条：content 输出必须有接口用 returns 指向它，否则直接调用永远拿不到", "评测 c48、c49；验收 S6-19、S6-21、S6-23c；protocol-rules 测试 CONTENT_UNRETURNED"],
  ["模型的说明与协议对不上", "协议里本来就有可选入参 region，用户再说「加一个可选入参 region」，模型原样交回协议，回复里却写「我加了可选入参 region」；只差空白的协议还会让页面要求重新调试", "模型对「现状已满足」的说明不稳定；智能体只看协议不看说法", "提示词写明现状已满足时要在第一句讲明「已经是这样，这次没有改动」；智能体发现协议与改动前只差空白时沿用原来那一份（不用重新调试），并在回复末尾如实写明「这一轮协议没有变化」", "model-agent 测试：原样交回时回复带说明、协议不被空白改动替换；验收 S6-09"],
  ["外部接口的 JSON 里取字段没有教", "让它查汇率，模型想从接口返回的 JSON 里取 rates.CNY，先写成 formula 接 JSON、再写 unnest，试运行报「unnest 的 field 要作用在表格上」，改了 3 轮没改对", "语言参考只教了 http 步骤怎么声明返回，没教下游怎么取值；JSON 产物不是表格，formula 接不了", "参考里补上可靠写法：加一个 expr 步骤，from 写 http 步骤的 id，表达式里用 步骤id.字段名 取值（嵌套的写 步骤id.rates.CNY），并写明 JSON 产物不能直接接 formula；本机核对过这种写法能编译、能跑", "验收 S6-22 到 S6-23b；model-prompt 测试守着这一段"],
  ["需求完全看不出要什么时猜着写", "说「帮我做个好用的东西」，规则只说「含糊时按最常见的业务含义理解」，模型会随便猜一个服务写出来", "提示词没有区分「说得含糊」与「没说要什么」", "看得出要什么数据时按常见含义理解并写明假设；完全看不出时不写协议，问清楚要查哪方面的数据、怎么用", "验收 S6-31"],
  ["不兼容升级之后没有回去的路", "模型把默认月数改了（不兼容升级）并确认激活之后，「回退到上一版」不可点，悬停说明写「请到「版本」里显式激活旧版本」——但版本页签里旧版本只有「查看」，没有激活入口；接口其实支持显式激活旧版本", "一键回退只回到兼容的旧版本；页面上漏了显式激活旧版本的入口，说明文字指向了一个不存在的按钮", "版本页签里被换下来的旧版本加「激活此版本」：不兼容时弹层里要先勾选确认（与激活不兼容的新版本同一个流程）；悬停说明改成指路到这个按钮", "console-api 测试：不兼容的旧版本要确认才能激活、确认后切回、接口照常；验收 S7-06、S7-07、S7-09b、S7-09c"],
  ["重启之后下载链接失效", "停掉实例再起来，重启前导出的 CSV 按原来的链接去取，回 404「文件不存在或下载链接已失效」——文件本身还在产物目录里", "谁拿到过哪个文件、到什么时候，这份登记只在网关的进程内存里；产物库把文件落了盘，登记没跟着落", "产物库的端口多一个可选的登记保管处（links）：登记时顺手写进去，网关启动时把没过期的装回内存表再处理请求；目录产物库把它写进目录，内存产物库留在内存。没给保管处的产物库行为不变（重启后旧链接失效）", "gateway 测试：重启后链接还在、换了人与过了期照拦、保管处出错不影响启动；file-input 测试：登记落盘、过期清理；验收 S13-04"],
];

// ───────────── 这轮验收没有覆盖到的部分 ─────────────
const UNCOVERED = [
  ["内网对接的全部端口（单点登录、语义平台的术语指标表字段、指标编译器、真实的查询入口与权限、语义口径指纹）", "本机拉不到内网代码，按约定只在 dsp/src/platform/intranet/ 留了接缝；本地验证的是接缝之外的协议平台本体"],
  ["对话生成大模型步骤与脚本步骤", "协议、编译器、运行期都支持（自动化测试覆盖），对话智能体按设计不写这两类：试运行会按行调模型或要沙箱，放在对话里风险与成本都不可控"],
  ["匿名接口、按调用者的数据权限、出站凭据（密钥凭据、调用者凭据透传）、xlsx/pdf 等渲染端口", "本机演示环境没有这些端口与数据；协议层有自动化测试，没有做端到端走查"],
  ["MCP 的 SSE 通道上的服务端推送", "用官方 SDK（Streamable HTTP 客户端）走完了握手、列工具、调工具、错误返回（见补充验证）；GET 打开的 SSE 长连接只验证了能建立并返回 text/event-stream，服务端主动推送与断线重连没有端到端走"],
  ["取消进行中的对话", "页面上是断开连接触发的，自动化里没有稳定的复现办法；内核账本的取消在自动化测试里覆盖"],
  ["响应截断头 X-Dsp-Truncated 为真的场景", "演示数据的行数远小于协议里的行数上限"],
  ["真实数据源", "查询在演示数据源上真的执行（SQL 真跑），不是内网的 Hive/MySQL；方言转写由转写器的自动化测试覆盖"],
  ["脚本代码的真正执行", "本机没有脚本沙箱：脚本工具的自动化测试用的是不执行代码的假沙箱，只验证了入参、出参与错误处理；含脚本的版本在编译期被拦下，脚本代码没有在任何环境里真正运行过"],
];

// ───────────── 文档 ─────────────
const sections = new Map();
for (const row of rows) {
  if (!sections.has(row.section)) sections.set(row.section, []);
  sections.get(row.section).push(row);
}
const checks = rows.filter((row) => row.verdict !== "NOTE");
const notes = rows.filter((row) => row.verdict === "NOTE");
const count = (verdict) => checks.filter((row) => row.verdict === verdict).length;
const extraTotal = multiNode.length + (load?.checks.length ?? 0) + httpExtra.filter((row) => row.status !== "skip").length + (mcpSdk?.results.length ?? 0);
const extraPass = multiNode.filter((row) => row.ok).length + (load?.checks.filter((row) => row.ok).length ?? 0) + httpExtra.filter((row) => row.ok === true).length + (mcpSdk?.results.filter((row) => row.ok).length ?? 0);
const extraSkip = httpExtra.filter((row) => row.status === "skip").length;
const modelNotes = notes.filter((row) => /^S[67]-N/.test(row.id) && /模型回复/.test(row.name));
const modelXml = notes.filter((row) => /^S[67]-N/.test(row.id) && /协议/.test(row.name) && !/模型回复/.test(row.name));
const seconds = modelNotes.map((row) => Number((row.name.match(/（(\d+) 秒）/) ?? [])[1])).filter((n) => Number.isFinite(n));
const stamps = (list) => list.map((row) => Date.parse(row.at)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
const walkStamps = stamps(checks.filter((row) => !row.id.startsWith("S13")));
const restartStamps = stamps(checks.filter((row) => row.id.startsWith("S13")));
// 某一节的记录比排在它后面的那一节还晚：这一节是单独补跑后按编号替换进去的
const after = (section, next) => {
  const mine = stamps(checks.filter((row) => row.id.startsWith(section)));
  const theirs = stamps(checks.filter((row) => row.id.startsWith(next)));
  return mine.length > 0 && theirs.length > 0 && mine[0] > theirs.at(-1);
};
const reruns = [];
if (after("S9", "S10")) reruns.push("S9（调用监控）的第一遍里有两项是走查脚本自己在表格里选错了行与列（页面上显示的数据是对的）：改了脚本，用 `--merge` 把这一节单独补跑，结果按编号原地替换");
const rerunNote = reruns.length > 0
  ? `如实说明补跑：${reruns.map((text, index) => `${"①②③"[index]}${text}`).join("；")}。其余各节都是一口气连着跑下来的。`
  : "各节都是一口气连着跑下来的，没有补跑；这份结果出自修复了第五节所列问题之后的代码。";

const lines = [];
/** 每次调用是一段：各项各占一行，段后空一行。一张表格的所有行必须放在同一次调用里——行间有空行表格就断了。 */
const push = (...items) => { lines.push(...items, ""); };
const tableRow = (cells) => `| ${cells.join(" | ")} |`;
const verdictOf = (verdict) => (verdict === "PASS" ? "通过" : verdict === "FAIL" ? "未通过" : "出错");

push("# 协议化数据服务（协议工坊）V2.1 验收清单");
push(`> 生成于 ${new Date().toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" })}。逐项数据来自 \`dsp/verify/acceptance-results.jsonl\`，截图在 \`dsp/verify/shots/acceptance/\`；用 \`node --no-warnings verify/acceptance-report.mjs --out <路径>\` 可以重新生成。`);

push("## 一、怎么验的");
push("不是看代码或只跑单测：起了一个尽量贴近真实部署的实例，让自动化以真实用户的操作方式从头走一遍，再直连接口核对。");
push("| 项 | 做法 |", "|---|---|",
  "| 实例 | `npm run demo` 起在本机：存储接 MySQL 5.5（服务、版本、审计、调用记录、定时租约都进库），文件产物落目录，对话经 Keel 内核的命令账本，真调度器在计时，出站白名单放行本机的演示接口，调用历史 90 天 |",
  `| 智能体 | 模型版：${MODEL}（经模型网关）。对话里生成、修改、拒绝都是真调模型；每一轮的回复与写出来的协议原文都留在本清单第四节 |`,
  "| 页面操作 | 独立的无头 Edge，走 DevTools 协议发真实的鼠标按下抬起、键盘输入、方向键选下拉、选文件；不用脚本改页面状态 |",
  "| 接口直连 | Node 的 fetch 直接打网关、MCP 入口、文件接口与页面接口，核对状态码、响应头、错误体 |",
  "| 判定 | 每一项写明操作、预期、实际；页面上显示的数字都与接口算出来的对一遍；整轮下来记下页面的脚本异常、控制台报错、失败请求 |",
  `| 顺序 | 实例起在一个空的库上，S1 到 S12 连着跑完（${walkStamps.length > 0 ? `${time(walkStamps[0])} 起` : ""}），跑完记下当时的服务、定时任务、调用数与一份刚导出的文件句柄；停掉实例、用同样的参数再起一次（同一个库、同一个产物目录），再跑 S13 重启核对（${restartStamps.length > 0 ? time(restartStamps[0]) : ""}） |`,
  `| 范围 | 页面走查与接口直连 ${checks.length} 项；补充验证 ${extraTotal} 项${extraSkip ? `（另 ${extraSkip} 项跳过）` : ""}；模型对话 ${modelNotes.length} 轮（回复与协议原文 ${notes.length} 条记录）；模型评测${evalReport === undefined ? "" : ` ${evalReport.setLine.replace(/（[^）]*）/g, "").split("；")[0]}，两种写法`} |`);
push(rerunNote);

push("## 二、结论");
{
  const rows = [];
  for (const [section, list] of sections) {
    const all = list.filter((row) => row.verdict !== "NOTE");
    if (all.length === 0) continue;
    rows.push(tableRow([section, all.length, all.filter((row) => row.verdict === "PASS").length, all.filter((row) => row.verdict === "FAIL").length, all.filter((row) => row.verdict === "ERROR").length]));
  }
  if (multiNode.length > 0) rows.push(tableRow(["补充：两个节点共用一个库的定时租约", multiNode.length, multiNode.filter((row) => row.ok).length, multiNode.filter((row) => !row.ok).length, 0]));
  if (load !== undefined) rows.push(tableRow(["补充：压测（四类场景与资源检查）", load.checks.length, load.checks.filter((row) => row.ok).length, load.checks.filter((row) => !row.ok).length, 0]));
  if (httpExtra.length > 0) rows.push(tableRow(["补充：接口直连脚本", httpExtra.filter((row) => row.status !== "skip").length, httpExtra.filter((row) => row.ok === true).length, httpExtra.filter((row) => row.ok === false).length, 0]));
  if (mcpSdk !== undefined) rows.push(tableRow([`补充：MCP 官方 SDK（${mcpSdk.sdk}）`, mcpSdk.results.length, mcpSdk.results.filter((row) => row.ok).length, mcpSdk.results.filter((row) => !row.ok).length, 0]));
  rows.push(tableRow([`**合计**`, `**${checks.length + extraTotal}**`, `**${count("PASS") + extraPass}**`, `**${count("FAIL") + extraTotal - extraPass}**`, `**${count("ERROR")}**`]));
  push("| 范围 | 项数 | 通过 | 未通过 | 出错 |", "|---|---:|---:|---:|---:|", ...rows);
}

push("## 三、逐项清单", "结论一栏：通过 / 未通过 / 出错。证据一栏是截图文件名（在 `dsp/verify/shots/acceptance/` 下）；没截图的写「结果文件」，全文在 `acceptance-results.jsonl`。");
for (const [section, list] of sections) {
  const all = list.filter((row) => row.verdict !== "NOTE");
  if (all.length === 0) continue;
  push(`### ${section}`, "| 编号 | 检查点 | 操作与预期 | 实际 | 结论 | 证据 |", "|---|---|---|---|---|---|",
    ...all.map((row) => tableRow([row.id, cell(row.name, 80), cell(row.expected, 200), cell(row.actual, 360), verdictOf(row.verdict), row.shot ? `\`${row.shot}\`` : "结果文件"])));
}

if (multiNode.length > 0 || load !== undefined || httpExtra.length > 0 || mcpSdk !== undefined) {
  const rows = [];
  for (const row of multiNode) rows.push(tableRow([`两个节点共用一个库（verify/multi-node.ts，${time(row.at)}）`, cell(row.name, 120), cell(row.detail, 260), row.ok ? "通过" : "未通过"]));
  if (load !== undefined) {
    for (const [key, scene] of Object.entries(load.scenarios ?? {})) {
      if (typeof scene !== "object" || scene === null) continue;
      const label = `压测场景 ${key}（verify/load.ts，${time(load.at)}）`;
      // 四类场景各有各的数据形状：吞吐类有 requests 与 latencyMs，限流、并发启停、并发保存激活三类只有计数。结论按各自的计数判；细的断言另见下面的“压测断言”行
      if (scene.requests !== undefined) {
        const latency = scene.latencyMs ?? {};
        rows.push(tableRow([label, `${scene.requests} 次请求，并发 ${scene.concurrency ?? "—"}，qps ${scene.qps ?? "—"}`, `错误 ${scene.errors}，状态 ${JSON.stringify(scene.byStatus ?? {})}；客户端 p50 ${Math.round(latency.p50 ?? 0)} 毫秒、p99 ${Math.round(latency.p99 ?? 0)} 毫秒；命中缓存 ${scene.hits ?? 0}`, scene.errors === 0 || scene.rateLimited === true ? "通过" : "未通过"]));
      } else if (scene.allowed !== undefined) {
        rows.push(tableRow([label, `限额 ${scene.limit}：放行 ${scene.allowed} 次，限流 ${scene.limited} 次`, `其它状态 ${scene.other} 次；另一个调用者同时调用得到 ${scene.separateCallerStatus}；等够 Retry-After（${scene.retryAfterSeconds} 秒）后恢复为 ${scene.recoveredStatus}`, scene.other === 0 && scene.limited > 0 && scene.recoveredStatus === 200 ? "通过" : "未通过"]));
      } else if (scene.reads !== undefined) {
        rows.push(tableRow([label, `边调用 ${scene.reads} 次，边启停 ${scene.toggles} 次`, `调用：200 × ${scene.ok}、409 × ${scene.conflict}、其它 ${scene.other}；启停：成功 ${scene.toggleOk}、冲突 ${scene.toggleConflicts}`, scene.other === 0 && scene.toggleOk + scene.toggleConflicts === scene.toggles ? "通过" : "未通过"]));
      } else if (scene.outcomes !== undefined) {
        const known = Object.keys(scene.outcomes).every((name) => ["activate:ok", "activate:alreadyActive", "save:ok"].includes(name));
        rows.push(tableRow([label, `${scene.workers} 个工作线程 × ${scene.rounds} 轮并发保存与激活`, `结果 ${JSON.stringify(scene.outcomes)}；事后 ${scene.versions} 个版本：生效 v${scene.activeVersion}、草稿 ${scene.draft}、退役 ${scene.retired}`, known && scene.draft === 0 ? "通过" : "未通过"]));
      }
    }
    for (const row of load.checks ?? []) rows.push(tableRow(["压测断言", cell(row.name, 120), cell(row.detail, 260), row.ok ? "通过" : "未通过"]));
  }
  for (const row of httpExtra) rows.push(tableRow([`接口直连脚本（verify/http-check-extra.ts，${time(row.at)}）`, cell(row.name, 120), cell(row.detail, 260), row.status === "skip" ? "跳过" : row.ok ? "通过" : "未通过"]));
  if (mcpSdk !== undefined) for (const row of mcpSdk.results) rows.push(tableRow([`MCP 官方 SDK ${mcpSdk.sdk}（verify/mcp-sdk-check.mjs，${time(mcpSdk.at)}）`, cell(row.name, 120), cell(row.detail, 260), row.ok ? "通过" : "未通过"]));
  push("### 补充验证", "| 来源 | 检查点 | 实际 | 结论 |", "|---|---|---|---|", ...rows);
}

push("## 四、真实模型的对话记录");
if (modelNotes.length > 0) {
  const avg = seconds.length === 0 ? 0 : Math.round(seconds.reduce((a, b) => a + b, 0) / seconds.length);
  push(`${modelNotes.length} 轮对话，模型每轮用时 ${seconds.length === 0 ? "—" : `${Math.min(...seconds)} 到 ${Math.max(...seconds)} 秒，平均 ${avg} 秒`}（含编译器检查与默认入参试运行；需要按反馈修改的轮次会更长）。下面是每一轮模型的回复原文，之后是它写出来的协议原文（共 ${modelXml.length} 份）。`);
  for (const row of modelNotes) push(`**${row.id} ${row.name}**`, "", "```text", row.actual.trim(), "```");
} else push("（这一份结果里没有模型对话记录）");
if (modelXml.length > 0) {
  push("### 模型写出来的协议（原文）");
  for (const row of modelXml) push(`**${row.id} ${row.name}**`, "", "```xml", row.actual.trim(), "```");
}

push("## 五、走查中发现并已修复的问题");
push(`下面这些问题都是走查时在真实页面、真实接口、真实模型上看到的，修完都补了自动化测试，共 ${FIXED.length} 处。前 ${FIXED.length - 1} 处在走查过程中当场修复并复验；最后一处（重启后下载链接失效）是第一遍验收的重启核对里发现的，修好之后在空库上把整轮验收从头重跑，第三节与第二节就是重跑的结果。`);
push("| # | 问题 | 看到的现象 | 原因 | 修复 | 回归 |", "|---:|---|---|---|---|---|", ...FIXED.map((item, index) => tableRow([String(index + 1), ...item.map((text) => cell(text, 240))])));

push("## 六、模型评测：协议生成的质量");
push("走查看的是一条条需求在页面上的结果。评测另有一份固定的评测集，让同一个模型把每条需求各写一遍协议，两种写法（声明式 `<query>` 与手写 `<sql>`）对比，看一次写对的比例；每条都走页面同一条路：环境信息 → 模型写 → 编译器 → 默认入参试运行 → 有问题喂回去改。");
if (evalReport !== undefined && evalReport.styles.length > 0) {
  const countOf = (label) => Number((evalReport.setLine.match(new RegExp(`${label}\\s*(\\d+)`)) ?? [])[1] ?? 0);
  const doable = countOf("新建") + countOf("修改");
  push(`评测集（${evalReport.tag} 批）：${evalReport.setLine}。可做的 ${doable} 条看结果对不对，该拒绝的 ${countOf("该拒绝")} 条看是否拒绝；下表是这一批的汇总，两种写法用的是同一个模型、同一套把关。`);
  push(`| 指标 | ${evalReport.styles.join(" | ")} |`, `|---|${evalReport.styles.map(() => "---").join("|")}|`, ...evalReport.metrics.filter(([, values]) => values.length > 0).map(([metric, values]) => tableRow([metric, ...values])));
  push(`逐条结果与每份协议原文在 \`dsp/eval/out/report-${evalReport.tag}.md\`。`);
} else push(`（没有找到 ${EVAL} 批的评测报告：先跑 npm run model:eval -- --config <模型配置> --tag ${EVAL}）`);

push("## 七、没有覆盖到的部分与原因");
push("| 没有覆盖的 | 原因 |", "|---|---|", ...UNCOVERED.map(([what, why]) => tableRow([cell(what, 200), cell(why, 240)])));

push("## 八、怎么复跑");
push("```text",
  "# 1. 起实例（接库、文件目录、内核账本、90 天历史；配置路径换成自己的模型配置。库是空的，会种入演示服务）",
  "DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/db DSP_ARTIFACT_DIR=./var/artifacts DSP_DIALOGUE=kernel DSP_HISTORY_DAYS=90 \\",
  "  npm run demo -- 8788 <application-local.yml>",
  "",
  "# 2. 全流程走查（S1 到 S12 连着跑，含模型对话。结果写 verify/acceptance-results.jsonl，截图写 verify/shots/acceptance/，",
  "#    重启核对要用的状态写 verify/acceptance-state.json）",
  "npm run verify:acceptance -- --base http://127.0.0.1:8788 --log <实例的输出日志>",
  "",
  "# 3. 停掉实例，用同样的参数再起一次（同一个库、同一个产物目录），核对重启后数据还在",
  "npm run verify:acceptance -- --only S13 --merge --base http://127.0.0.1:8788 --log <实例的输出日志>",
  "",
  "# 4. 补充验证（脚本各自另起实例，接库的两项指向另一个库）",
  "DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/另一个库 npm run verify:multi-node",
  "npm run verify:load",
  "DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/另一个库 npm run verify:http-extra",
  "node --no-warnings verify/mcp-sdk-check.mjs      # 要本机装有官方 @modelcontextprotocol/sdk，路径写在脚本开头",
  "",
  "# 5. 模型评测（两种写法各跑一遍评测集）与这份清单",
  "npm run model:eval -- --config <application-local.yml> --tag <批名>",
  "npm run verify:report -- --out <验收清单.md> --model <模型名> --eval <批名>",
  "```");

writeFileSync(OUT, lines.join("\n"), "utf8");
console.log(`写好了：${OUT}（走查 ${checks.length} 项：通过 ${count("PASS")}、未通过 ${count("FAIL")}、出错 ${count("ERROR")}；补充 ${extraTotal} 项：通过 ${extraPass}）`);
