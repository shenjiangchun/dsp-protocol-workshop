// 可重放的浏览器走查：用独立的无头 Edge（DevTools 协议）走一遍本轮新增的页面——详情页的下一次触发、相似服务提示、
// 口径指纹面板、文件入参选文件、监控 30/90 天，以及手机宽度下四个页面不横向滚动。
// 用法：先起 verify/walkthrough-server.mts（默认 8791），再 node --no-warnings verify/walkthrough-check.mjs。
// 结论写进 verify/walkthrough-report.txt，截图在 verify/shots/walk-v22/。Edge 的路径按本机安装位置写在 cdp-lib.mjs 里。
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { launch } from "./cdp-lib.mjs";

const DIR = fileURLToPath(new URL("./shots/walk-v22/", import.meta.url));
mkdirSync(DIR, { recursive: true });
const lines = [];
const record = (name, ok, note = "") => lines.push(`${ok ? "PASS" : "FAIL"}  ${name}${note ? `  — ${note}` : ""}`);
const squash = (text) => text.replace(/\s+/g, " ").trim();
const b = await launch();
try {
  await b.open("login");
  if (!(await b.until(`location.hash.startsWith("#/login")`, 20))) throw new Error("did not land on the login page: " + (await b.evaluate("location.hash")));
  await b.evaluate(`[...document.querySelectorAll("button")].find((e) => e.innerText.includes("alice"))?.click()`);
  record("登录（演示账号 alice）", await b.until(`location.hash.startsWith("#/services") && !document.body.innerText.includes("加载中")`, 40));

  // 1. 列表：新种的文件入参演示服务在
  const list = await b.evaluate(`document.querySelector("main").innerText`);
  record("服务列表：五个演示服务都在，含新加的「客户名单销售比对」", ["各大区销售汇总", "各大区销售简报", "客户销售排行", "客户联系明细", "客户名单销售比对"].every((name) => list.includes(name)));
  await b.shot(`${DIR}/01-services.png`);

  // 2. 相似服务提示：新建时说一句与已有服务几乎一样的话
  await b.go("create");
  // 走查服务配了按脚本回答的智能体替身：这一句回一份新建模式的、与已有服务相似的草稿
  await b.say("各大区近 12 个月的销售汇总和目标达成率");
  const similar = await b.until(`document.body.innerText.includes("可能已有相似的服务")`, 24);
  const similarText = await b.evaluate(`[...document.querySelectorAll("[role=status]")].map((e) => e.innerText).join(" ").slice(0, 300)`);
  record("新建页：要求与已有服务相似时提示「可能已有相似的服务」并给出链接", similar, squash(similarText));
  await b.shot(`${DIR}/02-create-similar.png`);

  // 3. 定时：详情页写明下一次触发的时刻
  await b.go("service/sales.region.brief", `!document.body.innerText.includes("加载中") && document.body.innerText.includes("下次触发")`);
  const next = await b.evaluate(`(document.body.innerText.match(/下次触发[^\\n]{0,60}/) ?? [""])[0]`);
  record("详情页（简报）：暴露里的定时写明下次触发（月-日 时:分）", /下次触发\s*\d{2}-\d{2} \d{2}:\d{2}/.test(next), squash(next));
  await b.shot(`${DIR}/03-brief-next-fire.png`);

  // 4. 口径指纹：详情页的巡检面板
  await b.go("service/sales.region.summary", `!document.body.innerText.includes("加载中") && document.body.innerText.includes("口径指纹")`);
  const caliber = await b.evaluate(`(document.body.innerText.match(/v\\d+ 的口径指纹\\s*\\S+/) ?? [""])[0]`);
  record("详情页（汇总）：口径指纹面板在，给出这一版的指纹", /口径指纹\s*[0-9a-f]{6,}/.test(caliber), squash(caliber));
  await b.shot(`${DIR}/04-summary-caliber.png`);

  // 5. 文件入参：调试页有选文件的控件，写明接受的类型
  await b.go("service/sales.customer.roster?tab=debug", `!document.body.innerText.includes("加载中") && document.querySelectorAll("main input[type=file]").length > 0`);
  const picker = await b.evaluate(`(() => { const input = document.querySelector("main input[type=file]"); return input ? { accept: input.accept, label: (input.closest("label, .row, .field, div")?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 120) } : null; })()`);
  record("详情页（名单比对）：文件入参有选文件控件，写明接受的类型", picker !== null && picker.accept.includes("text/csv"), JSON.stringify(picker));
  await b.shot(`${DIR}/05-roster-file-input.png`);

  // 6. 监控：近 30 天、近 90 天两档
  await b.go("monitor?range=30d", `!document.body.innerText.includes("加载中") && document.querySelector("main svg") !== null`);
  const m30 = await b.evaluate(`({ pressed: [...document.querySelectorAll("main button[aria-pressed=true]")].map((e) => e.innerText).join("|"), text: document.querySelector("main").innerText.replace(/\\s+/g, " ").slice(0, 260) })`);
  record("监控：近 30 天一档有图有数", m30.pressed === "近 30 天", squash(m30.text).slice(0, 200));
  await b.shot(`${DIR}/06-monitor-30d.png`);
  await b.go("monitor?range=90d", `!document.body.innerText.includes("加载中") && [...document.querySelectorAll("main button[aria-pressed=true]")].some((e) => e.innerText === "近 90 天")`);
  const m90 = await b.evaluate(`document.querySelector("main").innerText.replace(/\\s+/g, " ").slice(0, 260)`);
  const calls = (text) => Number((text.match(/调用次数\s*([\d,]+)/) ?? ["", ""])[1].replace(/,/g, ""));
  // 只有 30 天的历史：90 天一档的次数不多出走过查期间新产生的几次调用（调试、试调用都算）
  const live = calls(m90) - calls(m30.text);
  record("监控：近 90 天一档能打开；本例只有 30 天的数据，次数只多出走过查期间新产生的几次调用", Number.isFinite(live) && live >= 0 && live <= 50, `近 30 天 ${calls(m30.text)} 次 / 近 90 天 ${calls(m90)} 次`);
  await b.shot(`${DIR}/07-monitor-90d.png`);

  // 7. 窄屏：390 宽（手机）不出现整页横向滚动
  await b.viewport(390, 844);
  for (const [name, hash] of [["服务列表", "services"], ["详情页", "service/sales.region.summary"], ["监控", "monitor?range=30d"], ["新建", "create"]]) {
    await b.go(hash, `!document.body.innerText.includes("加载中") && document.querySelector("main") !== null`);
    await new Promise((r) => setTimeout(r, 600));
    const width = await b.evaluate(`({ scroll: document.documentElement.scrollWidth, view: window.innerWidth, title: (document.querySelector("main h1, main h2")?.innerText ?? "").slice(0, 30) })`);
    record(`窄屏 390：${name}没有整页横向滚动`, width.scroll <= 391 && width.view === 390, `文档宽 ${width.scroll} / 视口 ${width.view}，「${width.title}」`);
    await b.shot(`${DIR}/08-narrow-${["services", "detail", "monitor", "create"][["服务列表", "详情页", "监控", "新建"].indexOf(name)]}.png`);
  }
  await b.viewport(1440, 900);
} catch (err) {
  record("走查中途出错", false, String(err && err.message));
} finally {
  await b.close();
}
const report = [...lines, "", `合计 ${lines.length} 项，通过 ${lines.filter((line) => line.startsWith("PASS")).length} 项`].join("\n");
writeFileSync(new URL("./walkthrough-report.txt", import.meta.url), report + "\n");
console.log(report);
