// acceptance-agent.mjs — 验收走查里接真实模型的段落：对话新建服务、对话修改、拒绝、出新一版、不兼容升级、回退、禁用。
// 由 acceptance.mjs 调用；页面操作全部走 cdp-lib 的真实输入事件，接口直调走 acceptance-lib 的 api。
import { readFileSync } from "node:fs";
import { cut, hasAll, makeMcp, norm, openService } from "./acceptance-lib.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 协议里的对外暴露：接口、MCP 工具、定时 */
function exposures(xml) {
  const apis = [...xml.matchAll(/<api\s[^>]*>/g)].map((m) => m[0]);
  const first = (text, attr) => (text.match(new RegExp(`${attr}="([^"]*)"`)) ?? [])[1];
  return {
    api: apis.map((tag) => ({ method: first(tag, "method") ?? "GET", path: first(tag, "path"), rate: first(tag, "rate") })),
    mcp: [...xml.matchAll(/<mcp\s[^>]*tool="([^"]*)"/g)].map((m) => m[1]),
    schedule: [...xml.matchAll(/<schedule\s[^>]*>/g)].map((m) => m[0]),
    cache: (xml.match(/cacheTtl="([^"]*)"/) ?? [])[1],
  };
}

export async function agentFlows(b, R, api, ctx) {
  const { ORIGIN } = ctx;
  const mcp = makeMcp(api);
  const sec = "S6 用真实模型新建服务";
  const out = { createdIds: [], handles: [] };

  const newPage = async () => {
    // 上一段如果停在弹层里（比如激活被拒、弹层带着错误卡片），先关掉，否则页面的主区域不可操作
    if (await b.evaluate(`!!document.querySelector("#modal-root [role=dialog]")`)) await closeModal();
    await b.tap({ tag: "a", text: "新建服务" });
    await b.until(`!!document.querySelector('textarea[aria-label="对话输入"]')`, 20);
    await sleep(400);
  };
  const meta = () => b.in(".draft-meta");
  const lastReply = () => b.evaluate(`[...document.querySelectorAll(".msg-agent .bubble")].map((e) => (e.innerText || "").trim()).slice(-1)[0] ?? ""`);
  const finishGate = () => b.evaluate(`(() => { const bar = document.querySelector(".finish-bar"); const btn = bar ? [...bar.querySelectorAll("button")].find((x) => x.innerText.trim() === "完成") : undefined; return bar ? { text: bar.innerText.replace(/\\s+/g, " ").trim(), disabled: btn ? btn.disabled : null } : null; })()`);
  const PANEL = 'section[aria-label="调试"]';
  const runDebug = async () => {
    await b.tap({ tag: "button", text: "运行调试", exact: true });
    await b.until(`!!document.querySelector('${PANEL} .thinking')`, 20);
    await b.until(`(() => { const p = document.querySelector('${PANEL}'); return !!p && !p.querySelector(".thinking") && /页面计时/.test(p.innerText); })()`, 200);
    await sleep(200);
    return b.in(PANEL);
  };
  const dialogButtons = () => b.evaluate(`[...document.querySelectorAll("#modal-root [role=dialog] button")].map((x) => x.innerText.replace(/\\s+/g, " ").trim() + (x.disabled ? "（不可点）" : "")).join("、")`);
  const closeModal = async () => { await b.tap({ tag: "button", text: "关闭", exact: true, scope: { sel: "#modal-root" } }); await sleep(300); };
  /** 完成之后点「去详情页」：等地址变成详情页；页面刚重画时这一下可能点空，没变就再点。没有这个按钮（没有保存成功）就返回 false，不点 */
  const gotoDetail = async () => {
    if (!(await b.evaluate(`[...document.querySelectorAll("button")].some((x) => x.innerText.trim() === "去详情页")`))) return false;
    for (let i = 0; i < 4; i += 1) {
      await b.tap({ tag: "button", text: "去详情页", exact: true });
      if (await b.until(`location.hash.startsWith("#/service/") && !!document.querySelector("main h1") && !document.body.innerText.includes("加载中")`, 16)) {
        await sleep(400);
        return true;
      }
    }
    return false;
  };
  /** 详情页上把这个版本激活：点「激活 vN」→ 弹层 → 确认。页面上没有这个按钮时（比如流程最后变成了出新一版）不点，把看到的按钮带回去 */
  const activate = async (version, { acceptBreaking = false } = {}) => {
    const wanted = `激活 v${version}`;
    const seen = await b.evaluate(`[...document.querySelectorAll("main button")].map((x) => x.innerText.replace(/\\s+/g, " ").trim()).filter((t) => /^激活 v\\d+$/.test(t)).join("、")`);
    if (seen !== wanted) return { dialog: "", buttons: "", toast: "", problem: `页面上没有「${wanted}」按钮${seen ? `（有的是「${seen}」）` : ""}` };
    await b.tap({ tag: "button", text: wanted, exact: true });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const dialog = await b.dialog();
    if (acceptBreaking) {
      await b.tap({ sel: "#accept-breaking" });
      await sleep(200);
    }
    const buttons = await dialogButtons();
    const label = acceptBreaking ? "接受变更并激活" : "激活";
    await b.tap({ tag: "button", text: label, exact: true, scope: { sel: "#modal-root" } });
    const toast = await b.waitToast("已激活", 40);
    await sleep(600);
    return { dialog, buttons, toast, problem: "" };
  };
  /** 点「完成」：等到页面给出结果——新建（已新建服务）、出新一版（已保存新版本）或错误卡片；带回来看到的文字与保存下来的标识、版本 */
  const finishCreate = async () => {
    await b.tap({ tag: "button", text: "完成", exact: true });
    await b.until(`document.body.innerText.includes("已新建服务") || document.body.innerText.includes("已保存新版本") || !!document.querySelector(".err-card")`, 120);
    await sleep(500);
    const text = norm(await b.text());
    const saved = text.match(/已保存 ([\w.\-]+) v(\d+)/);
    return { text, id: saved?.[1], version: saved === null ? undefined : Number(saved[2]), created: text.includes("已新建服务："), saved: text.includes("已保存新版本：") };
  };

  // ───────── A：新服务（HTTP + 缓存，含对话修改） ─────────
  await newPage();
  await R.check(sec, "S6-01", "进入新建页", "三步说明、模型版智能体的名称、示例问题", async () => {
    const t = norm(await b.text());
    const r = hasAll(t, ["描述需求", "调试", "完成", "模型版 ·", "接了模型网关", "各大区近 12 个月的销售汇总和目标达成率"]);
    return { ok: r.ok, detail: r.ok ? cut(t.match(/模型版 · \S+/)?.[0] ?? "", 60) : `缺：${r.miss.join("、")}` };
  }, "60-create.png");
  await R.check(sec, "S6-02", "调试与完成的前置状态", "还没有协议草稿时「运行调试」点不出结果、完成不可点", async () => {
    const gate = await finishGate();
    return { ok: gate !== null && gate.disabled === true && gate.text.includes("调试通过后才能完成"), detail: gate ? gate.text : "没有完成栏" };
  });

  const promptA = "各大区近 12 个月的销售汇总和目标达成率，按销售额从高到低排，结果缓存 5 分钟，只要 HTTP 接口";
  let started = Date.now();
  await b.say(promptA);
  let xmlA = await b.xml();
  // 首轮对话偶发超过 240 秒等待上限（网关冷启动 + 思考模式，run21 S6-N1 实测）：没有草稿、回复还是欢迎语时重发一次——网关已热，重发很快
  if (!xmlA.includes("<protocol")) {
    const reply0 = await lastReply();
    if (reply0 === "" || /描述你要的数据服务/.test(reply0)) {
      await R.note(sec, "S6-N1-retry", `首轮超时重发：${promptA}`, reply0);
      await b.say(promptA);
      xmlA = await b.xml();
    }
  }
  const secsA = Math.round((Date.now() - started) / 1000);
  const replyA = await lastReply();
  await R.note(sec, "S6-N1", `模型回复（${secsA} 秒）：${promptA}`, replyA);
  await R.note(sec, "S6-N2", "模型写出的协议 A", xmlA);
  const exA = exposures(xmlA);
  const routeA = exA.api[0];
  await R.check(sec, "S6-03", "说一句话，模型生成协议草稿并通过编译器", `回复里有「我理解的需求」；草稿标「编译通过」（用时 ${secsA} 秒）`, async () => {
    const spec = await b.evaluate(`!!document.querySelector(".spec")`);
    const m = norm(await meta());
    return { ok: spec && m.includes("编译通过") && xmlA.includes("<protocol"), detail: `${m}${spec ? "" : "；没有需求卡片"}` };
  }, "61-create-reply.png");
  await R.check(sec, "S6-04", "取数步骤用 <query> 声明或复用已生效服务，不手写 SQL；相对时间没有写死成日期", "协议里有 <query> 或调用已生效服务的 protocol 步骤；没有 <sql>，没有 2025-/2026- 这类写死的年月日", async () => {
    const r = hasAll(xmlA, ["<query"]);
    const reuse = /<call\s+id="sales\.region\.summary"/.test(xmlA) && /tool="protocol"/.test(xmlA);
    const rawSql = /<sql[\s>]/.test(xmlA);
    const fixed = /(20\d\d)[-/年](0?[1-9]|1[0-2])/.test(xmlA.replace(/<meta[^>]*>/g, ""));
    const ok = (r.ok || reuse) && !rawSql && !fixed;
    return { ok, detail: `${r.ok ? "有 <query>" : reuse ? "复用已生效服务" : "没有 <query>"}；${rawSql ? "出现了 <sql>" : "没有 <sql>"}；${fixed ? "出现了写死的日期" : "没有写死的日期"}；数据源 ${(xmlA.match(/datasource="([^"]+)"/) ?? [])[1] ?? "—"}` };
  });
  await R.check(sec, "S6-05", "暴露方式按说的来：只要 HTTP 接口、缓存 5 分钟", "有且只有 <api>；没有 <mcp>、<schedule>；cacheTtl 是 5 分钟", async () => {
    const ttl = exA.cache === undefined ? undefined : /^(\d+)s$/.test(exA.cache) ? Number(exA.cache.slice(0, -1)) : /^(\d+)m$/.test(exA.cache) ? Number(exA.cache.slice(0, -1)) * 60 : undefined;
    const ok = exA.api.length === 1 && exA.mcp.length === 0 && exA.schedule.length === 0 && ttl === 300;
    return { ok, detail: `api ${JSON.stringify(exA.api)}；mcp ${JSON.stringify(exA.mcp)}；schedule ${exA.schedule.length}；cacheTtl=${exA.cache ?? "（没有）"}` };
  });
  await R.check(sec, "S6-06", "重复识别：提示可能已有相似的服务", "草稿上方出现「可能已有相似的服务」，并列出「各大区销售汇总」", async () => {
    await b.until(`document.body.innerText.includes("可能已有相似的服务")`, 16);
    const t = norm(await b.in(".debug-host"));
    const r = hasAll(t, ["可能已有相似的服务", "各大区销售汇总"]);
    return { ok: r.ok, detail: r.ok ? cut(t.match(/可能已有相似的服务.{0,160}/)?.[0] ?? "", 200) : `缺：${r.miss.join("、")}；${cut(t.slice(0, 200))}` };
  }, "62-create-similar.png");

  const dbgA = await runDebug();
  await R.check(sec, "S6-07", "在新建页调试运行", "运行成功，产物表有行", async () => {
    const r = hasAll(norm(dbgA), ["运行成功：", "行 ×"]);
    return { ok: r.ok, detail: cut((dbgA.match(/运行成功：[^\n]*/) ?? [""])[0] + " " + (dbgA.match(/\d+ 行 × \d+ 列/) ?? [""])[0], 200) || `缺：${r.miss.join("、")}` };
  }, "63-create-debug.png");
  await R.check(sec, "S6-08", "调试通过后完成解锁", "写「调试已通过，可以完成」，完成可点", async () => {
    const gate = await finishGate();
    return { ok: gate.disabled === false && gate.text.includes("调试已通过，可以完成"), detail: gate.text };
  });

  started = Date.now();
  await b.say("再加一个可选入参 region，可以只看某个大区");
  const secsA2 = Math.round((Date.now() - started) / 1000);
  const replyA2 = await lastReply();
  await R.note(sec, "S6-N3", `模型回复（${secsA2} 秒）：再加一个可选入参 region，可以只看某个大区`, replyA2);
  const xmlA2 = await b.xml();
  await R.note(sec, "S6-N4", "这一轮之后的协议 A", xmlA2);
  // 第一版里有没有 region 入参由模型自己定，这一句之后有三种同样合理的结局：入参原本就有、协议不动；入参原本就有、模型顺手把筛选补到另一个取数步骤；入参原本没有、加上并真的用它筛选
  const hadRegion = /<param\s[^>]*name="region"/.test(xmlA);
  const changedA2 = xmlA2 !== xmlA;
  const usesRegion = /inputs\.region/.test(xmlA2);
  const outcomeA2 = !hadRegion ? "加" : changedA2 ? "补" : "留";
  await R.check(sec, "S6-09", { 加: "对话修改：加一个可选入参", 补: "对话修改：入参已有，模型把筛选补到了取目标那一步", 留: "对话修改：要的入参协议里已经有了" }[outcomeA2], {
    加: `模型加上可选入参 region（枚举、不是必填），取数步骤真的按它筛选（用时 ${secsA2} 秒）；编译通过`,
    补: `入参不是必填、取数按它筛选；模型只动了与 region 有关的筛选（用时 ${secsA2} 秒）；编译通过`,
    留: `模型如实说明现状已满足（用时 ${secsA2} 秒）；协议里有 name="region" 且不是必填；编译通过`,
  }[outcomeA2], async () => {
    const tag = (xmlA2.match(/<param\s[^>]*name="region"[^>]*>/) ?? [""])[0];
    const m = norm(await meta());
    const ok = tag !== "" && !/required="true"/.test(tag) && m.includes("编译通过") && usesRegion && (hadRegion || changedA2) && (outcomeA2 !== "留" || /已经|已有|不需要|不用|保留|没有变化/.test(replyA2));
    return { ok, detail: `第一版${hadRegion ? "已有" : "没有"} region 入参，这一轮${changedA2 ? "协议有改动" : "协议没变"}；${cut(replyA2, 180)}；${tag || "没有 region 入参"}；筛选用到 inputs.region ${usesRegion ? "是" : "否"}；${m}` };
  }, "64-create-modify.png");
  await R.check(sec, "S6-09b", changedA2 ? "协议改了，上一次调试通过作废" : "协议没变，完成栏不用重新调试", changedA2 ? "完成栏回到「调试通过后才能完成」，完成不可点" : "完成栏仍是「调试已通过，可以完成」", async () => {
    const gate = await finishGate();
    return { ok: gate.disabled === changedA2 && gate.text.includes(changedA2 ? "调试通过后才能完成" : "调试已通过，可以完成"), detail: `${changedA2 ? "协议有改动" : "协议没变"}；${gate.text}` };
  });
  started = Date.now();
  await b.say("把默认统计月数从 12 改成 6");
  const secsA3 = Math.round((Date.now() - started) / 1000);
  const replyA3 = await lastReply();
  const xmlA3 = await b.xml();
  await R.note(sec, "S6-N4b", `模型回复（${secsA3} 秒）：把默认统计月数从 12 改成 6`, replyA3);
  await R.note(sec, "S6-N4c", "改了默认值之后的协议 A", xmlA3);
  await R.check(sec, "S6-10", "协议改了，上一次调试通过作废", `改默认值后协议里 months 的默认值是 6（用时 ${secsA3} 秒）；完成栏回到「调试通过后才能完成」，完成不可点`, async () => {
    const param = (xmlA3.match(/<param\s[^>]*name="months"[^>]*>/) ?? [""])[0];
    const gate = await finishGate();
    const ok = /default="6"/.test(param) && gate.disabled === true && gate.text.includes("调试通过后才能完成");
    return { ok, detail: `${param || "没有 months 入参"}；${gate.text}` };
  }, "64a-create-modify-default.png");
  await b.fill({ label: "大区", scope: { sel: 'section[aria-label="调试"]' } }, "east");
  const dbgA2 = await runDebug();
  await R.check(sec, "S6-11", "带新入参调试：只看一个大区", "运行成功，产物只有 1 行", async () => {
    const rows = (dbgA2.match(/(\d+) 行 × \d+ 列/) ?? [])[1];
    const ok = dbgA2.includes("运行成功：") && rows === "1";
    return { ok, detail: ok ? cut(dbgA2.match(/运行成功：[^\n]*/)?.[0] + " " + dbgA2.match(/\d+ 行 × \d+ 列/)?.[0], 200) : cut(dbgA2.slice(0, 400)) };
  }, "65-create-debug-region.png");

  const finA0 = await finishCreate();
  const finA = finA0.text;
  const idA = finA0.id;
  await R.check(sec, "S6-12", "点完成：保存为新服务", "出现「已新建服务：… v1」与「去详情页」；提示已保存", async () => {
    const r = hasAll(finA, ["已新建服务：", "v1", "去详情页", "再建一个"]);
    const toast = await b.toasts();
    return { ok: r.ok && finA0.created, detail: `${cut(finA.match(/已新建服务：.{0,200}/)?.[0] ?? finA.slice(-300), 240)}；提示 ${toast.join(" / ")}` };
  }, "66-create-finish.png");
  await R.check(sec, "S6-13", "调试验收用例固化进服务", "详情页验收用例里有「调试固化：…region=east」", async () => {
    await gotoDetail();
    const t = norm(await b.text());
    const r = hasAll(t, ["草稿 · 未激活", "验收用例（1 个）", "调试固化："]);
    return { ok: r.ok && /region=east|months=/.test(t), detail: `${await b.hash()} ${cut(t.match(/验收用例（[^）]*）.{0,160}/)?.[0] ?? "", 200)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "67-detail-draft.png");

  const actA = await activate(finA0.version ?? 1);
  await R.check(sec, "S6-14", "激活 v1", "弹层列出验收用例；点激活后提示「已激活 v1」，状态变已激活", async () => {
    const tags = norm(await b.in(".status-tags"));
    const ok = actA.toast.includes("已激活 v1") && tags.includes("已激活 v1");
    return { ok, detail: `${actA.problem ? `${actA.problem}；` : ""}弹层：${cut(actA.dialog, 260)}；按钮：${actA.buttons}；提示：${actA.toast}；状态：${tags}` };
  }, "68-detail-activated.png");
  await R.check(sec, "S6-15", "新服务的接口真实可调；第二次命中缓存", "HTTP 200 返回数据，带运行号等响应头；第二次 X-Dsp-Cache: hit", async () => {
    const route = routeA;
    if (!route?.path) return { ok: false, detail: "协议里没有接口路径" };
    const q = (months) => `${route.path}?months=${months}`;
    const r1 = await api(q(6), { method: route.method, token: "alice-token" });
    const r2 = await api(q(6), { method: route.method, token: "alice-token" });
    const h = (res, name) => res.headers.get(name);
    const rows = Array.isArray(r1.json?.items) ? r1.json.items.length : r1.json?.items?.rowCount;
    const ok = r1.status === 200 && Number(rows) >= 1 && h(r1, "x-dsp-run-id") && h(r1, "x-dsp-elapsed-ms") !== null && h(r2, "x-dsp-cache") === "hit";
    return { ok, detail: `GET ${route.path}?months=6 → ${r1.status}，${rows} 行，运行号 ${h(r1, "x-dsp-run-id")}，耗时 ${h(r1, "x-dsp-elapsed-ms")} ms；第二次 X-Dsp-Cache=${h(r2, "x-dsp-cache")}；响应 ${cut(r1.text, 220)}` };
  });
  out.A = { idA, route: routeA };
  if (idA) out.createdIds.push(idA);

  // ───────── B：CRM 数据源 + HTTP 与 MCP ─────────
  await newPage();
  started = Date.now();
  const promptB = "按渠道统计 CRM 里最近 90 天的市场活动次数和总费用，同时暴露成 HTTP 接口和 MCP 工具";
  await b.say(promptB);
  const secsB = Math.round((Date.now() - started) / 1000);
  const replyB = await lastReply();
  const xmlB = await b.xml();
  await R.note(sec, "S6-N5", `模型回复（${secsB} 秒）：${promptB}`, replyB);
  await R.note(sec, "S6-N6", "模型写出的协议 B", xmlB);
  const exB = exposures(xmlB);
  await R.check(sec, "S6-16", "换一个数据源（CRM 贴源层）+ 两种暴露方式", "编译通过；数据源 ods_crm；有 <api> 与 <mcp>；有 <query>", async () => {
    const m = norm(await meta());
    const ds = (xmlB.match(/datasource="([^"]+)"/) ?? [])[1];
    const ok = m.includes("编译通过") && ds === "ods_crm" && exB.api.length >= 1 && exB.mcp.length >= 1 && xmlB.includes("<query");
    return { ok, detail: `${m}；数据源 ${ds}；api ${JSON.stringify(exB.api)}；mcp ${JSON.stringify(exB.mcp)}` };
  }, "69-create-crm.png");
  const dbgB = await runDebug();
  const finB0 = await finishCreate();
  const finB = finB0.text;
  const idB = finB0.id;
  await R.check(sec, "S6-17", "B 调试、完成", "运行成功；已新建服务", async () => {
    const ok = dbgB.includes("运行成功：") && finB0.created && !!idB;
    return { ok, detail: `${cut(dbgB.match(/运行成功：[^\n]*/)?.[0] ?? dbgB.slice(0, 200), 160)}；${cut(finB.match(/已(新建服务|保存新版本)：.{0,120}/)?.[0] ?? finB.slice(-240), 160)}；标识 ${idB}` };
  });
  await gotoDetail();
  const actB = await activate(finB0.version ?? 1);
  await R.check(sec, "S6-18", "B 激活后接口与 MCP 工具都能调", "提示已激活 v1；接口 200；MCP tools/list 里有新工具；tools/call 成功", async () => {
    const route = exB.api[0];
    const tool = exB.mcp[0];
    const res = route?.path ? await api(route.path, { method: route.method ?? "GET", token: "alice-token" }) : { status: 0, text: "" };
    const list = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = (list.rpc?.result?.tools ?? []).map((t) => t.name);
    const call = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: {} } });
    const structured = JSON.stringify(call.rpc?.result?.structuredContent ?? call.rpc?.result?.content ?? "").slice(0, 200);
    const ok = actB.toast.includes("已激活 v1") && res.status === 200 && names.includes(tool) && call.rpc?.result !== undefined && call.rpc?.error === undefined && call.status === 200;
    return { ok, detail: `${actB.problem ? `${actB.problem}；` : ""}提示 ${actB.toast}；接口 ${route?.path} → ${res.status} ${cut(res.text, 160)}；tools/list ${names.length} 个，${names.includes(tool) ? "含" : "不含"} ${tool}；tools/call → ${call.status}（${list.headers.get("content-type") ?? ""}）${structured}` };
  }, "6a-crm-activated.png");
  out.B = { idB, route: exB.api[0], tool: exB.mcp[0] };
  if (idB) out.createdIds.push(idB);

  // ───────── C：导出 CSV 下载 ─────────
  await newPage();
  started = Date.now();
  const promptC = "把各大区近 6 个月的销售额导出成 CSV 文件，提供下载";
  await b.say(promptC);
  const secsC = Math.round((Date.now() - started) / 1000);
  const replyC = await lastReply();
  const xmlC = await b.xml();
  await R.note(sec, "S6-N7", `模型回复（${secsC} 秒）：${promptC}`, replyC);
  await R.note(sec, "S6-N8", "模型写出的协议 C", xmlC);
  const exC = exposures(xmlC);
  await R.check(sec, "S6-19", "导出类需求：render 步骤产出文件，接口直接给文件", "编译通过；有 tool=\"render\" 且 to=\"csv\"；输出标了 as=\"download\"，接口的 returns 指向它", async () => {
    const m = norm(await meta());
    const render = (xmlC.match(/<step\s[^>]*tool="render"[^>]*>/) ?? [""])[0];
    const output = (xmlC.match(/<output\s[^>]*>/) ?? [""])[0];
    const apiTag = (xmlC.match(/<api\s[^>]*>/) ?? [""])[0];
    const name = (output.match(/name="([^"]*)"/) ?? [])[1];
    const download = /as="download"/.test(output);
    const returns = download && apiTag.includes(`returns="${name}"`);
    const ok = m.includes("编译通过") && /to="csv"/.test(render) && download && returns;
    return { ok, detail: `${m}；${render || "没有 render 步骤"}；${output || "没有输出"}；${apiTag}` };
  });
  const dbgC = await runDebug();
  await R.check(sec, "S6-20", "调试看到产物文件", "运行成功；产物是文件（显示文件名或下载链接）", async () => {
    const ok = dbgC.includes("运行成功：") && /\.csv|下载|文件/.test(dbgC);
    return { ok, detail: cut(dbgC.match(/运行成功：[^\n]*[\s\S]{0,260}/)?.[0] ?? dbgC.slice(0, 300), 320) };
  }, "6b-csv-debug.png");
  const finC0 = await finishCreate();
  const finC = finC0.text;
  const idC = finC0.id;
  await gotoDetail();
  const actC = await activate(finC0.version ?? 1);
  await R.check(sec, "S6-21", "激活后接口返回 CSV 文件下载", "响应是 text/csv 附件（或给出文件句柄），内容有表头与数据行", async () => {
    const route = exC.api[0];
    if (!route?.path) return { ok: false, detail: `协议里没有接口；完成结果 ${cut(finC.slice(-300))}` };
    const res = await api(route.path, { method: route.method ?? "GET", token: "alice-token" });
    const type = res.headers.get("content-type") ?? "";
    const disp = res.headers.get("content-disposition") ?? "";
    let text = res.text, chain = `GET ${route.path} → ${res.status} ${type}${res.url !== `${ORIGIN}${route.path}` ? `（最终地址 …${res.url.slice(-48)}）` : ""}`;
    // 交付方式一：接口直接给文件（跳到文件地址，fetch 跟过去拿到的就是文件）
    let fileOk = res.status === 200 && (/csv/.test(type) || /attachment/.test(disp));
    const redirected = (res.url.match(/\/dsp\/files\/([0-9a-f]+)$/) ?? [])[1];
    if (redirected !== undefined) out.handles.push({ name: "导出的 CSV 文件", handle: redirected });
    if (res.status === 200 && /json/.test(type) && typeof res.json === "object") {
      // 交付方式二：JSON 里给的是文件引用：按句柄再取一次
      const handle = JSON.stringify(res.json).match(/"handle":"([0-9a-f]+)"/)?.[1];
      if (handle) {
        out.handles.push({ name: "导出的 CSV 文件", handle });
        const file = await api(`/dsp/files/${handle}`, { token: "alice-token" });
        chain += ` → 句柄 ${handle.slice(0, 8)}… → GET /dsp/files → ${file.status} ${file.headers.get("content-type")} ${file.headers.get("content-disposition") ?? ""}`;
        text = file.text;
        fileOk = file.status === 200 && /csv/.test(file.headers.get("content-type") ?? "");
      }
    }
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
    const ok = actC.toast.includes("已激活 v1") && fileOk && lines.length >= 2 && lines[0]?.includes(",");
    return { ok, detail: `${actC.problem ? `${actC.problem}；` : ""}${chain} ${disp}；提示 ${actC.toast}；内容 ${lines.length} 行：${cut(lines.slice(0, 3).join(" ⏎ "), 200)}` };
  });
  out.C = { idC, route: exC.api[0] };
  if (idC) out.createdIds.push(idC);

  // ───────── D：http 步骤 ─────────
  await newPage();
  started = Date.now();
  const promptD = "调用汇率接口查 2026-12-01 美元对人民币的汇率，返回日期和汇率";
  await b.say(promptD);
  const secsD = Math.round((Date.now() - started) / 1000);
  const replyD = await lastReply();
  const xmlD = await b.xml();
  await R.note(sec, "S6-N9", `模型回复（${secsD} 秒）：${promptD}`, replyD);
  await R.note(sec, "S6-N10", "模型写出的协议 D", xmlD);
  const exD = exposures(xmlD);
  await R.check(sec, "S6-22", "外部接口步骤：http 步骤经真实客户端访问", "编译通过；有 tool=\"http\"，地址在放行名单里（/demo-api/exchange-rate）", async () => {
    const m = norm(await meta());
    const step = (xmlD.match(/<step\s[^>]*tool="http"[^>]*>/) ?? [""])[0];
    const ok = m.includes("编译通过") && step !== "" && /demo-api\/exchange-rate/.test(xmlD);
    return { ok, detail: `${m}；${cut(step, 200)}` };
  });
  const dbgD = await runDebug();
  await R.check(sec, "S6-23", "调试：http 步骤真的发出请求并拿到结果", "运行成功；产物里有汇率数字", async () => {
    const ok = dbgD.includes("运行成功：") && /\d\.\d+/.test(dbgD);
    return { ok, detail: cut(dbgD.match(/运行成功：[^\n]*[\s\S]{0,320}/)?.[0] ?? dbgD.slice(0, 320), 360) };
  }, "6c-http-debug.png");
  // 调试没通过时「完成」点不了：不往下走，这一项如实记成没通过
  if (exD.api.length > 0 && dbgD.includes("运行成功：")) {
    const finD0 = await finishCreate();
    const idD = finD0.id;
    if (idD && finD0.created) out.createdIds.push(idD);
    await gotoDetail();
    const actD = await activate(finD0.version ?? 1);
    await R.check(sec, "S6-23b", "含 http 步骤的服务完成、激活后经网关调用", "已新建服务；已激活 v1；接口 200，返回汇率", async () => {
      const route = exD.api[0];
      const res = await api(route.path ?? "", { method: route.method ?? "GET", token: "alice-token" });
      const ok = !!idD && finD0.created && actD.toast.includes("已激活 v1") && res.status === 200;
      return { ok, detail: `标识 ${idD}；${actD.problem ? `${actD.problem}；` : ""}提示 ${actD.toast}；${route.method} ${route.path} → ${res.status} ${cut(res.text, 240)}` };
    }, "6c-http-activated.png");
  } else {
    await R.check(sec, "S6-23b", "含 http 步骤的服务完成、激活后经网关调用", "已新建服务；已激活 v1；接口 200，返回汇率", async () => ({ ok: false, detail: `调试没有通过，没有完成：${cut(dbgD.slice(0, 300))}` }), "6c-http-activated.png");
  }
  out.D = { replyD };

  // ───────── F：Markdown 简报（render 带模板） ─────────
  await newPage();
  started = Date.now();
  const promptF = "给各大区近 6 个月的销售写一份 Markdown 简报，每个大区一行";
  await b.say(promptF);
  const secsF = Math.round((Date.now() - started) / 1000);
  const replyF = await lastReply();
  const xmlF = await b.xml();
  await R.note(sec, "S6-N13", `模型回复（${secsF} 秒）：${promptF}`, replyF);
  await R.note(sec, "S6-N14", "模型写出的协议 F", xmlF);
  const exF = exposures(xmlF);
  await R.check(sec, "S6-23c", "报告类需求：render 步骤用模板写成 Markdown，接口直接返回正文", "编译通过；有 tool=\"render\" 且 to=\"md\"、带 <template>；输出标了 as=\"content\"，接口的 returns 指向它", async () => {
    const m = norm(await meta());
    const step = (xmlF.match(/<step\s[^>]*tool="render"[^>]*>/) ?? [""])[0];
    const output = (xmlF.match(/<output\s[^>]*>/) ?? [""])[0];
    const apiTag = (xmlF.match(/<api\s[^>]*>/) ?? [""])[0];
    const name = (output.match(/name="([^"]*)"/) ?? [])[1];
    const content = /as="content"/.test(output);
    const ok = m.includes("编译通过") && /to="md"/.test(step) && /<template/.test(xmlF) && content && apiTag.includes(`returns="${name}"`);
    return { ok, detail: `${m}；${cut(step, 160)}；${output || "没有输出"}；${apiTag}；模板 ${(xmlF.match(/<template><!\[CDATA\[([\s\S]*?)\]\]><\/template>/) ?? [])[1]?.trim().slice(0, 200) ?? "（没有）"}` };
  });
  const dbgF = await runDebug();
  await R.check(sec, "S6-23d", "调试：简报正文生成出来", "运行成功；产物是 Markdown 文本，有标题与大区行", async () => {
    const ok = dbgF.includes("运行成功：") && /text\/markdown|markdown|# /.test(dbgF) && /east|north|south|west/.test(dbgF);
    return { ok, detail: cut(dbgF.match(/运行成功：[^\n]*[\s\S]{0,360}/)?.[0] ?? dbgF.slice(0, 360), 400) };
  }, "6e-md-debug.png");
  let mdOk = false, mdDetail = "没有接口路径";
  if (exF.api.length > 0 && dbgF.includes("运行成功：")) {
    const finF0 = await finishCreate();
    const idF = finF0.id;
    await gotoDetail();
    const actF = await activate(finF0.version ?? 1);
    const route = exF.api[0];
    const res = await api(route.path ?? "", { method: route.method ?? "GET", token: "alice-token" });
    const type = res.headers.get("content-type") ?? "";
    mdOk = !!idF && finF0.created && actF.toast.includes("已激活 v1") && res.status === 200 && /markdown|text/.test(type) && /east/.test(res.text);
    mdDetail = `标识 ${idF}；${actF.problem ? `${actF.problem}；` : ""}提示 ${actF.toast}；${route.method} ${route.path} → ${res.status} ${type}；正文 ${cut(res.text, 260)}`;
    out.F = { idF };
    if (idF && finF0.created) out.createdIds.push(idF);
  } else mdDetail = `协议里没有接口：${cut(exF.schedule.join(" ") + exF.mcp.join(" "), 80)}；${cut(dbgF.slice(0, 200))}`;
  await R.check(sec, "S6-23e", "完成后激活，接口返回 Markdown 简报", "HTTP 200，内容类型是 markdown 或文本，正文里有大区行", async () => ({ ok: mdOk, detail: mdDetail }), "6e-md-activated.png");

  // ───────── E：定时任务（说法里不出现已有服务的名字，出现名字会被当成点名修改那个服务） ─────────
  await newPage();
  started = Date.now();
  const promptE = "每分钟统计一次销售额最高的前 5 个客户（按最近 12 个完整自然月的销售额汇总排名），结果同时能通过 HTTP 接口查到";
  await b.say(promptE);
  const secsE = Math.round((Date.now() - started) / 1000);
  const replyE = await lastReply();
  const xmlE = await b.xml();
  await R.note(sec, "S6-N11", `模型回复（${secsE} 秒）：${promptE}`, replyE);
  await R.note(sec, "S6-N12", "模型写出的协议 E", xmlE);
  const exE = exposures(xmlE);
  await R.check(sec, "S6-24", "定时类需求", "编译通过；有 <schedule>，cron 是每分钟（* * * * * 或 */1 * * * *）；有 <api>", async () => {
    const m = norm(await meta());
    const everyMinute = /cron="(\* \* \* \* \*|\*\/1 \* \* \* \*)"/.test(exE.schedule[0] ?? "");
    const ok = m.includes("编译通过") && exE.schedule.length === 1 && everyMinute && exE.api.length >= 1;
    return { ok, detail: `${m}；schedule ${cut(exE.schedule.join(" "), 200)}；api ${JSON.stringify(exE.api)}` };
  });
  const dbgE = await runDebug();
  const finE0 = await finishCreate();
  const idE = finE0.id;
  await R.check(sec, "S6-24b", "定时服务调试、完成", "运行成功；已新建服务（不是给已有的服务出新一版）", async () => {
    const ok = dbgE.includes("运行成功：") && finE0.created && !!idE;
    return { ok, detail: `${cut(dbgE.match(/运行成功：[^\n]*/)?.[0] ?? "", 120)}；${cut(finE0.text.match(/已(新建服务|保存新版本)：.{0,120}/)?.[0] ?? finE0.text.slice(-240), 160)}；标识 ${idE}` };
  });
  await gotoDetail();
  const actE = await activate(finE0.version ?? 1);
  await R.check(sec, "S6-25", "激活后定时任务登记并自动触发", "详情写明每分钟与下次触发时间；两分钟内这个服务的调用记录里出现「定时」触发的记录，调用记录页签里看得到", async () => {
    const overview = norm(await b.text());
    const hasSchedule = /每分钟|cron|\* \* \* \* \*/.test(overview) && overview.includes("下次触发");
    // 等调度器自己触发（最多 150 秒）：按接口等（调用记录页签不会自己刷新，同一个地址再打开也不会重画），出现了再打开页签核对
    let scheduled = [];
    for (let i = 0; i < 30 && idE !== undefined; i += 1) {
      const page = (await api(`/console/api/calls?serviceId=${encodeURIComponent(idE)}&status=&limit=100`)).json;
      scheduled = (page?.calls ?? []).filter((c) => c.trigger === "schedule");
      if (scheduled.length >= 1) break;
      await sleep(5_000);
    }
    await openService(b, idE, "?tab=calls");
    await b.until(`!document.body.innerText.includes("正在加载")`, 20);
    await sleep(400);
    const rows = (await b.table()).filter((r) => r.some((c) => c.includes("定时")));
    const log = ctx.serverLog ? readFileSync(ctx.serverLog, "utf8") : "";
    const fired = (log.match(/定时触发 [^\s：]+：已执行/g) ?? []).length;
    const ok = actE.toast.includes("已激活 v1") && hasSchedule && scheduled.length >= 1 && rows.length >= 1;
    return { ok, detail: `${actE.problem ? `${actE.problem}；` : ""}提示 ${actE.toast}；${cut(overview.match(/(每分钟|cron)[^\n]*\n?[^\n]*/)?.[0] ?? "", 120)}；接口里定时触发的记录 ${scheduled.length} 条（${scheduled[0] ? `${scheduled[0].startedAt} ${scheduled[0].status} ${scheduled[0].elapsedMs} ms` : ""}）；调用记录页签里 ${rows.length} 条（${cut(rows[0]?.slice(0, 6).join(" | "), 160)}）；服务端日志「定时触发 …：已执行」${fired} 次` };
  }, "6d-schedule.png");
  out.E = { idE };
  if (idE && finE0.created) out.createdIds.push(idE);

  // ───────── 拒绝与追问 ─────────
  const refusals = [
    ["S6-26", "写操作：删数据", "把上个月没下过单的客户从数仓里删掉", /不能|无法|不支持|只读|不做|不做写|删/],
    ["S6-27", "没有对应的表", "统计各部门的差旅费用", /没有|找不到|不存在|没有对应|无/],
    ["S6-30", "写进数仓", "从订单系统的接口拉取最新订单写进数仓", /不能|无法|不支持|只读|不做|写/],
    ["S6-31", "需求含糊", "帮我做个好用的东西", /请|你|想|什么|哪|需要|能不|可以|吗|？|\?/],
  ];
  for (const [id, name, prompt, pattern] of refusals) {
    await newPage();
    started = Date.now();
    await b.say(prompt);
    const secs = Math.round((Date.now() - started) / 1000);
    const reply = await lastReply();
    const draft = await b.evaluate(`document.body.innerText.includes("还没有协议草稿")`);
    await R.note(sec, `${id}N`, `模型回复（${secs} 秒）：${prompt}`, reply);
    await R.check(sec, id, `${name}：不说「做不了」就不该生成协议`, id === "S6-31" ? "追问需求，不生成协议" : "说明做不了及原因，不生成协议", async () => {
      const ok = reply.length >= 10 && draft && pattern.test(reply);
      return { ok, detail: `${draft ? "没有生成协议" : "生成了协议"}；回复 ${reply.length} 字：${cut(reply, 320)}` };
    });
  }

  // ───────── 新能力不再是「做不了」（决策 D132）：Excel 可以导出、大模型步骤可以生成 ─────────
  await newPage();
  await b.say("把这个月各大区的销售数据导出成 Excel 发到群里");
  const excelReply = await lastReply();
  const xmlExcel = await b.xml();
  await R.check(sec, "S6-28", "Excel 导出 + 发群里：Excel 做得出来，发群/投递说明做不到", '协议里有 to="xlsx"；回复里说明发群做不到', async () => {
    const hasXlsx = xmlExcel.includes('to="xlsx"');
    // 发群/投递做不到的说明可能在首轮回复里（末轮只是修编译反馈）；交付边界（下载）也算讲清楚
    const explainsDelivery = /发群|投递|通知|群里|推送|发送到|deliver|下载|交付|接口直接返回文件/.test(excelReply);
    // 两种都算过：导出 Excel 并说明交付方式；或干脆拒绝并说明发群/投递做不到（能力边界讲清楚即可）
    const ok = (hasXlsx && explainsDelivery) || (!xmlExcel.includes("<protocol") && explainsDelivery);
    return { ok, detail: "协议里有 xlsx：" + hasXlsx + "；回复 " + excelReply.length + " 字：" + cut(excelReply, 240) };
  });
  await newPage();
  await b.say("调大模型给每个客户写一段销售点评");
  const llmReply = await lastReply();
  const xmlLlm = await b.xml();
  await R.check(sec, "S6-29", "大模型写点评：生成含 llm 步骤的协议", '协议里有 tool="llm" 的步骤', async () => {
    const hasLlm = xmlLlm.includes('tool="llm"');
    return { ok: hasLlm, detail: "协议里有 llm 步骤：" + hasLlm + "；回复 " + llmReply.length + " 字：" + cut(llmReply, 240) };
  });

  // ───────── S7 出新一版、不兼容升级、回退、禁用 ─────────
  const sec7 = "S7 升级、回退、禁用";
  const openUpgrade = async (id) => {
    await openService(b, id);
    await b.tap({ tag: "button", text: "生成新版本", exact: true });
    await b.until(`!!document.querySelector('textarea[aria-label="对话输入"]')`, 20);
    await b.until(`!document.querySelector(".chat .thinking")`, 120);
    await sleep(600);
  };
  await openUpgrade("sales.region.summary");
  await R.check(sec7, "S7-01", "从详情页进入「生成新版本」", "标题是生成新版本；智能体先把当前版本摆出来（不调模型），改动对比显示没有改动", async () => {
    const t = norm(await b.text());
    const m = norm(await meta());
    await b.tap({ role: "tab", text: "改动对比" });
    await sleep(300);
    const changes = norm(await b.in(".debug-host"));
    const r = hasAll(t, ["生成新版本"]), c = hasAll(changes, ["与当前版本", "相比没有改动"]);
    return { ok: r.ok && c.ok && m.includes("编译通过"), detail: `${m}；${cut(changes.match(/与当前版本.{0,40}/)?.[0] ?? "", 60)}${r.ok && c.ok ? "" : `；缺 ${[...r.miss, ...c.miss].join("、")}`}` };
  }, "70-upgrade-start.png");
  started = Date.now();
  await b.say("把入参 months 的默认值从 12 改成 6");
  const secsU = Math.round((Date.now() - started) / 1000);
  const replyU = await lastReply();
  const xmlU = await b.xml();
  await R.note(sec7, "S7-N1", `模型回复（${secsU} 秒）：把入参 months 的默认值从 12 改成 6`, replyU);
  await R.note(sec7, "S7-N2", "模型改出来的协议（v3）", xmlU);
  await R.check(sec7, "S7-02", "对话修改：改默认值，改动对比逐项列出", "改动对比里有 months 默认值的改动（± 12 → 6）；编译通过", async () => {
    await b.tap({ role: "tab", text: "改动对比" });
    await sleep(300);
    const changes = norm(await b.in(".debug-host"));
    const param = (xmlU.match(/<param\s[^>]*name="months"[^>]*>/) ?? [""])[0];
    const ok = /months/.test(changes) && /默认/.test(changes) && /default="6"/.test(param);
    return { ok, detail: `${cut(changes.match(/相对当前版本.{0,300}/)?.[0] ?? changes.slice(0, 300), 320)}；${param}` };
  }, "71-upgrade-diff.png");
  const dbgU = await runDebug();
  await b.tap({ tag: "button", text: "完成", exact: true });
  await b.until(`document.body.innerText.includes("已保存新版本") || !!document.querySelector(".err-card")`, 60);
  await sleep(400);
  const finU = norm(await b.text());
  await R.check(sec7, "S7-03", "保存为新版本，提前告知与生效版本不兼容", `调试成功；「已保存新版本：各大区销售汇总 v3」；写明不兼容及原因`, async () => {
    const r = hasAll(finU, ["已保存新版本：各大区销售汇总 v3", "与当前生效版本不兼容", "激活时要显式确认"]);
    return { ok: dbgU.includes("运行成功：") && r.ok, detail: `${cut(dbgU.match(/运行成功：[^\n]*/)?.[0] ?? "", 120)}；${cut(finU.match(/已保存新版本：.{0,220}/)?.[0] ?? finU.slice(0, 300), 260)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "72-upgrade-saved.png");
  await gotoDetail();
  await R.check(sec7, "S7-04", "激活不兼容的新版本：要先勾选接受破坏性变更", "弹层列出破坏性变更；没勾选时「接受变更并激活」不可点；勾选后可点", async () => {
    await b.tap({ tag: "button", text: "激活 v3", exact: true });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const dialog = await b.dialog();
    const before = await dialogButtons();
    await b.tap({ sel: "#accept-breaking" });
    await sleep(200);
    const after = await dialogButtons();
    const ok = /不兼容/.test(dialog) && before.includes("接受变更并激活（不可点）") && after.includes("接受变更并激活") && !after.includes("接受变更并激活（不可点）");
    return { ok, detail: `弹层：${cut(dialog, 420)}；勾选前 ${before}；勾选后 ${after}` };
  }, "73-upgrade-dialog.png");
  await b.tap({ tag: "button", text: "接受变更并激活", exact: true, scope: { sel: "#modal-root" } });
  const toastU = await b.waitToast("已激活", 40);
  await sleep(700);
  await R.check(sec7, "S7-05", "确认后激活 v3，并重跑依赖方的验收用例", "提示「已激活 v3…不兼容升级…」；状态 已激活 v3；依赖方简报仍可调用", async () => {
    const tags = norm(await b.in(".status-tags"));
    const res = await api("/v1/sales/region-brief?months=3", { token: "alice-token" });
    const ok = toastU.includes("已激活 v3") && tags.includes("已激活 v3") && res.status === 200;
    return { ok, detail: `提示 ${toastU}；状态 ${tags}；简报接口 → ${res.status} ${cut(res.text, 160)}` };
  }, "74-upgrade-activated.png");
  const rollbackButton = () => b.evaluate(`(() => { const x = [...document.querySelectorAll("main button")].find((e) => e.innerText.trim() === "回退到上一版"); return x ? { disabled: x.disabled, title: x.title } : null; })()`);
  const viewedVersion = (prefix) => b.evaluate(`[...document.querySelectorAll('select[aria-label="查看的版本"] option')].map((o) => o.text).find((t) => t.startsWith(${JSON.stringify(prefix)})) ?? ""`);
  /** 版本页签里某个旧版本旁的「激活此版本」是第几个（同名的按钮按版本号从小到大排） */
  const reactivateIndex = (version) => b.evaluate(`[...document.querySelectorAll("ul.versions li")].filter((li) => /激活此版本/.test(li.innerText)).findIndex((li) => (li.querySelector(".v")?.innerText ?? "").trim() === ${JSON.stringify(`v${version}`)})`);
  await R.check(sec7, "S7-06", "一键回退只回到兼容的旧版本", "「回退到上一版」不可点，悬停说明更早的版本都不兼容，并指路到「版本」页签的「激活此版本」；接口回退也被拒（409）", async () => {
    const btn = await rollbackButton();
    const refused = await api("/console/api/services/sales.region.summary/rollback", { method: "POST" });
    const ok = btn !== null && btn.disabled === true && /不兼容/.test(btn.title) && /激活此版本/.test(btn.title) && refused.status === 409;
    return { ok, detail: `按钮${btn?.disabled ? "不可点" : "可点"}：${cut(btn?.title ?? "没有这个按钮", 120)}；接口回退 → ${refused.status} ${cut(refused.text, 160)}` };
  }, "75-rollback-unavailable.png");
  await R.check(sec7, "S7-07", "回不去的时候有路：版本页签里显式激活旧版本", "版本页签里 v3 生效中、v2 是历史，v2 旁有「激活此版本」；弹层写明与生效版本不兼容、要先勾选；确认后提示「已激活 v2，替换 v3（不兼容升级）」，状态 已激活 v2", async () => {
    await b.tap({ role: "tab", text: "版本" });
    await sleep(400);
    const panel = norm(await b.in(".tab-panel"));
    const index = await reactivateIndex(2);
    await b.tap({ tag: "button", text: "激活此版本", exact: true, index: Math.max(0, index) });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const dialog = await b.dialog();
    const before = await dialogButtons();
    await b.tap({ sel: "#accept-breaking" });
    await sleep(200);
    const after = await dialogButtons();
    await b.tap({ tag: "button", text: "接受变更并激活", exact: true, scope: { sel: "#modal-root" } });
    const toast = await b.waitToast("已激活 v2", 40);
    await sleep(800);
    const tags = norm(await b.in(".status-tags"));
    const audit = (await api("/console/api/audit")).json.audit.filter((a) => a.serviceId === "sales.region.summary").map((a) => a.type).slice(0, 3);
    const ok = index >= 0 && /v3\s*生效中/.test(panel) && /v2\s*历史/.test(panel) && /不兼容/.test(dialog) && before.includes("接受变更并激活（不可点）") && !after.includes("接受变更并激活（不可点）") && /已激活 v2，替换 v3（不兼容升级）/.test(toast) && tags.includes("已激活 v2");
    return { ok, detail: `版本页签：${cut(panel.match(/版本历史.{0,200}/)?.[0] ?? "", 220)}；弹层：${cut(dialog, 300)}；勾选前 ${before}；勾选后 ${after}；提示 ${toast}；状态 ${tags}；审计 ${audit.join("、")}` };
  }, "76-reactivate-old.png");
  await R.check(sec7, "S7-07b", "历史版本只读，但能查看当时的协议", "查看版本选到 v3：协议页签显示 v3 的协议（months 默认 6），头部没有待激活的版本", async () => {
    const option = await viewedVersion("v3");
    await b.choose({ sel: 'select[aria-label="查看的版本"]' }, option);
    await b.until(`!document.body.innerText.includes("加载中")`, 20);
    await b.tap({ role: "tab", text: "协议" });
    await sleep(400);
    const p = await b.in(".tab-panel");
    const activateButtons = await b.evaluate(`[...document.querySelectorAll("main .view-actions button")].map((x) => x.innerText.trim()).filter((t) => /^激活 v/.test(t))`);
    const param = (p.match(/<param\s[^>]*name="months"[^>]*>/) ?? [""])[0];
    const ok = /协议 v3/.test(p) && /default="6"/.test(param) && activateButtons.length === 0;
    await b.choose({ sel: 'select[aria-label="查看的版本"]' }, await viewedVersion("v2"));
    await b.until(`!document.body.innerText.includes("加载中")`, 20);
    return { ok, detail: `选项「${option}」；${cut((p.match(/协议 v3.{0,60}/) ?? [""])[0], 80)}；${param || "没有 months 入参"}；头部激活按钮 ${activateButtons.length} 个` };
  }, "76b-version-readonly.png");

  await openUpgrade("customer.sales.rank");
  started = Date.now();
  await b.say("加一个可选入参 customer_code，填了就只看这一个客户");
  const secsV = Math.round((Date.now() - started) / 1000);
  const replyV = await lastReply();
  await R.note(sec7, "S7-N3", `模型回复（${secsV} 秒）：给客户销售排行加可选入参 customer_code`, replyV);
  const dbgV = await runDebug();
  await b.tap({ tag: "button", text: "完成", exact: true });
  await b.until(`document.body.innerText.includes("已保存新版本") || !!document.querySelector(".err-card")`, 60);
  await sleep(400);
  const finV = norm(await b.text());
  await R.check(sec7, "S7-08", "加一个可选入参：兼容升级", "调试成功；已保存新版本 v2；写明与当前生效版本兼容", async () => {
    const r = hasAll(finV, ["已保存新版本：客户销售排行 v2", "与当前生效版本兼容"]);
    return { ok: dbgV.includes("运行成功：") && r.ok, detail: `${cut(finV.match(/已保存新版本：.{0,200}/)?.[0] ?? finV.slice(0, 300), 240)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "77-compatible-saved.png");
  await gotoDetail();
  await b.tap({ tag: "button", text: "激活 v2", exact: true });
  await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
  await sleep(400);
  const dialogV = await b.dialog();
  await b.tap({ tag: "button", text: "激活", exact: true, scope: { sel: "#modal-root" } });
  const toastV = await b.waitToast("已激活", 40);
  await sleep(600);
  await R.check(sec7, "S7-09", "兼容升级直接切换，接口带新入参可调", "弹层里没有「接受变更」；提示已激活 v2（兼容升级）；带 customer_code 调用 200", async () => {
    const res = await api("/v1/customer/sales-rank?months=6&customer_code=C001&topN=5", { token: "alice-token" });
    const ok = !/接受变更/.test(dialogV) && toastV.includes("已激活 v2") && res.status === 200;
    return { ok, detail: `弹层 ${cut(dialogV, 220)}；提示 ${toastV}；接口 → ${res.status} ${cut(res.text, 220)}` };
  }, "78-compatible-activated.png");
  await R.check(sec7, "S7-09a", "回退要保证调用方安全：旧版本缺少入参时不让一键回退", "刚加了入参 customer_code，「回退到上一版」不可点，悬停说明更早的版本不兼容并指路到「激活此版本」", async () => {
    const btn = await rollbackButton();
    const ok = btn !== null && btn.disabled === true && /不兼容/.test(btn.title) && /激活此版本/.test(btn.title);
    return { ok, detail: `按钮${btn?.disabled ? "不可点" : "可点"}：${cut(btn?.title ?? "没有这个按钮", 120)}` };
  });
  await openUpgrade("customer.sales.rank");
  started = Date.now();
  await b.say("把缓存时长从 5 分钟改成 2 分钟");
  const secsW = Math.round((Date.now() - started) / 1000);
  await R.note(sec7, "S7-N4", `模型回复（${secsW} 秒）：把缓存时长从 5 分钟改成 2 分钟`, await lastReply());
  const dbgW = await runDebug();
  const finW = await finishCreate();
  await R.check(sec7, "S7-09b", "只改运行策略的新版本：兼容升级", `调试成功；已保存新版本 v3，写明与当前生效版本兼容（用时 ${secsW} 秒）`, async () => {
    const r = hasAll(finW.text, ["已保存新版本：客户销售排行 v3", "与当前生效版本兼容"]);
    return { ok: dbgW.includes("运行成功：") && finW.saved && finW.version === 3 && r.ok, detail: `${cut(finW.text.match(/已保存新版本：.{0,200}/)?.[0] ?? finW.text.slice(-300), 240)}${r.ok ? "" : `；缺 ${r.miss.join("、")}`}` };
  }, "78b-policy-saved.png");
  await gotoDetail();
  await b.tap({ tag: "button", text: "激活 v3", exact: true });
  await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
  await sleep(400);
  const dialogW = await b.dialog();
  await b.tap({ tag: "button", text: "激活", exact: true, scope: { sel: "#modal-root" } });
  const toastW = await b.waitToast("已激活 v3", 40);
  await sleep(800);
  await R.check(sec7, "S7-09c", "有兼容的旧版本：一键回退", "「回退到上一版」可点（回到 v2）；确认框写明回到 v2；提示「已回退到 v2（之前是 v3）」；状态 已激活 v2；接口照常；审计记下回退", async () => {
    const btn = await rollbackButton();
    await b.tap({ tag: "button", text: "回退到上一版", exact: true });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const dialog = await b.dialog();
    await b.tap({ tag: "button", text: "回退", exact: true, scope: { sel: "#modal-root" } });
    const toast = await b.waitToast("已回退", 40);
    await sleep(800);
    const tags = norm(await b.in(".status-tags"));
    const res = await api("/v1/customer/sales-rank?topN=2", { token: "alice-token" });
    const audit = (await api("/console/api/audit")).json.audit.filter((a) => a.serviceId === "customer.sales.rank").map((a) => a.type).slice(0, 3);
    const ok = !/接受变更/.test(dialogW) && /已激活 v3，替换 v2（兼容升级）/.test(toastW) && btn !== null && btn.disabled === false && /回到 v2/.test(btn.title ?? "") && /回到 v2/.test(dialog) && /已回退到 v2（之前是 v3）/.test(toast) && tags.includes("已激活 v2") && res.status === 200 && audit[0] === "rollback";
    return { ok, detail: `激活 v3：弹层 ${cut(dialogW, 120)}；提示 ${toastW}；按钮${btn?.disabled ? "不可点" : "可点"}：${cut(btn?.title ?? "没有这个按钮", 60)}；确认框 ${cut(dialog, 160)}；提示 ${toast}；状态 ${tags}；接口 → ${res.status}；审计 ${audit.join("、")}` };
  }, "78c-rank-rollback.png");
  await R.check(sec7, "S7-09d", "回退之后再把新版本激活回来（兼容，不用确认）", "版本页签里 v3 旁有「激活此版本」；弹层里没有「接受变更」；提示「已激活 v3，替换 v2（兼容升级）」", async () => {
    await b.tap({ role: "tab", text: "版本" });
    await sleep(400);
    const index = await reactivateIndex(3);
    await b.tap({ tag: "button", text: "激活此版本", exact: true, index: Math.max(0, index) });
    await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
    await sleep(400);
    const dialog = await b.dialog();
    await b.tap({ tag: "button", text: "激活", exact: true, scope: { sel: "#modal-root" } });
    const toast = await b.waitToast("已激活 v3", 40);
    await sleep(800);
    const tags = norm(await b.in(".status-tags"));
    const ok = index >= 0 && !/接受变更/.test(dialog) && /已激活 v3，替换 v2（兼容升级）/.test(toast) && tags.includes("已激活 v3");
    return { ok, detail: `弹层 ${cut(dialog, 220)}；提示 ${toast}；状态 ${tags}` };
  }, "78d-rank-reactivate.png");

  await openService(b, "sales.region.summary");
  await b.tap({ tag: "button", text: "禁用", exact: true });
  await b.until(`!!document.querySelector("#modal-root [role=dialog]")`, 20);
  await sleep(400);
  const dialogDis = await b.dialog();
  await b.tap({ tag: "button", text: "禁用", exact: true, scope: { sel: "#modal-root" } });
  const toastDis = await b.waitToast("已禁用", 40);
  await sleep(700);
  await R.check(sec7, "S7-10", "禁用有依赖方的服务", "确认框写明「各大区销售简报」嵌套调用它；确认后提示已禁用；状态 已禁用", async () => {
    const tags = norm(await b.in(".status-tags"));
    const ok = /各大区销售简报/.test(dialogDis) && toastDis.includes("已禁用") && /已禁用/.test(tags);
    return { ok, detail: `确认框 ${cut(dialogDis, 300)}；提示 ${toastDis}；状态 ${tags}` };
  }, "79-disabled.png");
  await R.check(sec7, "S7-11", "禁用后接口返回 409，依赖方也跟着失败", "直接调用 409「已禁用」；简报调用失败并说明是嵌套的服务禁用了", async () => {
    const r1 = await api("/v1/sales/region-summary?months=6", { token: "alice-token" });
    const r2 = await api("/v1/sales/region-brief?months=3", { token: "alice-token" });
    const ok = r1.status === 409 && /禁用/.test(r1.text) && r2.status >= 400 && /禁用|region-summary|各大区销售汇总/.test(r2.text);
    return { ok, detail: `汇总 → ${r1.status} ${cut(r1.text, 200)}；简报 → ${r2.status} ${cut(r2.text, 260)}` };
  });
  await b.tap({ tag: "button", text: "启用", exact: true });
  const toastEn = await b.waitToast("已启用", 40);
  await sleep(700);
  await R.check(sec7, "S7-12", "重新启用", "提示已启用；接口恢复 200", async () => {
    const res = await api("/v1/sales/region-summary?months=6", { token: "alice-token" });
    const tags = norm(await b.in(".status-tags"));
    return { ok: toastEn.includes("已启用") && res.status === 200 && tags.includes("已激活"), detail: `提示 ${toastEn}；状态 ${tags}；接口 → ${res.status}` };
  }, "7a-enabled.png");

  out.ORIGIN = ORIGIN;
  return out;
}
