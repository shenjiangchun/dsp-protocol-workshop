// 模型版智能体走查用的辅助函数库，由 lib.mjs 派生：默认连 8791 端口的实例（可用环境变量 DSP_VERIFY_BASE 改），证据写到 model-results.jsonl 与 shots/model/。
// 浏览器验证的辅助函数：每次调用都是新的 JS 内核，这里只放不依赖会话的工具。
// 截图存到 dsp/verify/shots/，每一步的结论追加到 dsp/verify/results.jsonl。
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BASE = process.env.DSP_VERIFY_BASE ?? "http://127.0.0.1:8791";
export const DIR = fileURLToPath(new URL(".", import.meta.url));

/** 每次调用都要跑的启动代码：返回 iab 浏览器与本站的标签页。 */
export async function boot(agent, nodeRepl, hash) {
  const browser = await agent.browsers.get("iab");
  // 先看已有的受控标签页，复用本站的那一个
  const tabs = await browser.tabs.list();
  const mine = tabs.find((info) => (info.url ?? "").startsWith(BASE));
  let tab;
  if (mine === undefined) {
    tab = await browser.tabs.new();
    await tab.goto(`${BASE}/console/${hash}`);
  } else {
    tab = await browser.tabs.get(mine.id);
    const target = `${BASE}/console/${hash}`;
    if ((await tab.url()) !== target) {
      await tab.goto(target);
      await tab.playwright.waitForLoadState({ state: "domcontentloaded" });
    }
  }
  await tab.setViewportSize({ width: 1440, height: 900 });
  await settle(tab);
  return { browser, tab };
}

export function log(step, ok, detail = "") {
  appendFileSync(`${DIR}/model-results.jsonl`, `${JSON.stringify({ at: new Date().toISOString(), step, ok, detail })}\n`);
}

/** 等页面主体不再是“加载中”。 */
export async function settle(tab) {
  await tab.playwright.getByText("加载中…").waitFor({ state: "hidden", timeoutMs: 3000 }).catch(() => undefined);
  await tab.playwright.getByText("正在加载…").waitFor({ state: "hidden", timeoutMs: 3000 }).catch(() => undefined);
}

/** 点一个定位器；浏览器的点击等待超时就在页面里直接触发 click。 */
export async function click(tab, locator) {
  const count = await locator.count();
  if (count !== 1) throw new Error(`locator count ${count}`);
  try {
    await locator.click({ timeoutMs: 2500 });
  } catch (err) {
    await locator.evaluate((el) => el.click());
  }
}

/** 在页面里改哈希路由（单页应用内跳转，不重新加载）。 */
export async function goHash(tab, hash) {
  await tab.playwright.evaluate((next) => { window.location.hash = next; }, hash);
  await tab.playwright.waitForTimeout(150);
  await settle(tab);
}

/** 截图：存盘并返回字节；调用方用 nodeRepl.emitImage 发出来。 */
export async function shot(tab, name) {
  // 内置浏览器的截图面偶尔准备不好（3 秒超时），间隔后重试，最多 4 次
  let png;
  for (let attempt = 1; ; attempt++) {
    try {
      png = await tab.screenshot();
      break;
    } catch (err) {
      if (attempt >= 4) throw err;
      await tab.playwright.waitForTimeout(1500);
    }
  }
  mkdirSync(`${DIR}/shots/model`, { recursive: true });
  writeFileSync(`${DIR}/shots/model/${name}.png`, png);
  return png;
}

/** 页面里的一段文本（按选择器取第一个匹配）。 */
export async function textOf(tab, selector) {
  const locator = tab.playwright.locator(selector);
  const count = await locator.count();
  if (count === 0) return "";
  return (await locator.first().innerText()) ?? "";
}

/** 当前地址的哈希。 */
export async function hashOf(tab) {
  return (await tab.url())?.split("#")[1] ?? "";
}

/** 页面上是否有某段文字。 */
export async function hasText(tab, text) {
  return (await tab.playwright.getByText(text).count()) > 0;
}

/** 等某段文字出现（最多 3 秒）。 */
export async function waitText(tab, text) {
  await tab.playwright.getByText(text).first().waitFor({ state: "visible", timeoutMs: 3000 });
}

export function ensure(condition, message) {
  if (!condition) throw new Error(message);
}
