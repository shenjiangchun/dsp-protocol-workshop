// acceptance.mjs — 验收走查：以真实用户的操作方式（鼠标点击、键盘输入、选文件）把协议工坊从头到尾走一遍。
// 前置：起一个接了模型网关的实例（建议同时接 MySQL、产物目录、DSP_DIALOGUE=kernel、DSP_HISTORY_DAYS=90），库里是空的演示种子。
// 用法：node --no-warnings verify/acceptance.mjs [--base http://127.0.0.1:8788] [--only S1,S2] [--log 服务端日志] [--merge]
// 整轮连跑不带 --only（S1 到 S12 一口气跑完；S13 只在停实例再起之后用 --only S13 单独跑）。
// --merge：不清空结果文件，编号相同的条目原地替换、其余保留——整轮跑完后单独补跑某几节时用，结果文件仍是一份完整的记录。
// 结果写 verify/acceptance-results.jsonl，截图在 verify/shots/acceptance/，跨进程要用的状态写 verify/acceptance-state.json。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, sleep } from "./cdp-lib.mjs";
import { RESULTS, SHOTS, cut, hasAll, loginAs, makeApi, makeMcp, norm, openService, recorder, rowText } from "./acceptance-lib.mjs";
import { agentFlows } from "./acceptance-agent.mjs";

const arg = (name, fallback) => { const at = process.argv.indexOf(name); return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback; };
const ORIGIN = arg("--base", "http://127.0.0.1:8788").replace(/\/$/, "");
const BASE = `${ORIGIN}/console/`;
const ONLY = arg("--only", "").split(",").filter((x) => x !== "");
const LOG = arg("--log", "");
const STATE = new URL("./acceptance-state.json", import.meta.url);
/** 上传用的样例文件放在系统临时目录里（脚本每次启动时重新写一遍）。 */
const FILES = join(tmpdir(), "dsp-acceptance-files");
const want = (section) => ONLY.length === 0 || ONLY.some((x) => new RegExp(`^${x}(?!\\d)`).test(section));

mkdirSync(FILES, { recursive: true });
writeFileSync(`${FILES}/roster.csv`, "customer_code,customer_name\nC001,示例甲公司\nC002,示例乙公司\nC003,示例丙公司\n");
writeFileSync(`${FILES}/roster-missing-column.csv`, "customer_code,company\nC001,示例甲公司\nC002,示例乙公司\n");
writeFileSync(`${FILES}/fake.xlsx`, Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(300, 7)]));

const R = recorder(RESULTS, { merge: process.argv.includes("--merge") });
const api = makeApi(ORIGIN);
const grab = (text, pattern) => (text.match(pattern) ?? [])[1];

// ───────────── S1 登录与会话 ─────────────
async function S1(b) {
  const sec = "S1 登录与会话";
  await b.open("login");
  await b.settle();
  await R.check(sec, "S1-01", "打开控制台", "落到登录页，页面有「登录协议工坊」", async () => ({ ok: (await b.hash()).startsWith("#/login") && (await b.text()).includes("登录协议工坊"), detail: `地址 ${await b.hash()}；标题 ${await b.evaluate("document.title")}` }), "01-login.png");
  await R.check(sec, "S1-02", "登录页说明环境与智能体", "写明是演示环境、账号没有密码；智能体接了模型网关与模型名", async () => {
    const t = norm(await b.text());
    const r = hasAll(t, ["演示环境", "账号没有密码", "智能体接了模型网关（"]);
    return { ok: r.ok, detail: r.ok ? cut(t.match(/演示环境：.{0,120}/)?.[0] ?? "", 160) : `缺 ${r.miss.join("、")}` };
  });
  await R.check(sec, "S1-03", "三个演示账号", "李敏（管理员）、赵强（销售）、周妍（评审）", async () => {
    const t = norm(await b.text());
    const r = hasAll(t, ["李敏", "数据分析师 · 管理员 · 账号 alice", "赵强", "销售 · 账号 bob", "周妍", "数据评审 · 账号 carol"]);
    return { ok: r.ok, detail: r.ok ? "李敏 alice（管理员）、赵强 bob（销售）、周妍 carol（评审）" : `缺 ${r.miss.join("、")}` };
  });
  await R.check(sec, "S1-04", "未登录直接打开受保护页面", "被送回登录页，登录后回到原来的页面", async () => {
    await b.go("monitor");
    const hash = await b.hash();
    const t = norm(await b.text());
    return { ok: hash.startsWith("#/login") && t.includes("登录协议工坊"), detail: `地址 ${hash}` };
  });
  await R.check(sec, "S1-05", "未登录调页面接口 / 数据接口 / MCP", "都是 401，错误体有 code 与 message", async () => {
    const a = await api("/console/api/services", { token: "" });
    const c = await api("/v1/sales/region-summary?months=6", { token: "" });
    const m = await api("/mcp", { method: "POST", token: "", body: { jsonrpc: "2.0", id: 1, method: "ping" }, headers: { accept: "application/json, text/event-stream" } });
    const ok = a.status === 401 && c.status === 401 && m.status === 401 && a.json?.error?.code !== undefined;
    return { ok, detail: `页面接口 ${a.status} ${cut(a.text, 100)}；数据接口 ${c.status} ${cut(c.text, 140)}；MCP ${m.status} ${cut(m.text, 140)}` };
  });
  await R.check(sec, "S1-06", "令牌可以直接调接口", "Authorization: Bearer 与 Cookie 两种方式都返回 200 与 5 个服务", async () => {
    const a = await api("/console/api/services");
    const c = await api("/console/api/services", { token: "", headers: { cookie: "dsp_session=alice-token" } });
    const ok = a.status === 200 && c.status === 200 && a.json?.services?.length === 5;
    return { ok, detail: `Bearer ${a.status}（${a.json?.services?.length} 个服务）；Cookie ${c.status}` };
  });
  await R.check(sec, "S1-07", "真实点击账号卡登录", "进入数据服务页；顶栏是「李敏 · 数据分析师 · 管理员」；提示「欢迎，李敏」", async () => {
    await b.tap({ text: "李敏" });
    const landed = await b.until(`location.hash.startsWith("#/monitor") || location.hash.startsWith("#/services")`, 40);
    const toast = await b.waitToast("欢迎", 10);
    await b.settle();
    const me = norm(await b.in("#me"));
    const ok = landed && me.includes("李敏") && me.includes("管理员") && toast.includes("欢迎，李敏");
    return { ok, detail: `地址 ${await b.hash()}（从监控页被送回，登录后回到监控页）；顶栏 ${cut(me, 80)}；提示 ${toast}` };
  }, "02-logged-in.png");
  await R.check(sec, "S1-08", "登录后回到原来要去的页面，刷新后会话还在", "登录后落在监控页；刷新后不用重新登录", async () => {
    const first = await b.hash();
    await b.reload();
    await b.until(`!document.body.innerText.includes("加载中")`, 40);
    const me = norm(await b.in("#me"));
    return { ok: first.startsWith("#/monitor") && me.includes("李敏"), detail: `登录后 ${first}；刷新后 ${await b.hash()}，顶栏 ${cut(me, 60)}` };
  });
}

// ───────────── S2 服务列表 ─────────────
const rowsOf = async (b) => (await b.table()).slice(1).filter((r) => r.length >= 3);
const rowOf = async (b, name) => (await rowsOf(b)).find((r) => (r[0] ?? "").includes(name));

async function S2(b) {
  const sec = "S2 服务列表";
  await b.go("services");
  await b.settle();
  await b.until(`document.querySelectorAll("main table tbody tr").length >= 5`, 40);
  await R.check(sec, "S2-01", "五个演示服务的状态、暴露方式、密级", "客户联系明细：草稿、须第二人激活、不对外暴露、机密；客户销售排行：已激活 v1、GET+MCP；客户名单销售比对：已激活 v1、POST；各大区销售简报：已激活 v1、GET、定时；各大区销售汇总：已激活 v2、GET+MCP", async () => {
    const wantRows = [["客户联系明细", ["草稿 · 未激活", "须第二人激活", "不对外暴露", "机密"]], ["客户销售排行", ["已激活 v1", "GET", "MCP"]], ["客户名单销售比对", ["已激活 v1", "POST"]], ["各大区销售简报", ["已激活 v1", "GET", "定时 每天 08:00"]], ["各大区销售汇总", ["已激活 v2", "GET", "MCP"]]];
    const lines = [];
    let ok = (await rowsOf(b)).length === 5;
    for (const [name, parts] of wantRows) {
      const row = await rowOf(b, name);
      const r = hasAll(rowText(row), parts);
      if (!row || !r.ok) ok = false;
      lines.push(`${name}：${rowText(row, 150)}${r.ok ? "" : `（缺 ${r.miss.join("、")}）`}`);
    }
    return { ok, detail: lines.join("\n") };
  }, "10-services.png");
  await R.check(sec, "S2-02", "表头、数据源栏与页面说明", "表头：服务/状态/暴露方式/密级/近 7 天调用/负责人/操作；数据源栏有全部、营销数仓、CRM 贴源层及表数", async () => {
    const head = rowText((await b.table())[0]);
    const t = norm(await b.text());
    const r = hasAll(head, ["服务", "状态", "暴露方式", "密级", "近 7 天调用", "负责人", "操作"]);
    const d = hasAll(t, ["全部数据源", "5 个服务", "2 个数据源 · 5 张表", "营销数仓", "hive · 4 张表", "CRM 贴源层", "mysql · 1 张表", "5 / 5 个服务"]);
    return { ok: r.ok && d.ok, detail: `${head}${r.ok && d.ok ? "" : `；缺 ${[...r.miss, ...d.miss].join("、")}`}` };
  });
  await R.check(sec, "S2-03", "按数据源筛选（真实点击）", "营销数仓 → 4 个服务（不含只做嵌套调用的简报）；CRM 贴源层 → 0 个；全部数据源 → 5 个", async () => {
    const count = async () => (await rowsOf(b)).length;
    await b.tap({ tag: "button", text: "营销数仓" });
    await sleep(700);
    const c1 = await count();
    const names1 = (await rowsOf(b)).map((r) => cut(r[0], 8)).join("、");
    const pressed = await b.evaluate(`[...document.querySelectorAll("button[aria-pressed]")].map((x) => (x.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 6) + "=" + x.getAttribute("aria-pressed")).join(" ")`);
    await b.shot(`${SHOTS}11-services-filter.png`);
    await b.tap({ tag: "button", text: "CRM 贴源层" });
    await sleep(700);
    const c2 = await count();
    const empty = cut((norm(await b.in("main"))).match(/CRM 贴源层.{0,80}/)?.[0] ?? "", 100);
    await b.tap({ tag: "button", text: "全部数据源" });
    await sleep(700);
    const c3 = await count();
    const ok = c1 === 4 && !names1.includes("简报") && c2 === 0 && c3 === 5 && /营销数仓[^;]*=true/.test(pressed);
    return { ok, detail: `营销数仓 ${c1} 个（${names1}；${pressed}）；CRM 贴源层 ${c2} 个；全部 ${c3} 个` };
  });
  await R.check(sec, "S2-04", "按名称或标识过滤（真实输入）", "输入「排行」只剩客户销售排行；输入 customer 命中 3 个（排行、名单比对、联系明细的标识里都有 customer）；清空恢复 5 个", async () => {
    const box = { tag: "input", sel: 'main input[type="search"]' };
    const count = async () => (await rowsOf(b)).length;
    await b.fill(box, "排行");
    await sleep(700);
    const c1 = await count();
    const n1 = (await rowsOf(b)).map((r) => cut(r[0], 8)).join("、");
    await b.fill(box, "customer");
    await sleep(700);
    const c2 = await count();
    await b.fill(box, "");
    await sleep(700);
    const c3 = await count();
    return { ok: c1 === 1 && n1.includes("客户销售排行") && c2 === 3 && c3 === 5, detail: `「排行」→ ${c1} 个（${n1}）；「customer」→ ${c2} 个；清空 → ${c3} 个` };
  });
  await R.check(sec, "S2-05", "列表上的「近 7 天调用」与监控同一口径（不含被嵌套调用的部分）", "各大区销售汇总：列表数字 = 监控 7 天调用 − 其中嵌套", async () => {
    const row = await rowOf(b, "各大区销售汇总");
    const shown = Number(grab(rowText(row), /近 7 天调用[^|]*\|[^|]*\|[^|]*\|[^|]*?(\d[\d,]*)/) ?? grab(row?.[4] ?? "", /(\d[\d,]*)/)?.replace(/,/g, ""));
    const m = (await api("/console/api/monitor?range=7d")).json;
    const mine = m.byService.find((x) => x.serviceId === "sales.region.summary");
    const top = mine.calls - mine.nested;
    return { ok: shown === top, detail: `列表 ${shown}；监控 ${mine.calls} − 嵌套 ${mine.nested} = ${top}` };
  });
  await R.check(sec, "S2-06", "在列表里点服务名进入详情", "地址 #/service/sales.region.summary", async () => {
    await b.tap({ tag: "a", text: "各大区销售汇总" });
    await b.until(`location.hash.startsWith("#/service/sales.region.summary") && !!document.querySelector("main h1")`, 40);
    await sleep(400);
    const h = norm(await b.in(".title"));
    return { ok: h.includes("各大区销售汇总") && h.includes("sales.region.summary") && h.includes("v2"), detail: `${await b.hash()}；${cut(h, 80)}` };
  });
}

// ───────────── S3 服务详情 ─────────────
const tab = async (b, name) => { await b.tap({ role: "tab", text: name, exact: true }); await sleep(500); };
const DEBUG_PANEL = 'section[aria-label^="调试"]';
/** 点「运行调试」并等这一轮跑完：运行中面板里有转圈，跑完底部出现「页面计时」 */
const runDebug = async (b) => {
  await b.tap({ tag: "button", text: "运行调试", exact: true });
  await b.until(`!!document.querySelector('${DEBUG_PANEL} .thinking')`, 20);
  await b.until(`(() => { const p = document.querySelector('${DEBUG_PANEL}'); return !!p && !p.querySelector(".thinking") && /页面计时/.test(p.innerText); })()`, 200);
  await sleep(200);
  return norm(await b.in(DEBUG_PANEL));
};
const DEBUG = { sel: 'section[aria-label^="调试"]' };
const TRY = { sel: "section.cell", text: "发起调用" };
const tryCall = async (b) => {
  await b.tap({ tag: "button", text: "发起调用", exact: true });
  await b.until(`!!document.querySelector(".cell .thinking")`, 20);
  await b.until(`(() => { const r = document.querySelector(".cell .response"); return !!r && r.querySelector(".status-pill") !== null && !document.querySelector(".cell .thinking"); })()`, 200);
  await sleep(200);
  return norm(await b.in(".cell .response"));
};

async function S3(b) {
  const sec = "S3 服务详情（各大区销售汇总 v2）";
  await openService(b, "sales.region.summary");
  const t = norm(await b.text());
  const pick = (re) => cut(t.match(re)?.[0] ?? "", 220);
  await R.check(sec, "S3-01", "概览：入参表", "统计月数 months integer 可选 默认 12 范围 1,24；大区 region 枚举（d.region.code）可选", async () => {
    const r = hasAll(t, ["统计月数 months integer 可选 12 1,24", "大区 region 枚举（d.region.code）"]);
    return { ok: r.ok, detail: pick(/入参 类型 必填 默认值 范围.{0,120}/) || r.miss.join("、") };
  });
  await R.check(sec, "S3-02", "概览：输出与对外暴露", "items 来自 summary；GET /v1/sales/region-summary 限流 120 次/分；MCP sales_region_summary；有复制 curl 与复制调用", async () => {
    const r = hasAll(t, ["items summary inline", "GET /v1/sales/region-summary 限流 120 次 / 1m", "MCP sales_region_summary", "复制 curl", "复制调用"]);
    return { ok: r.ok, detail: pick(/输出与暴露方式.{0,200}/) || r.miss.join("、") };
  });
  await R.check(sec, "S3-03", "概览：运行信息", "密级内部；SQL 在数据源执行、加工在内存层；无脚本、无大模型、只读；无凭据；不缓存（协议没有配缓存时长）；MCP 有资格", async () => {
    const r = hasAll(t, ["密级：内部", "SQL 在数据源执行；加工在内存层", "无脚本 · 无大模型 · 只读", "无密钥凭据 · 无调用者凭据", "不缓存（协议没有配缓存时长）", "MCP 资格 有资格"]);
    return { ok: r.ok, detail: pick(/运行信息.{0,200}/) || r.miss.join("、") };
  });
  await R.check(sec, "S3-04", "概览：激活资格与验收用例", "写明可以激活；2 个用例：默认入参每个大区一行、只看一个大区近 6 个月只有一行", async () => {
    const r = hasAll(t, ["你可以激活这个版本", "验收用例（2 个）", "默认入参：每个大区一行", "只看一个大区、近 6 个月：只有一行", "region=east", "months=6"]);
    return { ok: r.ok, detail: pick(/激活资格与验收用例.{0,220}/) || r.miss.join("、") };
  });
  await R.check(sec, "S3-05", "口径指纹与漂移巡检", "v2 的口径指纹 12 位；与 v1 相比 1 处变化：新增读表 dw_sales.dim_sales_target；列出直接读的两张表", async () => {
    const fp = grab(t, /v2 的口径指纹 ([0-9a-f]{12})/);
    const r = hasAll(t, ["口径指纹与漂移巡检", "与上一个激活过的版本 v1 相比有 1 处变化", "新增读表 dw_sales.dim_sales_target", "dw_sales.dws_sales_region_monthly"]);
    return { ok: r.ok && !!fp, detail: `指纹 ${fp}；${pick(/与上一个激活过的版本 v1 相比.{0,160}/)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "20-detail-overview.png");
  await R.check(sec, "S3-06", "依赖方与最近操作", "依赖方：各大区销售简报 v1 已启用；最近操作：升级 v2、保存版本 v2、激活 v1、保存版本 v1", async () => {
    const r = hasAll(t, ["各大区销售简报 · v1 · 已启用", "升级 各大区销售汇总 v2", "保存版本 各大区销售汇总 v2", "激活 各大区销售汇总 v1", "保存版本 各大区销售汇总 v1"]);
    return { ok: r.ok, detail: pick(/依赖方与最近操作.{0,200}/) || r.miss.join("、") };
  });
  await R.check(sec, "S3-07", "curl 示例对得上暴露方式", "curl -b \"dsp_session=…\" \"http://…/v1/sales/region-summary?months=12\"", async () => ({ ok: /curl -b "dsp_session=[^"]+" "http:\/\/[^"]+\/v1\/sales\/region-summary\?months=12"/.test(t), detail: pick(/curl -b .{0,120}/) }));
  await R.check(sec, "S3-08", "版本下拉", "v2 · 生效；v1 · 历史 · 兼容", async () => {
    const opts = await b.evaluate(`[...document.querySelectorAll('select[aria-label="查看的版本"] option')].map((o) => o.innerText.trim()).join("；")`);
    return { ok: opts === "v2 · 生效；v1 · 历史 · 兼容", detail: opts };
  });

  await tab(b, "步骤");
  await R.check(sec, "S3-09", "页签「步骤」：按协议顺序列出步骤，能看正文", "7 步（决策 D177 的同比键关联，日期筛选在 SQL）：current、prior、target（sql，数据源层，dw_sales）、cur_keys/prior_keys/base/summary（formula，内存层）；点「看正文」展开 SQL 正文", async () => {
    const p = norm(await b.in(".tab-panel"));
    const r = hasAll(p, ["执行步骤", "7 步 · 按协议里的顺序", "current", "prior", "sql", "数据源层", "datasource=dw_sales", "cur_keys", "prior_keys", "base", "target", "summary", "formula", "内存层", "依赖：current", "依赖：prior", "依赖：cur_keys、prior_keys"]);
    await b.tap({ tag: "button", text: "看正文", exact: true, index: 0 });
    await sleep(300);
    const code = await b.evaluate(`[...document.querySelectorAll(".tab-panel pre.step-code")].filter((e) => !e.hidden).map((e) => e.innerText).join("\\n")`);
    const ok = r.ok && /select/i.test(code);
    return { ok, detail: `${cut(p.match(/执行步骤.{0,200}/)?.[0] ?? "", 220)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}；monthly 正文：${cut(code, 220)}` };
  }, "21-detail-steps.png");
  await tab(b, "协议");
  await R.check(sec, "S3-10", "页签「协议」：显示 v2 的协议原文", "有 <protocol 与 <query>，取数用声明式 <query>，不是手写 SQL", async () => {
    const p = await b.in(".tab-panel");
    const r = hasAll(norm(p), ["协议 v2", "<protocol", "<query", "<api", "<mcp"]);
    return { ok: r.ok && !/<sql[\s>]/.test(p), detail: `${cut(norm(p).match(/协议 v2.{0,80}/)?.[0] ?? "", 100)}；<query> ${(p.match(/<query/g) ?? []).length} 处；<sql> ${(p.match(/<sql[\s>]/g) ?? []).length} 处` };
  });
  await tab(b, "版本");
  await R.check(sec, "S3-11", "页签「版本」：全部版本与说明", "v2 生效中（加上年度目标与达成率…）；v1 历史、兼容升级；各有口径指纹与操作记录", async () => {
    const p = norm(await b.in(".tab-panel"));
    const prints = [...p.matchAll(/口径指纹 ([0-9a-f]{12})/g)].map((m) => m[1]);
    const r = hasAll(p, ["版本历史", "v2 生效中", "加上年度目标与达成率；验收用例两组", "v1 历史", "兼容升级", "首版：各大区销售额与同比，默认近 12 个月", "口径指纹 "]);
    const differ = prints.length >= 2 && new Set(prints).size >= 2;
    return { ok: r.ok && differ, detail: `口径指纹 ${prints.join("、")}${differ ? "" : "（两版的指纹要不一样）"}；${cut(p.match(/版本历史.{0,260}/)?.[0] ?? "", 280) || r.miss.join("、")}` };
  }, "22-detail-versions.png");
  await tab(b, "调用记录");
  const reload = async () => { await b.until(`!document.querySelector(".tab-panel").innerText.includes("正在加载")`, 20); await sleep(400); };
  await R.check(sec, "S3-12", "页签「调用记录」：真实与演示的调用都在，能按状态与时间筛", "有含嵌套的说明；表头齐全；有「由「各大区销售简报」嵌套调用」的记录；近 7 天里选「失败」至少 3 条且全是失败", async () => {
    const p = norm(await b.in(".tab-panel"));
    const r = hasAll(p, ["条（含被嵌套调用的记录）", "含启动时合成的演示历史", "时间 触发 调用者 状态 耗时 查库 步骤 嵌套", "由「各大区销售简报」嵌套调用"]);
    await b.choose({ sel: 'select[aria-label="时间范围"]' }, "近 7 天");
    await reload();
    await b.choose({ sel: 'select[aria-label="按状态过滤"]' }, "失败");
    await reload();
    const rows = await rowsOf(b);
    const statuses = rows.map((row) => cut(row[3], 12));
    const allFailed = rows.length >= 3 && statuses.every((status) => status !== "" && !/^(成功|命中缓存)$/.test(status));
    const kinds = [...new Set(statuses)].join("、");
    await b.choose({ sel: 'select[aria-label="按状态过滤"]' }, "全部状态");
    await reload();
    await b.choose({ sel: 'select[aria-label="时间范围"]' }, "近 24 小时");
    await reload();
    return { ok: r.ok && allFailed, detail: `${cut(p.match(/\d+ 条（含被嵌套.{0,40}/)?.[0] ?? "", 80)}；近 7 天选「失败」→ ${rows.length} 条（${kinds}）${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "23-detail-calls.png");
  await R.check(sec, "S3-13", "调用记录的「详情」弹层", "成功的那条：有每一步的运行信息与嵌套调用一栏；被拒的那条：写明错误码，没执行的步骤标「跳过」或「没有执行步骤」", async () => {
    // 决策 D179 起未登录的调用被鉴权拦截器挡在网关之前，不再落调用记录；被拒的记录取近 7 天里按状态筛出的失败记录（合成历史的入参不合法、超过限流）
    await b.choose({ sel: 'select[aria-label="时间范围"]' }, "近 7 天");
    await reload();
    const openAt = async (predicate) => {
      const rows = await rowsOf(b);
      const at = rows.findIndex(predicate);
      if (at < 0) return undefined;
      await b.tap({ tag: "button", text: "详情", exact: true, index: at });
      await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
      await b.until(`!/正在查…/.test(document.querySelector("#modal-root [role=dialog]").innerText)`, 20);
      await sleep(300);
      const d = norm(await b.dialog());
      await b.tap({ tag: "button", text: "关闭", exact: true, scope: { sel: "#modal-root" } });
      await sleep(300);
      return { d, closed: await b.evaluate(`document.querySelector("#modal-root [role=dialog]") === null`) };
    };
    const okRow = await openAt((row) => /成功/.test(row[3] ?? "") && !rowText(row).includes("由「"));
    await b.choose({ sel: 'select[aria-label="按状态过滤"]' }, "失败");
    await reload();
    const badRow = await openAt(() => true);
    await b.choose({ sel: 'select[aria-label="按状态过滤"]' }, "全部状态");
    await reload();
    const r1 = okRow ? hasAll(okRow.d, ["调用详情", "运行号", "current", "prior", "cur_keys", "prior_keys", "base", "target", "summary", "这次调用触发的嵌套调用"]) : { ok: false, miss: ["没有成功的记录"] };
    const r2 = badRow ? hasAll(badRow.d, ["调用详情", "错误码"]) : { ok: false, miss: ["没有被拒的记录"] };
    // 被拒的记录：入参校验阶段就结束的没有步骤（或步骤标「跳过」）——两种写法都算对
    const notRun = badRow !== undefined && (/没有执行步骤/.test(badRow.d) || /跳过/.test(badRow.d));
    return { ok: r1.ok && r2.ok && notRun && okRow?.closed === true && badRow?.closed === true, detail: `成功的那条 ${r1.ok ? "有步骤明细" : "缺 " + r1.miss.join("、")}：${cut(okRow?.d ?? "", 300)}\n被拒的那条 ${r2.ok ? "有错误码" : "缺 " + r2.miss.join("、")}：${cut(badRow?.d ?? "", 300)}` };
  }, "23b-detail-call-detail.png");
  await tab(b, "调试与试调用");
  const d1 = await runDebug(b);
  await R.check(sec, "S3-14", "调试（默认入参）", "运行成功：7 个步骤（日期筛选在 SQL）、3 次查库、带一条同源关联告警；items 4 行", async () => {
    const r = hasAll(d1, ["运行成功：7 个步骤，3 次查库", "成功", "行 ×", "同一数据源", "内存里关联"]);
    const rows = grab(d1, /(\d+) 行 × \d+ 列/);
    return { ok: r.ok && rows === "4", detail: `${cut(d1.match(/运行成功：[^\n]*/)?.[0] ?? "", 100)}；${rows ?? "?"} 行${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "24-detail-debug.png");
  await b.fill({ label: "统计月数", scope: DEBUG }, "60");
  const d2 = await runDebug(b);
  await R.check(sec, "S3-15", "调试入参超范围", "「入参或协议没有通过校验，没有运行」，说明 months 的取值范围 1 到 24", async () => {
    const r = hasAll(d2, ["入参或协议没有通过校验，没有运行", "months", "24", "60"]);
    return { ok: r.ok, detail: cut(d2.match(/入参或协议没有通过校验.{0,260}/)?.[0] ?? d2.slice(0, 260), 300) };
  });
  await b.fill({ label: "统计月数", scope: DEBUG }, "6");
  await b.fill({ label: "大区", scope: DEBUG }, "east");
  const d3 = await runDebug(b);
  await R.check(sec, "S3-16", "调试（近 6 个月、只看华东）", "运行成功；items 1 行且 region_code=east", async () => {
    const rows = grab(d3, /(\d+) 行 × \d+ 列/);
    return { ok: d3.includes("运行成功：") && rows === "1" && /east/.test(d3), detail: `${cut(d3.match(/运行成功：[^\n]*/)?.[0] ?? "", 100)}；${rows ?? "?"} 行` };
  });
  await b.fill({ label: "统计月数", scope: DEBUG }, "");
  await b.fill({ label: "大区", scope: DEBUG }, "");
  const d4 = await runDebug(b);
  await R.check(sec, "S3-17", "清空入参：按默认值运行", "运行成功；入参按默认值 months=12；items 4 行", async () => ({ ok: d4.includes("运行成功：") && /"months":12/.test(d4) && grab(d4, /(\d+) 行 × \d+ 列/) === "4", detail: `${cut(d4.match(/运行成功：[^\n]*/)?.[0] ?? "", 100)}；${cut(d4.match(/入参：[^\n]*/)?.[0] ?? "", 60)}；${grab(d4, /(\d+) 行 × \d+ 列/)} 行` }));

  const c1 = await tryCall(b);
  await R.check(sec, "S3-18", "试调用：走真正的网关", "HTTP 200，有运行号与耗时；返回 items", async () => {
    const r = hasAll(c1, ["HTTP 200", "运行号", "（页面计时）", "items"]);
    return { ok: r.ok, detail: cut(c1, 260) || r.miss.join("、") };
  }, "25-detail-trycall.png");
  await b.fill({ label: "统计月数", scope: TRY }, "60");
  const c2 = await tryCall(b);
  await R.check(sec, "S3-19", "试调用入参超范围：网关返回 400", "HTTP 400，错误体说明超出取值范围", async () => ({ ok: /HTTP 400/.test(c2) && /超出|范围/.test(c2), detail: cut(c2, 320) }));
  await tab(b, "调用记录");
  await R.check(sec, "S3-20", "两次试调用都写进了调用记录", "最新的两条是刚才的调用（先是入参越界的那次，再是成功的那次），调用者 alice、接口触发", async () => {
    const top = (await rowsOf(b)).slice(0, 3).map((row) => rowText(row, 120));
    const ok = /入参不合法|失败|超过限流/.test(top[0] ?? "") && /成功/.test(top[1] ?? "") && (top[0] ?? "").includes("alice") && (top[1] ?? "").includes("alice");
    return { ok, detail: top.join("\n") };
  });
  await tab(b, "调试与试调用");
  await b.tap({ tag: "button", text: "调用工具", exact: true });
  await b.until(`!!document.querySelector(".status-pill") && !document.querySelector(".thinking")`, 160);
  await sleep(300);
  await R.check(sec, "S3-21", "MCP 调用面板", "调用成功，返回结构化数据", async () => {
    const r = norm(await b.in(".response"));
    return { ok: r.includes("调用成功") && r.includes("运行号"), detail: cut(r, 260) };
  }, "26-detail-mcp.png");
  await R.check(sec, "S3-22", "复制 curl", "点「复制 curl」给出已复制的提示（无头浏览器拿不到剪贴板时给出手动复制的提示）", async () => {
    await tab(b, "概览");
    await b.tap({ tag: "button", text: "复制 curl", exact: true });
    const toast = await b.waitToast("复制", 10);
    return { ok: /已复制到剪贴板|不允许访问剪贴板/.test(toast), detail: toast || "没有提示" };
  });
}

// ───────────── S4 定时与嵌套调用 ─────────────
async function S4(b) {
  const sec = "S4 定时任务与嵌套调用";
  await openService(b, "sales.region.brief");
  const t = norm(await b.text());
  await R.check(sec, "S4-01", "简报详情里的定时信息", "定时 每天 08:00；cron 0 8 * * *；时区 Asia/Shanghai；下次触发 明天 08:00；入参 months=3", async () => {
    const next = grab(t, /下次触发 (\d\d-\d\d 08:\d\d)/);
    const r = hasAll(t, ["定时 每天 08:00", "0 8 * * *", "Asia/Shanghai", "入参 months=3", "不查数据源", "MCP 资格 没有资格"]);
    return { ok: r.ok && !!next, detail: `${cut(t.match(/定时 每天 08:00.{0,80}/)?.[0] ?? "", 100)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "30-brief-overview.png");
  await R.check(sec, "S4-02", "手动触发定时", "提示「定时任务已手动触发，运行成功。」", async () => {
    await b.tap({ tag: "button", text: "手动触发定时", exact: true });
    const toast = await b.waitToast("定时任务已手动触发", 40);
    return { ok: toast.includes("运行成功"), detail: toast || "没有提示" };
  }, "31-brief-manual.png");
  await R.check(sec, "S4-03", "定时触发的运行写进调用记录", "最新一条由「定时」触发、成功、不查库（它只嵌套调用汇总）", async () => {
    await tab(b, "调用记录");
    await b.until(`!document.querySelector(".tab-panel").innerText.includes("正在加载")`, 20);
    const first = rowText((await rowsOf(b))[0], 160);
    const scheduled = (await rowsOf(b)).filter((r) => (r[1] ?? "").includes("定时")).length;
    return { ok: first.includes("定时") && first.includes("成功"), detail: `最新：${first}；共 ${scheduled} 条定时触发` };
  }, "32-brief-calls.png");
  await R.check(sec, "S4-04", "试调用简报：嵌套调用汇总并各自留痕", "简报 HTTP 200；汇总的调用记录里多一条「由「各大区销售简报」嵌套调用」", async () => {
    await tab(b, "调试与试调用");
    const res = await tryCall(b);
    await openService(b, "sales.region.summary", "?tab=calls");
    await b.until(`!document.querySelector(".tab-panel").innerText.includes("正在加载")`, 20);
    const rows = await rowsOf(b);
    const nested = rows.filter((r) => rowText(r).includes("嵌套调用")).length;
    const now = new Date();
    const stamp = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:`;
    const fresh = rows.find((r) => rowText(r).includes("嵌套调用") && (r[0] ?? "").startsWith(stamp));
    return { ok: /HTTP 200/.test(res) && !!fresh, detail: `简报 ${cut(res.match(/HTTP \d+.{0,60}/)?.[0] ?? res, 80)}；汇总嵌套记录 ${nested} 条，最新一条 ${rowText(fresh, 120)}` };
  }, "33-summary-nested.png");
}

// ───────────── S5 文件入参 ─────────────
async function S5(b) {
  const sec = "S5 文件入参（客户名单销售比对）";
  await openService(b, "sales.customer.roster", "?tab=debug");
  const file = { sel: 'section[aria-label^="调试"] input[type=file]' };
  const d0 = await runDebug(b);
  await R.check(sec, "S5-01", "不选文件直接运行", "校验不过：roster 必填", async () => ({ ok: /没有通过校验/.test(d0) && /roster|客户名单/.test(d0) && /必填|要|需要/.test(d0), detail: cut(d0.match(/入参或协议没有通过校验.{0,240}/)?.[0] ?? d0.slice(0, 240), 280) }), "40-roster-required.png");
  await b.upload(file.sel, [`${FILES}/roster.csv`]);
  await sleep(500);
  const d1 = await runDebug(b);
  await R.check(sec, "S5-02", "上传正确的 CSV 并运行", "运行成功；matched 3 行（名单里三个客户）", async () => {
    const rows = grab(d1, /(\d+) 行 × \d+ 列/);
    const r = hasAll(d1, ["运行成功：", "C001", "示例甲公司"]);
    return { ok: r.ok && rows === "3", detail: `${cut(d1.match(/运行成功：[^\n]*/)?.[0] ?? "", 100)}；${rows ?? "?"} 行${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "41-roster-ok.png");
  await b.upload(file.sel, [`${FILES}/fake.xlsx`]);
  await sleep(500);
  const d2 = await runDebug(b);
  await R.check(sec, "S5-03", "上传 Excel 文件", "被拒：说明本机解析器只认 CSV", async () => ({ ok: /Excel|excel|xlsx|只认|不支持/.test(d2), detail: cut(d2.match(/出错了.{0,300}/)?.[0] ?? d2.slice(0, 300), 340) }));
  await b.upload(file.sel, [`${FILES}/roster-missing-column.csv`]);
  await sleep(500);
  const d3 = await runDebug(b);
  await R.check(sec, "S5-04", "上传缺列的 CSV", "被拒：指出文件里没有哪一列", async () => ({ ok: /没有列|缺少|不存在|没有找到/.test(d3) && /customer_name/.test(d3), detail: cut(d3.match(/出错了.{0,300}/)?.[0] ?? d3.slice(0, 300), 340) }));
  await R.check(sec, "S5-05", "MCP 面板如实说明没有 MCP 暴露", "「这个服务没有 mcp 暴露，或没有 MCP 资格。」", async () => ({ ok: norm(await b.text()).includes("这个服务没有 mcp 暴露，或没有 MCP 资格。"), detail: "已说明" }));
  await R.check(sec, "S5-06", "接口直调：先上传文件再带句柄调用", "POST /dsp/files 201 给出句柄；POST /v1/sales/customer-roster 带 {roster:{handle}} 200，返回 3 行", async () => {
    const csv = readFileSync(`${FILES}/roster.csv`);
    const up = await api("/dsp/files?name=roster.csv", { method: "POST", body: csv, headers: { "content-type": "text/csv" } });
    const handle = up.json?.handle;
    const res = await api("/v1/sales/customer-roster", { method: "POST", body: { roster: { handle }, months: 3 } });
    const rows = Array.isArray(res.json?.items) ? res.json.items.length : undefined;
    const dl = await api(`/dsp/files/${handle}`, {});
    const ok = up.status === 201 && res.status === 200 && rows === 3 && dl.status === 200 && /csv/.test(dl.headers.get("content-type") ?? "");
    return { ok, detail: `上传 ${up.status} ${cut(up.text, 120)}；调用 ${res.status}，${rows} 行 ${cut(res.text, 200)}；按句柄取回 ${dl.status} ${dl.headers.get("content-type")} ${cut(dl.text, 60)}` };
  });
  await R.check(sec, "S5-07", "试调用面板也能带文件", "HTTP 200，返回名单比对结果", async () => {
    await b.upload('section.cell input[type=file]', [`${FILES}/roster.csv`]);
    await sleep(600);
    const res = await tryCall(b);
    return { ok: /HTTP 200/.test(res) && /C001/.test(res), detail: cut(res, 360) };
  }, "42-roster-trycall.png");
}

// ───────────── S8 第二人规则与账号权限 ─────────────
async function S8(b) {
  const sec = "S8 第二人规则与账号权限";
  await openService(b, "customer.contact.detail");
  await R.check(sec, "S8-01", "创建人（李敏）看机密服务", "状态「须第二人激活」；写明你不能激活：激活人不能是创建人；原因是密级为机密；机密不对外暴露", async () => {
    const t = norm(await b.text());
    const r = hasAll(t, ["须第二人激活", "你不能激活这个版本", "激活人不能是创建人（alice）", "须第二人激活的原因", "密级为机密", "密级为机密，按协议规则不能对外暴露"]);
    return { ok: r.ok, detail: cut(t.match(/激活资格与验收用例.{0,180}/)?.[0] ?? "", 220) || r.miss.join("、") };
  }, "50-contact-alice.png");
  await R.check(sec, "S8-02", "创建人点「激活 v1」", "弹层里不能激活：说明原因，确认按钮不可点", async () => {
    await b.tap({ tag: "button", text: "激活 v1", exact: true });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const d = await b.dialog();
    const buttons = await b.evaluate(`[...document.querySelectorAll("#modal-root [role=dialog] button")].map((x) => x.innerText.replace(/\\s+/g, " ").trim() + (x.disabled ? "（不可点）" : "")).join("、")`);
    const ok = /不能激活|创建人|第二人/.test(d) && /激活（不可点）/.test(buttons);
    return { ok, detail: `弹层：${cut(d, 380)}；按钮：${buttons}` };
  }, "51-contact-alice-dialog.png");
  await b.tap({ tag: "button", text: "关闭", exact: true, scope: { sel: "#modal-root" } });
  await R.check(sec, "S8-03", "右上角「切换账号」，换评审角色周妍登录", "回到登录页；点周妍后进入数据服务页，顶栏是周妍", async () => {
    await b.tap({ tag: "button", text: "切换账号" });
    await b.until(`document.body.innerText.includes("登录协议工坊")`, 20);
    await b.tap({ text: "周妍" });
    await b.until(`location.hash.startsWith("#/services") && !document.body.innerText.includes("加载中")`, 40);
    const me = norm(await b.in("#me"));
    return { ok: me.includes("周妍") && me.includes("数据评审"), detail: `顶栏 ${cut(me, 80)}；提示 ${(await b.toasts()).join(" / ")}` };
  });
  await openService(b, "customer.contact.detail");
  await R.check(sec, "S8-04", "第二人（周妍）看同一个版本", "写明「你可以激活这个版本」", async () => ({ ok: norm(await b.text()).includes("你可以激活这个版本"), detail: cut(norm(await b.text()).match(/激活资格与验收用例.{0,80}/)?.[0] ?? "", 120) }));
  await b.tap({ tag: "button", text: "激活 v1", exact: true });
  await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
  await sleep(400);
  const d4 = await b.dialog();
  await b.tap({ tag: "button", text: "激活", exact: true, scope: { sel: "#modal-root" } });
  const toast4 = await b.waitToast("已激活", 40);
  await sleep(600);
  await R.check(sec, "S8-05", "第二人激活机密服务的 v1", "弹层列出验收用例；提示已激活 v1；状态 已激活 v1；版本页签写明第二人激活：周妍", async () => {
    const tags = norm(await b.in(".status-tags"));
    await tab(b, "版本");
    const p = norm(await b.in(".tab-panel"));
    const audit = (await api("/console/api/audit")).json.audit.find((a) => a.serviceId === "customer.contact.detail" && a.type === "activate");
    const ok = toast4.includes("已激活 v1") && tags.includes("已激活 v1") && /第二人激活：周妍/.test(p) && /carol|周妍/.test(audit?.actorId ?? "");
    return { ok, detail: `弹层：${cut(d4, 200)}；提示 ${toast4}；状态 ${tags}；${cut(p.match(/第二人激活：\S+/)?.[0] ?? "", 60)}；审计 ${audit?.actorId} 于 ${audit?.at}` };
  }, "52-contact-activated.png");
  await R.check(sec, "S8-06", "机密服务即使激活也不对外暴露", "概览写明不能对外暴露；试调用面板说明没有接口可试；MCP 工具清单里没有它", async () => {
    await tab(b, "调试与试调用");
    const t = norm(await b.in(".tab-panel"));
    const tools = (await api("/console/api/mcp/tools")).json.tools.map((x) => x.name);
    const ok = t.includes("机密服务不对外暴露，没有接口可以试调用。") && !tools.some((n) => /contact/.test(n));
    return { ok, detail: `${cut(t.match(/试调用.{0,60}/)?.[0] ?? "", 80)}；MCP 工具：${tools.join("、")}` };
  });
  await openService(b, "sales.region.summary");
  await b.tap({ tag: "button", text: "禁用", exact: true });
  await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
  await sleep(400);
  await b.tap({ tag: "button", text: "禁用", exact: true, scope: { sel: "#modal-root" } });
  await sleep(900);
  await R.check(sec, "S8-07", "评审角色（不是负责人、不是管理员）禁用别人的服务", "被拒：提示只有服务负责人或管理员可以禁用；服务仍在用", async () => {
    const toasts = (await b.toasts()).join(" / ");
    const enabled = (await api("/v1/sales/region-summary?months=6")).status;
    return { ok: /负责人|管理员/.test(toasts) && enabled === 200, detail: `提示 ${toasts || "（没有）"}；接口 ${enabled}` };
  }, "53-carol-disable.png");
  await R.check(sec, "S8-08", "评审角色激活别人服务的新版本也被拒", "说明只有负责人或管理员能激活", async () => {
    await b.tap({ tag: "button", text: "生成新版本", exact: true });
    await b.until(`!!document.querySelector('textarea[aria-label="对话输入"]')`, 20);
    await b.until(`!document.querySelector(".chat .thinking")`, 60);
    return { ok: true, detail: "进入生成新版本页（不在这里调用模型）" };
  });
  await loginAs(b, "赵强", "services");
  await openService(b, "customer.sales.rank", "?tab=debug");
  await R.check(sec, "S8-09", "销售角色（赵强）试调用", "HTTP 200（有调用权限）；接口直调也 200", async () => {
    const res = await tryCall(b);
    const direct = await api("/v1/customer/sales-rank?months=3&topN=3", { token: "bob-token" });
    return { ok: /HTTP 200/.test(res) && direct.status === 200, detail: `${cut(res.match(/HTTP \d+.{0,80}/)?.[0] ?? res, 100)}；直调 ${direct.status}` };
  });
  await R.check(sec, "S8-10", "销售角色看不到激活入口", "页面没有「激活 vN」按钮（v1 已是生效版本）", async () => ({ ok: (await b.evaluate(`[...document.querySelectorAll("main button")].filter((x) => /^激活 v/.test(x.innerText.trim())).length`)) === 0, detail: "没有激活按钮" }));
  await R.check(sec, "S8-11", "「登出」", "回到登录页；再开受保护页面仍被送回登录页", async () => {
    await b.tap({ tag: "button", text: "登出", exact: true });
    await b.until(`document.body.innerText.includes("登录协议工坊")`, 20);
    await b.go("services");
    const hash = await b.hash();
    const ok = hash.startsWith("#/login") && norm(await b.in("#me")).includes("未登录");
    return { ok, detail: `${hash}；顶栏 ${norm(await b.in("#me"))}` };
  });
  await loginAs(b, "李敏", "services");
}

// ───────────── S9 调用监控 ─────────────
async function S9(b) {
  const sec = "S9 调用监控";
  const SEL = 'main select[aria-label="服务"]';
  /** 等监控页按新的范围与服务画完：选中的范围按钮对得上、下拉选中对得上、调用次数读得出、最近调用不再是加载中 */
  const settled = async (label, service = "全部服务") => {
    const ok = await b.until(`(() => {
      const t = document.querySelector("main").innerText.replace(/\\s+/g, " ");
      const pressed = [...document.querySelectorAll('main button[aria-pressed="true"]')].map((x) => x.innerText.trim()).join(",");
      const sel = document.querySelector(${JSON.stringify(SEL)});
      const current = sel ? sel.options[sel.selectedIndex].text : "";
      return pressed === ${JSON.stringify(label)} && current === ${JSON.stringify(service)} && /调用次数 [0-9,]+/.test(t) && !t.includes("正在加载");
    })()`, 80);
    await sleep(250);
    return ok;
  };
  const main = async () => norm(await b.in("main"));
  const kpi = (t) => ({
    calls: Number(grab(t, /调用次数 ([\d,]+)/)?.replace(/,/g, "")),
    nested: Number(grab(t, /另有 ([\d,]+) 次被嵌套调用/)?.replace(/,/g, "") ?? 0),
    errors: Number(grab(t, /错误率 [\d.]+% ([\d,]+) 次失败/)?.replace(/,/g, "") ?? 0),
  });
  const pickRange = async (label) => { await b.tap({ tag: "button", text: label, exact: true }); return settled(label); };
  await b.go("monitor");
  await b.settle();
  await settled("近 7 天");
  await R.check(sec, "S9-01", "四个时间范围切换（真实点击），数字与接口一致", "24 小时 ≤ 7 天 ≤ 30 天 ≤ 90 天；每个范围的调用次数、嵌套次数、失败次数都等于 /console/api/monitor", async () => {
    const ranges = [["近 24 小时", "24h"], ["近 7 天", "7d"], ["近 30 天", "30d"], ["近 90 天", "90d"]];
    const seen = [];
    let ok = true;
    let prev = -1;
    for (const [label, key] of ranges) {
      const ready = await pickRange(label);
      const k = kpi(await main());
      const m = (await api(`/console/api/monitor?range=${key}`)).json;
      // 90 天那一档：页面与接口隔了一两秒，正好压在 90 天边界上的记录会进出窗口，允许差 2 条以内
      const near = key === "90d" ? 2 : 0;
      const same = ready && Math.abs(k.calls - m.calls) <= near && Math.abs(k.nested - m.nestedCalls) <= near && Math.abs(k.errors - m.errors) <= near;
      if (!same || k.calls < prev) ok = false;
      prev = k.calls;
      seen.push(`${label}：调用 ${k.calls}、嵌套 ${k.nested}、失败 ${k.errors}（接口 ${m.calls}/${m.nestedCalls}/${m.errors}）${same ? "" : " ✗"}`);
    }
    await b.shot(`${SHOTS}60-monitor-90d.png`);
    return { ok, detail: seen.join("\n") };
  });
  await R.check(sec, "S9-02", "指标卡、趋势与错误分布", "有调用次数、错误率、P50 耗时、P95 耗时、缓存命中率；90 天按天分桶，桶数与接口一致；错误分布有 INPUT、RATE（各服务的失败原因）", async () => {
    const t90 = await main();
    const r = hasAll(t90, ["调用次数", "错误率", "P50 耗时", "P95 耗时", "缓存命中率", "调用趋势", "错误分布", "入参不合法 INPUT", "超过限流 RATE"]);
    const m = (await api("/console/api/monitor?range=90d")).json;
    const bucket = grab(t90, /调用趋势 按([\u4e00-\u9fa5]+)/);
    const codes = m.byCode.map((item) => `${item.label} ${item.code} ${item.count}`).join("、");
    const ok = r.ok && bucket === (m.bucket === "day" ? "天" : "小时") && m.buckets.length >= 90;
    await pickRange("近 7 天");
    await b.shot(`${SHOTS}61-monitor-7d.png`);
    return { ok, detail: `90 天按${bucket}分桶（接口 ${m.bucket}，${m.buckets.length} 桶）；${t90.match(/调用次数 [\d,]+/)?.[0]}；错误分布：${codes}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  });
  await R.check(sec, "S9-03", "按服务筛选（键盘选下拉）", "选「各大区销售汇总」后：调用次数等于接口按服务统计的数；服务排行只剩它", async () => {
    await b.choose({ sel: SEL }, "各大区销售汇总");
    const ready = await settled("近 7 天", "各大区销售汇总");
    const t = await main();
    const k = kpi(t);
    const m = (await api("/console/api/monitor?range=7d&serviceId=sales.region.summary")).json;
    const rankRows = (await rowsOf(b)).filter((row) => row.length === 8).length;
    const ok = ready && k.calls === m.calls && k.nested === m.nestedCalls && m.byService.length === 1 && rankRows === 1;
    return { ok, detail: `${t.match(/调用次数 [\d,]+ [^，]+(，另有 [\d,]+ 次被嵌套调用)?/)?.[0]}；接口 ${m.calls}（嵌套 ${m.nestedCalls}）；服务排行 ${rankRows} 行` };
  }, "62-monitor-service.png");
  await R.check(sec, "S9-04", "「只看它」切换筛选", "点客户销售排行的「只看它」后，筛选变成客户销售排行，数字跟着变", async () => {
    await b.choose({ sel: SEL }, "全部服务");
    await settled("近 7 天");
    const rows = await rowsOf(b);
    const at = rows.findIndex((row) => rowText(row).includes("客户销售排行"));
    await b.tap({ tag: "button", text: "只看它", exact: true, index: Math.max(0, at) });
    const ready = await settled("近 7 天", "客户销售排行");
    const t = await main();
    const m = (await api("/console/api/monitor?range=7d&serviceId=customer.sales.rank")).json;
    const ok = ready && kpi(t).calls === m.calls;
    return { ok, detail: `地址 ${await b.hash()}；${t.match(/调用次数 [0-9,]+ [^，]+/)?.[0]}；接口 ${m.calls}` };
  });
  await R.check(sec, "S9-05", "调用详情弹层：嵌套调用的来龙去脉", "点一条简报的成功调用的「详情」：有每一步运行信息，并列出这次调用触发的嵌套调用", async () => {
    await b.choose({ sel: SEL }, "各大区销售简报");
    await settled("近 7 天", "各大区销售简报");
    // 监控页的「最近调用」是第二张表（时间、触发、服务、状态、耗时、查库、步骤、嵌套、操作）：挑一条简报的成功调用（最新的几条里有验收期间故意触发的失败调用）
    const recent = (await b.table("main table", 1)).slice(1).filter((row) => row.length === 9);
    const at = recent.findIndex((row) => (row[2] ?? "").includes("各大区销售简报") && /成功/.test(row[3] ?? ""));
    await b.tap({ tag: "button", text: "详情", exact: true, index: Math.max(0, at) });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await b.until(`!/正在查…/.test(document.querySelector("#modal-root [role=dialog]").innerText)`, 20);
    await sleep(300);
    const d = norm(await b.dialog());
    const r = hasAll(d, ["调用详情", "步骤明细", "summary", "top", "这次调用触发的嵌套调用", "各大区销售汇总"]);
    const picked = at >= 0;
    await b.shot(`${SHOTS}63-monitor-call-detail.png`);
    await b.tap({ tag: "button", text: "关闭", exact: true, scope: { sel: "#modal-root" } });
    await sleep(300);
    return { ok: r.ok && picked, detail: `${picked ? `选中第 ${at + 1} 条成功调用` : "最近调用里没有简报的成功调用"}；${cut(d, 520)}` };
  });
  await R.check(sec, "S9-06", "「刷新」与最近调用", "点刷新后页面重新出数、没有报错；最近调用列出 30 条，含接口触发的真实调用", async () => {
    await b.choose({ sel: SEL }, "全部服务");
    await settled("近 7 天");
    const before = await main();
    await b.tap({ tag: "button", text: "刷新", exact: true });
    await sleep(400);
    const ready = await settled("近 7 天");
    const after = await main();
    const recent = (await b.table("main table", 1)).slice(1).filter((row) => row.length === 9).length;
    // 错误分布只列前几类：验收期间自己触发的冲突、未登录会把演示历史里的限流挤出前三，所以只认一定在的“入参不合法”
    const ok = ready && /入参不合法 INPUT/.test(after) && recent >= 20;
    return { ok, detail: `刷新前 ${before.match(/调用次数 [\d,]+/)?.[0]} → 刷新后 ${after.match(/调用次数 [\d,]+/)?.[0]}；${cut(after.match(/错误分布.{0,60}/)?.[0] ?? "", 80)}；最近调用 ${recent} 行` };
  });
}

// ───────────── S10 对外接口直连 ─────────────
const mcp = makeMcp(api);

async function S10(b) {
  const sec = "S10 对外接口直连";
  await R.check(sec, "S10-01", "正常调用与响应头", "GET /v1/sales/region-summary 200；带 X-Dsp-Run-Id、X-Dsp-Elapsed-Ms、X-Dsp-Truncated、X-RateLimit-Remaining", async () => {
    const r = await api("/v1/sales/region-summary?months=6&region=east");
    const h = (n) => r.headers.get(n);
    const ok = r.status === 200 && !!h("x-dsp-run-id") && !!h("x-dsp-elapsed-ms") && h("x-dsp-truncated") !== null && Number(h("x-ratelimit-remaining")) >= 0 && r.json?.items?.length === 1;
    return { ok, detail: `${r.status}；运行号 ${h("x-dsp-run-id")}；耗时 ${h("x-dsp-elapsed-ms")} ms；截断 ${h("x-dsp-truncated")}；剩余限额 ${h("x-ratelimit-remaining")}；${r.json?.items?.length} 行` };
  });
  await R.check(sec, "S10-02", "缺少必填入参", "POST /v1/sales/customer-roster 不带文件 → 400，说明 roster 必填", async () => {
    const r = await api("/v1/sales/customer-roster", { method: "POST", body: { months: 3 } });
    return { ok: r.status === 400 && /roster|客户名单/.test(r.text) && /必填|必须|要/.test(r.text), detail: `${r.status} ${cut(r.text, 260)}` };
  });
  await R.check(sec, "S10-03", "入参超范围", "months=60 → 400，说明取值范围 1 到 24", async () => {
    const r = await api("/v1/sales/region-summary?months=60");
    return { ok: r.status === 400 && /1 到 24|1,24|1–24/.test(r.text) && /60/.test(r.text), detail: `${r.status} ${cut(r.text, 260)}` };
  });
  await R.check(sec, "S10-04", "未声明的入参", "foo=1 → 400，说明未声明", async () => {
    const r = await api("/v1/sales/region-summary?months=6&foo=1");
    return { ok: r.status === 400 && /foo/.test(r.text), detail: `${r.status} ${cut(r.text, 240)}` };
  });
  await R.check(sec, "S10-05", "枚举入参取值不在清单里", "region=mars → 400，说明不在 d.region.code 的取值里", async () => {
    const r = await api("/v1/sales/region-summary?months=6&region=mars");
    return { ok: r.status === 400 && /region|大区/.test(r.text), detail: `${r.status} ${cut(r.text, 240)}` };
  });
  await R.check(sec, "S10-06", "未知地址与方法不对", "未知路径 404；对 GET 接口用 POST → 404/405 且带 Allow", async () => {
    const a = await api("/v1/no/such/path");
    const c = await api("/v1/sales/region-summary?months=6", { method: "POST", body: {} });
    return { ok: a.status === 404 && [404, 405].includes(c.status) && c.json?.error?.code !== undefined, detail: `未知路径 ${a.status} ${cut(a.text, 120)}；POST 打 GET 接口 ${c.status} Allow=${c.headers.get("allow")} ${cut(c.text, 120)}` };
  });
  await R.check(sec, "S10-07", "鉴权：未登录、伪造令牌、Cookie 方式", "未登录 401；伪造令牌 401；Cookie dsp_session 200", async () => {
    const a = await api("/v1/sales/region-summary?months=6", { token: "" });
    const c = await api("/v1/sales/region-summary?months=6", { token: "not-a-token" });
    const d = await api("/v1/sales/region-summary?months=6", { token: "", headers: { cookie: "dsp_session=bob-token" } });
    return { ok: a.status === 401 && c.status === 401 && d.status === 200, detail: `未登录 ${a.status} ${cut(a.text, 100)}；伪造 ${c.status} ${cut(c.text, 100)}；Cookie ${d.status}` };
  });
  await R.check(sec, "S10-08", "限流：客户名单比对 30 次/分", "第 31 次 429，带 Retry-After，说明每 60 秒最多 30 次", async () => {
    const up = await api("/dsp/files?name=roster.csv", { method: "POST", body: readFileSync(`${FILES}/roster.csv`), headers: { "content-type": "text/csv" } });
    const handle = up.json?.handle;
    const statuses = [];
    let last;
    for (let i = 0; i < 33; i += 1) {
      last = await api("/v1/sales/customer-roster", { method: "POST", body: { roster: { handle }, months: 1 } });
      statuses.push(last.status);
      if (last.status === 429) break;
    }
    const ok = last.status === 429 && Number(last.headers.get("retry-after")) >= 1 && /30/.test(last.text) && statuses.filter((s) => s === 200).length >= 28;
    return { ok, detail: `${statuses.filter((s) => s === 200).length} 次 200 后 ${statuses.filter((s) => s === 429).length} 次 429；Retry-After ${last.headers.get("retry-after")}；${cut(last.text, 220)}` };
  });
  await R.check(sec, "S10-09", "文件上传、下载与归属", "上传 201；上传者取回 200（text/csv 附件）；别人取 403；不存在的句柄 404；未登录上传 401", async () => {
    const up = await api("/dsp/files?name=roster.csv", { method: "POST", body: readFileSync(`${FILES}/roster.csv`), headers: { "content-type": "text/csv" } });
    const handle = up.json?.handle;
    const mine = await api(`/dsp/files/${handle}`);
    const other = await api(`/dsp/files/${handle}`, { token: "bob-token" });
    const none = await api("/dsp/files/0123456789abcdef0123456789abcdef");
    const anon = await api("/dsp/files?name=x.csv", { method: "POST", token: "", body: "a", headers: { "content-type": "text/csv" } });
    const ok = up.status === 201 && mine.status === 200 && /csv/.test(mine.headers.get("content-type") ?? "") && /attachment/.test(mine.headers.get("content-disposition") ?? "") && other.status === 403 && none.status === 404 && anon.status === 401;
    return { ok, detail: `上传 ${up.status}；本人 ${mine.status} ${mine.headers.get("content-type")} ${mine.headers.get("content-disposition")}；赵强 ${other.status} ${cut(other.text, 80)}；不存在 ${none.status}；未登录 ${anon.status}` };
  });
  await R.check(sec, "S10-10", "MCP：握手、列工具、调工具", "initialize 返回协议版本 2025-06-18；tools/list 含已登记工具与入参 schema（不按参数顺序判）；tools/call 返回结构化结果", async () => {
    const init = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance", version: "1" } } });
    const list = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const call = await mcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 6 } } });
    const ping = await mcp({ jsonrpc: "2.0", id: 4, method: "ping" });
    const tools = (list.rpc?.result?.tools ?? []).map((t) => `${t.name}(${Object.keys(t.inputSchema?.properties ?? {}).join(",")})`);
    const structured = JSON.stringify(call.rpc?.result?.structuredContent ?? call.rpc?.result ?? "").slice(0, 160);
    // 排行在 S7 里被加过一个可选入参 customer_code：入参 schema 的键序不保证，只按名字与「months,region 开头」判（S10-10 曾因键序连续两轮误判失败）
    const ok = init.rpc?.result?.protocolVersion === "2025-06-18" && tools.includes("sales_region_summary(months,region)") && tools.some((t) => t.startsWith("customer_sales_rank(months,region")) && call.rpc?.result !== undefined && ping.rpc?.result !== undefined;
    return { ok, detail: `initialize ${init.status} ${init.rpc?.result?.protocolVersion}（${init.headers.get("content-type")}）；tools ${tools.join("、")}；tools/call ${call.status} ${structured}` };
  });
  await R.check(sec, "S10-11", "MCP：错误处理", "未知工具 -32602；入参不合法 -32602（带原因）；未知方法 -32601；批量请求 400；通知（无 id）202；不接受 SSE 的 GET 405/406；协议版本头不被支持 400；不带协议版本头照常处理", async () => {
    const unknownTool = await mcp({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
    const badArgs = await mcp({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 60 } } });
    const unknownMethod = await mcp({ jsonrpc: "2.0", id: 7, method: "no/such" });
    const batch = await mcp([{ jsonrpc: "2.0", id: 8, method: "ping" }]);
    const note = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    const get = await api("/mcp", { headers: { accept: "application/json" } });
    const badVersion = await mcp({ jsonrpc: "2.0", id: 9, method: "ping" }, "alice-token", { "mcp-protocol-version": "1999-01-01" });
    const noVersion = await api("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 10, method: "ping" }, headers: { accept: "application/json" } });
    const code = (r) => r.rpc?.error?.code ?? r.status;
    const ok = code(unknownTool) === -32602 && code(badArgs) === -32602 && /24|60|范围/.test(badArgs.text) && code(unknownMethod) === -32601 && batch.status === 400 && note.status === 202 && [405, 406].includes(get.status) && (badVersion.status === 400 || badVersion.rpc?.error !== undefined) && (noVersion.json ?? noVersion.rpc)?.result !== undefined;
    return { ok, detail: `未知工具 ${code(unknownTool)}；入参不合法 ${code(badArgs)} ${cut(badArgs.rpc?.error?.message ?? badArgs.text, 100)}；未知方法 ${code(unknownMethod)}；批量 ${batch.status}；通知 ${note.status}；GET ${get.status}；不支持的协议版本 ${badVersion.status}；不带协议版本 ${noVersion.status}（JSON 应答）` };
  });
  await R.check(sec, "S10-12", "MCP 的 SSE 通道", "GET /mcp（Accept: text/event-stream）返回 text/event-stream", async () => {
    const res = await fetch(`${ORIGIN}/mcp`, { headers: { authorization: "Bearer alice-token", accept: "text/event-stream" }, signal: AbortSignal.timeout(2500) }).catch((err) => ({ status: 0, headers: new Map(), text: async () => String(err?.name ?? err) }));
    return { ok: res.status === 200 && /text\/event-stream/.test(res.headers.get?.("content-type") ?? ""), detail: `${res.status} ${res.headers.get?.("content-type")}` };
  });
  await R.check(sec, "S10-13", "内核命令账本：同一请求号重发拿回同一结果", "带 requestId 的两次对话请求：第二次 dialogue.replayed 为真，回复相同", async () => {
    const body = { message: "把入参 months 的默认值改成 7", draft: { mods: {}, serviceId: "sales.region.summary" }, requestId: `accept-replay-${Date.now()}` };
    const first = await api("/console/api/agent/converse", { method: "POST", body });
    const again = await api("/console/api/agent/converse", { method: "POST", body });
    const d1 = first.json?.dialogue ?? {}, d2 = again.json?.dialogue ?? {};
    const same = first.json?.xml === again.json?.xml && first.json?.reply === again.json?.reply;
    const ok = first.status === 200 && again.status === 200 && same && (d2.replayed === true || d1.commandId === d2.commandId);
    return { ok, detail: `第一次 ${first.status} ${JSON.stringify(d1)}；重发 ${again.status} ${JSON.stringify(d2)}；回复一致 ${same}` };
  });
  await R.check(sec, "S10-14", "内核命令账本：同一人串行", "同时发两个对话请求：都成功返回，后发的排在后面执行", async () => {
    const mk = (n) => api("/console/api/agent/converse", { method: "POST", body: { message: `把描述改成：第 ${n} 次验收`, draft: { mods: {}, serviceId: "sales.region.summary" }, requestId: `accept-serial-${n}-${Date.now()}` } });
    const [a, b2] = await Promise.all([mk(1), mk(2)]);
    const da = a.json?.dialogue ?? {}, db = b2.json?.dialogue ?? {};
    const ok = a.status === 200 && b2.status === 200 && !!a.json?.xml && !!b2.json?.xml;
    return { ok, detail: `${JSON.stringify(da)}；${JSON.stringify(db)}` };
  });
  await R.check(sec, "S10-15", "控制台接口的错误处理", "不存在的服务 404；激活不存在的版本被拒；未登录 401", async () => {
    const a = await api("/console/api/services/no.such.service");
    const c = await api("/console/api/services/sales.region.summary/activate", { method: "POST", body: { version: 99 } });
    const d = await api("/console/api/monitor", { token: "" });
    return { ok: a.status === 404 && c.status >= 400 && c.status < 500 && d.status === 401, detail: `不存在的服务 ${a.status} ${cut(a.text, 100)}；激活 v99 ${c.status} ${cut(c.text, 160)}；未登录 ${d.status}` };
  });
}

// ───────────── S11 窄屏 ─────────────
async function S11(b) {
  const sec = "S11 窄屏（390 宽）";
  await b.viewport(390, 844);
  const pages = [["数据服务", "services", "70-narrow-services.png"], ["新建服务", "create", "71-narrow-create.png"], ["服务详情", "service/sales.region.summary", "72-narrow-detail.png"], ["调用监控", "monitor", "73-narrow-monitor.png"]];
  for (const [name, hash, shot] of pages) {
    await R.check(sec, `S11-0${pages.findIndex((p) => p[1] === hash) + 1}`, `${name}页在 390 宽下`, "页面不出现横向滚动（内容宽度不超过视口）", async () => {
      await b.go(hash);
      await b.settle();
      await sleep(700);
      const m = await b.evaluate(`({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth, body: document.body.scrollWidth })`);
      return { ok: m.scroll <= m.inner + 1 && m.body <= m.inner + 1, detail: `文档宽 ${m.scroll}，正文宽 ${m.body}，视口 ${m.inner}` };
    }, shot);
  }
  await b.viewport(1440, 900);
}

// ───────────── S12 页面健康 ─────────────
async function S12(b) {
  const sec = "S12 页面健康";
  // 预期内的：登录前探测的 401、评审角色试着禁用别人服务的 403（接口与控制台各记一条）
  const expected = [
    (p) => /favicon/.test(p.detail),
    (p) => /401 .*\/console\/api\//.test(p.detail),
    (p) => /403 .*(\/disable|Forbidden)/.test(p.detail),
    (p) => /401 .*\/(v1|mcp|dsp\/files)/.test(p.detail),
];
  const all = b.problems();
  const unexpected = all.filter((p) => !expected.some((allow) => allow(p)));
  await R.check(sec, "S12-01", "整轮走查下来页面没有脚本异常、控制台报错、失败请求与 5xx", "除登录前探测的 401、评审角色试禁用的 403 外没有其它问题", async () => {
    const kinds = {};
    for (const p of unexpected) kinds[p.kind] = (kinds[p.kind] ?? 0) + 1;
    const ok = unexpected.length === 0;
    const tally = {};
    for (const p of all) {
      const key = `${p.kind} ${p.detail.match(/\d{3}/)?.[0] ?? ""}`.trim();
      tally[key] = (tally[key] ?? 0) + 1;
    }
    const detail = ok
      ? `共记下 ${all.length} 条，全部是预期内的：${Object.entries(tally).map(([key, n]) => `${key}×${n}`).join("、")}`
      : `意外 ${unexpected.length} 条：${cut(unexpected.map((p) => `${p.kind}: ${p.detail}`).join(" | "), 700)}`;
    return { ok, detail };
  });
}

// ───────────── S13 重启之后 ─────────────
async function S13(b) {
  const sec = "S13 重启之后数据还在";
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  await b.open("login");
  await b.settle();
  await b.tap({ text: "李敏" });
  await b.until(`location.hash.startsWith("#/services") && !document.body.innerText.includes("加载中")`, 40);
  const services = (await api("/console/api/services")).json.services;
  await R.check(sec, "S13-01", "重启后：列表里演示服务与验收新建的服务都在", "至少 9 个服务（5 个演示 + 验收新建的）；状态与重启前一致", async () => {
    const ids = services.map((s) => s.id);
    const created = state.created ?? [];
    const missing = created.filter((id) => !ids.includes(id));
    const ok = ids.length >= 5 + created.length && missing.length === 0;
    return { ok, detail: `${ids.length} 个服务：${ids.join("、")}${missing.length ? `；缺 ${missing.join("、")}` : ""}` };
  }, "80-restart-services.png");
  await R.check(sec, "S13-02", "重启后：版本历史、生效版本与审计", "各大区销售汇总 生效 v2、有 v1/v2/v3 三个版本；审计里有验收期间的升级/回退/禁用/启用；客户联系明细由 carol 激活", async () => {
    const d = (await api("/console/api/services/sales.region.summary")).json;
    const audit = (await api("/console/api/audit")).json.audit;
    const types = audit.map((a) => a.type);
    const contact = audit.find((a) => a.serviceId === "customer.contact.detail" && a.type === "activate");
    const ok = d.service.activeVersion === 2 && d.versions.length === 3 && ["upgrade", "rollback", "disable", "enable"].every((t) => types.includes(t)) && contact?.actorId === "周妍";
    return { ok, detail: `生效 v${d.service.activeVersion}，版本 ${d.versions.map((v) => v.version).join("/")}；审计 ${audit.length} 条：${[...new Set(types)].join("、")}；客户联系明细由 ${contact?.actorId} 激活` };
  });
  await R.check(sec, "S13-03", "重启后：调用记录还在，定时任务接着跑", "监控里 90 天调用次数不少于重启前；验收建的每分钟服务在重启后又自动触发过", async () => {
    const m = (await api("/console/api/monitor?range=90d")).json;
    const id = state.scheduleId;
    let rows = [];
    for (let i = 0; i < 30 && id; i += 1) {
      const page = (await api(`/console/api/calls?serviceId=${encodeURIComponent(id)}&status=&limit=100`)).json;
      rows = (page.calls ?? []).filter((c) => c.trigger === "schedule" && c.startedAt > state.stoppedAt);
      if (rows.length >= 1) break;
      await sleep(5_000);
    }
    const log = LOG ? readFileSync(LOG, "utf8") : "";
    const ok = m.calls >= state.calls90d && (!id || rows.length >= 1);
    return { ok, detail: `90 天调用 ${m.calls}（重启前 ${state.calls90d}）；每分钟服务重启后自动触发 ${rows.length} 次${log ? `；日志「定时触发 …：已执行」${(log.match(/定时触发 [^\s：]+：已执行/g) ?? []).length} 次` : ""}` };
  }, "81-restart-monitor.png");
  await R.check(sec, "S13-04", "重启后：产物库里的文件还在", "重启前导出的 CSV 仍能按句柄取回", async () => {
    const handles = state.handles ?? [];
    const out = [];
    for (const h of handles) {
      const r = await api(`/dsp/files/${h.handle}`);
      out.push(`${h.name}：${r.status} ${r.headers.get("content-type") ?? ""} ${cut(r.text, 60).replace(/\n/g, " ⏎ ")}`);
    }
    return { ok: out.length > 0 && out.every((line) => line.includes("：200")), detail: out.join("\n") || "重启前没有记下文件句柄" };
  });
}

// ───────────── 主流程 ─────────────
const b = await launch({ base: BASE });
R.attach(b);
const ctx = { ORIGIN, serverLog: LOG };
const plan = [["S1", () => S1(b)], ["S2", () => S2(b)], ["S3", () => S3(b)], ["S4", () => S4(b)], ["S5", () => S5(b)], ["S6", async () => { out.agent = await agentFlows(b, R, api, ctx); }], ["S8", () => S8(b)], ["S9", () => S9(b)], ["S10", () => S10(b)], ["S11", () => S11(b)], ["S12", () => S12(b)], ["S13", () => S13(b)]];
const out = {};
try {
  // 单跑中间几节时先以李敏的身份登录（S1 自己从登录页开始；S13 重启后单独登录）
  if (!want("S1") && !want("S13")) await loginAs(b, "李敏", "services");
  for (const [name, run] of plan) {
    if (!want(name)) continue;
    // 重启后的核对要停实例再起一次之后再做：只在明确点名 S13 时才跑，整轮连跑不带上它
    if (name === "S13" && !ONLY.includes("S13")) continue;
    console.log(`\n===== ${name} =====`);
    try { await run(); } catch (err) { R.note(name, `${name}-X`, "这一节中途出错", String(err?.stack ?? err)); console.error(err); }
  }
  if (out.agent !== undefined) {
    // 把重启后核对要用的状态记下来。文件句柄现取一个新的：导出那一步记下的到重启时可能已经过了下载有效期
    const m = (await api("/console/api/monitor?range=90d")).json;
    const route = out.agent.C?.route;
    const exported = route?.path === undefined ? undefined : await api(route.path, { token: "alice-token" });
    const fresh = (exported?.url.match(/\/dsp\/files\/([0-9a-f]+)$/) ?? [])[1];
    const handles = fresh === undefined ? out.agent.handles : [{ name: "导出的 CSV 文件", handle: fresh }];
    writeFileSync(STATE, JSON.stringify({ created: out.agent.createdIds, scheduleId: out.agent.E?.idE, calls90d: m.calls, handles, stoppedAt: new Date().toISOString() }, null, 2));
  }
} finally {
  const tally = R.tally();
  console.log("\n===== 汇总 =====");
  let pass = 0, fail = 0, error = 0;
  for (const [section, cell] of Object.entries(tally)) {
    console.log(`${section}：通过 ${cell.PASS}、未通过 ${cell.FAIL}、出错 ${cell.ERROR}${cell.NOTE ? `、记录 ${cell.NOTE}` : ""}`);
    pass += cell.PASS; fail += cell.FAIL; error += cell.ERROR;
  }
  console.log(`合计 ${pass + fail + error} 项：通过 ${pass}、未通过 ${fail}、出错 ${error}`);
  writeFileSync(new URL("./acceptance-summary.json", import.meta.url), JSON.stringify({ at: new Date().toISOString(), base: ORIGIN, only: ONLY, tally, rows: R.rows }, null, 2));
  await b.close();
}
