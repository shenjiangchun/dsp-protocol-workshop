// cdp-lib.mjs — 驱动一个独立的无头 Edge（自己的配置目录、自己的进程），走 DevTools 协议。只结束自己启动的进程。
// Used for console screenshots, the replayable walkthrough and the acceptance run. Every call starts a fresh session:
// the demo console keeps its state in memory per session, so a whole flow has to run inside one launch().
// 操作走真实的输入事件（鼠标按下抬起、键盘输入、选文件），和人在页面上的操作走同一条路；evaluate 只用来看页面和等待。
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const EDGE = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const PROFILE = "C:/tmp/zc_build_dsp/edge_profile_tmp";
const PORT = 9333;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 没给选择器时在这些元素里按文字找。 */
const CANDIDATES = "a[href], button, input, select, textarea, label, summary, [role=tab], [role=button], [role=menuitem], [role=option], [role=radio], [role=switch], th, td, tr, li, h1, h2, h3, p, option";
/** 键名 → [Windows 虚拟键码, code] */
const KEYS = { Enter: [13, "Enter"], Escape: [27, "Escape"], Tab: [9, "Tab"], Backspace: [8, "Backspace"], Delete: [46, "Delete"], ArrowDown: [40, "ArrowDown"], ArrowUp: [38, "ArrowUp"], Space: [32, "Space"] };

/**
 * 启动无头 Edge。options.base：控制台页面的地址（默认 8791 端口的走查实例）；
 * options.width / height：视口；options.quiet：不收集控制台的报错与失败请求。
 */
export async function launch(options = {}) {
  const base = options.base ?? "http://127.0.0.1:8791/console/";
  const width = options.width ?? 1440, height = options.height ?? 900;
  rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });
  const proc = spawn(EDGE, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, `--window-size=${width},${height}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--lang=zh-CN", "about:blank"], { stdio: "ignore" });
  process.on("exit", () => { try { proc.kill(); } catch { /* already gone */ } });
  let version;
  for (let i = 0; i < 40 && version === undefined; i += 1) {
    try { version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { await sleep(250); }
  }
  if (version === undefined) { proc.kill(); throw new Error("headless Edge did not start"); }
  const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0;
  const pending = new Map();
  const events = [];
  const problems = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id !== undefined && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result); return; }
    if (!msg.method) return;
    events.push(msg);
    // 页面的异常、控制台报错、失败与 4xx/5xx 的请求都记下来，验收时当证据
    if (msg.method === "Runtime.exceptionThrown") problems.push({ kind: "exception", detail: (msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text ?? "").slice(0, 300) });
    else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") problems.push({ kind: "console", detail: `${msg.params.entry.text} ${msg.params.entry.url ?? ""}`.slice(0, 300) });
    else if (msg.method === "Network.loadingFailed" && !msg.params.canceled) problems.push({ kind: "network", detail: `failed ${msg.params.errorText}` });
    else if (msg.method === "Network.responseReceived" && msg.params.response.status >= 400) problems.push({ kind: "http", detail: `${msg.params.response.status} ${msg.params.response.url}`, status: msg.params.response.status, url: msg.params.response.url });
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  /** run a page script; returns its value */
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("page script failed: " + JSON.stringify(r.exceptionDetails.exception ?? r.exceptionDetails).slice(0, 300));
    return r.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  if (!options.quiet) await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

  /**
   * 找到元素并滚进视口，给出中心点的视口坐标。spec：{ text, exact, sel, tag, role, label, scope, index }
   * （没给 tag/role/sel 时在常见控件里按文字找，多个命中时取最里层的那个）。
   * label 按文字找它关联的输入框；scope 把范围限定在某个容器里：{ sel } 或 { text, container }
   * （先按文字找到元素，再取它外层最近的 container，比如“试调用”标题所在的 section）。
   */
  const locate = (spec) => evaluate(`(() => {
    const spec = ${JSON.stringify(spec)};
    const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const visible = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
    let pool = [...document.querySelectorAll(spec.sel || spec.tag || ${JSON.stringify(CANDIDATES)})];
    let scope = document;
    if (spec.scope) {
      // 按选择器给的范围不要求可见（比如 #modal-root 自己没有尺寸，内容才是浮层）；按文字找的范围要可见
      let scopes = [...document.querySelectorAll(spec.scope.sel || spec.scope.tag || ${JSON.stringify(CANDIDATES)})].filter((e) => (spec.scope.text === undefined ? true : norm(e.innerText).includes(spec.scope.text) && visible(e)));
      if (spec.scope.container) scopes = [...new Set(scopes.map((e) => e.closest(spec.scope.container)).filter(Boolean))];
      scope = scopes[spec.scope.index || 0];
      if (!scope) return null;
      pool = pool.filter((e) => scope.contains(e));
    }
    if (spec.label) {
      // 按 label 的文字找它关联的输入框：label 的 for 指向、把输入框包在里面，或者两个字段并排在同一个容器里（控制台的 .field）
      const lab = [...scope.querySelectorAll("label")].find((l) => norm(l.innerText).includes(spec.label));
      pool = lab ? [...lab.querySelectorAll("input, select, textarea"), ...(lab.htmlFor ? [document.getElementById(lab.htmlFor)].filter(Boolean) : []), ...(lab.parentElement ? lab.parentElement.querySelectorAll("input, select, textarea") : [])] : [];
    }
    if (spec.role) pool = pool.filter((e) => e.getAttribute("role") === spec.role || e.tagName.toLowerCase() === spec.role);
    const hit = (x) => (spec.exact ? x === spec.text : x.includes(spec.text));
    if (spec.text !== undefined) {
      pool = pool.filter((e) => { const own = norm(e.innerText) || norm(e.textContent); return hit(own) || hit(norm(e.getAttribute("aria-label") || "")) || hit(norm(e.getAttribute("placeholder") || "")) || hit(norm(e.value === undefined ? "" : String(e.value))); });
      if (!(spec.tag || spec.role || spec.sel)) pool = pool.filter((e) => !pool.some((o) => o !== e && e.contains(o)));
    }
    if (spec.visible !== false) pool = pool.filter(visible);
    const el = pool[spec.index || 0];
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, tag: el.tagName.toLowerCase(), text: (norm(el.innerText) || norm(el.getAttribute("aria-label") || "") || norm(el.value === undefined ? "" : String(el.value))).slice(0, 80), disabled: el.disabled === true || el.getAttribute("aria-disabled") === "true" };
  })()`);

  return {
    base,
    evaluate,
    send,
    locate,
    /** 页面加载以来记下的问题：异常、控制台报错、失败请求、4xx/5xx 响应 */
    problems: () => problems.slice(),
    clearProblems: () => { problems.length = 0; },
    async open(hash) {
      await send("Page.navigate", { url: hash.startsWith("http") ? hash : `${base}#/${hash}` });
      for (let i = 0; i < 40; i += 1) { if (events.some((e) => e.method === "Page.loadEventFired")) break; await sleep(250); }
      events.length = 0;
    },
    /** 整页重新加载（只改哈希不会重新加载脚本） */
    async reload() {
      await send("Page.reload");
      for (let i = 0; i < 40; i += 1) { if (events.some((e) => e.method === "Page.loadEventFired")) break; await sleep(250); }
      events.length = 0;
      await sleep(300);
    },
    /** wait until the page script returns true (250 ms polls) */
    async until(expression, limit = 60) {
      for (let i = 0; i < limit; i += 1) { if (await evaluate(expression)) return true; await sleep(250); }
      return false;
    },
    /** 等页面主体不再是“加载中” */
    async settle(limit = 40) {
      return this.until(`!document.body.innerText.includes("加载中") && !document.body.innerText.includes("正在加载")`, limit);
    },
    /** 页面上的一段文字：给 spec 就取那个元素的，不给就取整个页面 */
    async text(spec) {
      if (spec === undefined) return evaluate(`document.body.innerText`);
      const found = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(spec.sel ?? "body")}); return el ? el.innerText : ""; })()`);
      return found;
    },
    /** 某个容器的正文（按选择器）；容器不存在返回空串 */
    in(sel) { return evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.innerText : ""; })()`); },
    /** 页面里的某张表（默认主体里的第一张，at 指定第几张）的各行：每个单元格一段文字 */
    table(sel = "main table", at = 0) { return evaluate(`(() => { const t = document.querySelectorAll(${JSON.stringify(sel)})[${at}]; return t ? [...t.querySelectorAll("tr")].map((tr) => [...tr.children].map((c) => (c.innerText || "").replace(/\\s+/g, " ").trim())) : []; })()`); },
    /** 当前显示的提示条（成功 warn danger 都算） */
    toasts() { return evaluate(`[...document.querySelectorAll("#toast .toast")].map((e) => (e.innerText || "").replace(/\\s+/g, " ").trim())`); },
    /** 等一条提示出现（包含这段文字）；返回提示条的文字，超时返回空串 */
    async waitToast(fragment, limit = 20) {
      for (let i = 0; i < limit; i += 1) { const hit = (await this.toasts()).find((t) => t.includes(fragment)); if (hit) return hit; await sleep(150); }
      return "";
    },
    /** 打开的对话框里的正文；没有对话框返回空串 */
    dialog() { return evaluate(`(() => { const d = document.querySelector("#modal-root [role=dialog], #modal-root dialog, #modal-root .modal"); return d ? d.innerText : ""; })()`); },
    /** 当前地址的哈希 */
    hash: () => evaluate(`location.hash`),
    /** 真实的鼠标点击：把元素滚进视口，在中心点按下再抬起 */
    async tap(spec, options = {}) {
      const p = await locate(spec);
      if (!p) throw new Error("找不到元素：" + JSON.stringify(spec));
      await sleep(60);
      const at = { x: Math.round(p.x), y: Math.round(p.y), button: options.button ?? "left", modifiers: options.modifiers ?? 0 };
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, clickCount: 1 });
      if (options.double) {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at, clickCount: 2 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at, clickCount: 2 });
      }
      return p;
    },
    /** 真实的按键 */
    async press(key, modifiers = 0) {
      const [vk, code] = KEYS[key] ?? [];
      if (vk === undefined) throw new Error("unsupported key: " + key);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, modifiers, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    },
    /** 像人一样往输入框里打字：点进去、全选、删掉、逐字输入 */
    async fill(spec, text) {
      await this.tap(spec);
      await evaluate(`(() => { const a = document.activeElement; if (a && typeof a.select === "function") a.select(); })()`);
      await this.press("Backspace");
      if (text) await send("Input.insertText", { text });
      return evaluate(`(document.activeElement && document.activeElement.value) ?? ""`);
    },
    /**
     * 下拉框：点进去、关掉弹层，然后用方向键一格一格选到文字对应的选项（每按一次都会触发 change）。
     * 有的页面一选中就重画（比如监控页按服务筛选），下拉框被换掉、焦点回到 body：这时重新点进去接着选。
     */
    async choose(spec, optionText) {
      const read = () => evaluate(`(() => { const a = document.activeElement; if (!a || a.tagName !== "SELECT") return null; const at = [...a.options].findIndex((o) => o.text.trim() === ${JSON.stringify(optionText)}); return at < 0 ? "missing" : { at, now: a.selectedIndex, text: a.options[a.selectedIndex]?.text ?? "" }; })()`);
      const focus = async () => {
        for (let i = 0; i < 20; i += 1) {
          try { await this.tap(spec); break; } catch { await sleep(250); }
        }
        await this.press("Escape");
      };
      await focus();
      for (let i = 0; i < 40; i += 1) {
        let state = await read();
        if (state === null) {
          await focus();
          state = await read();
        }
        if (state === null) throw new Error("焦点不在下拉框上");
        if (state === "missing") throw new Error("下拉框里没有这个选项：" + optionText);
        if (state.at === state.now) return state.text;
        await this.press(state.at > state.now ? "ArrowDown" : "ArrowUp");
        await sleep(350);
      }
      throw new Error("下拉框里选不到这个选项：" + optionText);
    },
    /** 给文件输入框选文件（真实的文件选择） */
    async upload(css, files) {
      const { root } = await send("DOM.getDocument", { depth: 0 });
      const { nodeId } = await send("DOM.querySelector", { nodeId: root.nodeId, selector: css });
      if (nodeId === 0) throw new Error("找不到文件输入框：" + css);
      await send("DOM.setFileInputFiles", { files, nodeId });
    },
    /** click the first button (or tab) whose trimmed text or aria-label equals name; returns whether one was found */
    async click(name, role = "button") {
      const ok = await evaluate(`(() => { const b = [...document.querySelectorAll('[role=${role}], ${role}')].find((x) => ((x.getAttribute("aria-label") || x.innerText || "").trim() === ${JSON.stringify(name)})); if (!b) return false; b.click(); return true; })()`);
      return ok;
    },
    /** change the viewport (narrow-screen checks); width below 600 is treated as a mobile device */
    async viewport(w, h) {
      // mobile false: the layout viewport stays exactly `width`, so a page wider than the viewport shows up as overflow instead of being zoomed out
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
    },
    /** same-document navigation by hash (the console is a hash-routed single page); waits until loading is over */
    async go(hash, ready = "!document.body.innerText.includes(\"加载中\")") {
      await evaluate(`location.hash = ${JSON.stringify("#/" + hash)}`);
      await sleep(300);
      return this.until(ready, 40);
    },
    /** the conversation log, scrolled text included */
    log() { return evaluate(`[...document.querySelectorAll("[role=log]")].map((e) => e.innerText).join("\\n")`); },
    /** 等智能体的回复不再变长；返回当时的对话记录。上限放宽到 600 秒：思考模式 + 网关慢时实测 426 秒，420 秒会提前判空（验收实例按 D180 把 DSP_LLM_TIMEOUT 配成 600s）。 */
    async waitReply(limit = 600) {
      await sleep(1500);
      let last = "", stable = 0;
      for (let i = 0; i < limit; i += 1) {
        await sleep(1000);
        const now = await this.log();
        // 「正在…」的任意阶段文案（思考/编译/试运行/核对）都说明还没干完，继续等
        if (now === last && now.length > 200 && !/正在/.test(now)) stable += 1; else stable = 0;
        last = now;
        if (stable >= 2) break;
      }
      return last;
    },
    /** say something to the agent like a user would: click into the box, type, click 发送; returns the reply once it stops growing */
    async say(text) {
      await this.fill({ tag: "textarea" }, text);
      await this.tap({ role: "button", text: "发送", exact: true });
      return this.waitReply();
    },
    /** the protocol shown in the draft panel */
    xml() { return evaluate(`[...document.querySelectorAll("pre, code, textarea")].map((e) => e.innerText || e.value || "").find((t) => t.includes("<protocol")) ?? ""`); },
    async shot(file) {
      await sleep(500);
      const png = await send("Page.captureScreenshot", { format: "png" });
      const { writeFileSync, mkdirSync: mk } = await import("node:fs");
      mk(file.replace(/[\\/][^\\/]+$/, ""), { recursive: true });
      writeFileSync(file, Buffer.from(png.data, "base64"));
    },
    async close() {
      ws.close();
      proc.kill();
      await sleep(800);
      try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* profile still locked; harmless */ }
    },
  };
}
