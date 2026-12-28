// acceptance-lib.mjs — 验收走查的记录与辅助。每一步的操作、预期、实际、结论逐条落盘，截图进 shots/acceptance/。
// 配合 acceptance.mjs（页面走查）与 acceptance-agent.mjs（真实模型的对话流程）使用。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sleep } from "./cdp-lib.mjs";

export const HERE = fileURLToPath(new URL(".", import.meta.url));
export const SHOTS = `${HERE}shots/acceptance/`;
export const RESULTS = `${HERE}acceptance-results.jsonl`;
export const norm = (text) => (text || "").replace(/\s+/g, " ").trim();
export const cut = (text, max = 300) => norm(text).slice(0, max);

/**
 * 记录器。check(section, id, name, expected, fn, shot)：fn 返回 { ok, detail } 或抛错；
 * 没过自动截一张 <id>.fail.png，过了截 shot 指定的文件。
 * merge 为真时不清空结果文件：编号相同的条目原地替换，其余保留（整轮连跑之后单独补跑某几节用）。
 */
export function recorder(file = RESULTS, { merge = false } = {}) {
  mkdirSync(SHOTS, { recursive: true });
  const rows = merge && existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim() !== "").map((line) => JSON.parse(line)) : [];
  const flush = () => writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  if (!merge) flush();
  let browser;
  const shotOf = async (name) => { if (browser !== undefined && name) await browser.shot(`${SHOTS}${name}`); };
  const put = (row) => {
    const at = rows.findIndex((item) => item.id === row.id);
    if (at >= 0) rows[at] = row;
    else rows.push(row);
    flush();
  };
  return {
    attach(page) { browser = page; },
    rows,
    async check(section, id, name, expected, fn, shot) {
      const startedAt = Date.now();
      let verdict = "FAIL", actual = "";
      try {
        const out = await fn();
        if (out !== null && typeof out === "object" && "ok" in out) {
          verdict = out.ok ? "PASS" : "FAIL";
          actual = String(out.detail ?? "");
        } else {
          verdict = "PASS";
          actual = String(out ?? "");
        }
      } catch (err) {
        verdict = "ERROR";
        actual = String(err?.message ?? err);
      }
      const row = { section, id, name, expected, verdict, actual, ms: Date.now() - startedAt, at: new Date().toISOString() };
      if (verdict !== "PASS") row.shot = `${id}.fail.png`;
      else if (shot) row.shot = shot;
      put(row);
      console.log(`[${verdict}] ${id} ${name}${verdict === "PASS" ? `  (${row.ms} ms)` : `\n      预期：${expected}\n      实际：${cut(actual, 600)}`}`);
      if (row.shot) await shotOf(row.shot);
      return verdict === "PASS";
    },
    /** 只记录不断言（把真实回复、生成出来的协议原文留作证据） */
    note(section, id, name, detail) {
      put({ section, id, name, verdict: "NOTE", expected: "", actual: String(detail), at: new Date().toISOString() });
      console.log(`[NOTE] ${id} ${name}：${cut(detail, 400)}`);
    },
    /** 汇总：各节通过/失败/错误数 */
    tally() {
      const out = {};
      for (const row of rows) {
        const cell = (out[row.section] ??= { PASS: 0, FAIL: 0, ERROR: 0, NOTE: 0 });
        cell[row.verdict] += 1;
      }
      return out;
    },
  };
}

/** 直接调接口（Node 的 fetch，不经页面）。默认带 alice 的令牌；token 传空串表示未登录。body 是对象时按 JSON 发，是 Buffer 或字符串时原样发。 */
export function makeApi(origin) {
  return async (path, { method = "GET", token = "alice-token", body, headers = {} } = {}) => {
    const init = { method, headers: { ...headers } };
    if (typeof body === "string" || body instanceof Uint8Array) init.body = body;
    else if (body !== undefined) {
      init.headers["content-type"] ??= "application/json";
      init.body = JSON.stringify(body);
    }
    if (token) init.headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${origin}${path}`, init);
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { /* 不是 JSON */ }
    return { status: res.status, headers: res.headers, text, json, url: res.url };
  };
}

/** MCP 的 JSON-RPC：应答可能是 JSON 也可能是 SSE（data: 行），rpc 里放解析出来的那一份 */
export function makeMcp(api) {
  return async (body, token = "alice-token", headers = {}) => {
    const r = await api("/mcp", { method: "POST", token, body, headers: { accept: "application/json, text/event-stream", ...headers } });
    let rpc = r.json;
    if (rpc === undefined) {
      for (const line of r.text.split(/\r?\n/).reverse()) {
        if (!line.startsWith("data:")) continue;
        try { rpc = JSON.parse(line.slice(5).trim()); break; } catch { /* 不是 JSON 的行 */ }
      }
    }
    return { ...r, rpc };
  };
}

/** 以某个演示账号的身份进入页面：已是这个人就不动；否则点「切换账号」（没登录时直接在登录页）再点账号卡。 */
export async function loginAs(b, name, landHash = "services") {
  // 浏览器还没打开控制台（刚启动时是空白页）就先打开登录页
  if (!(await b.evaluate("location.href")).startsWith(b.base)) await b.open("login");
  await b.settle();
  const me = norm(await b.in("#me"));
  if (me.includes(name) && me.includes("切换账号")) {
    await b.go(landHash);
    return "already";
  }
  if (me.includes("切换账号")) await b.tap({ tag: "button", text: "切换账号" });
  else if (!(await b.hash()).startsWith("#/login")) await b.go("login");
  await b.until(`document.body.innerText.includes("登录协议工坊")`, 20);
  await b.tap({ text: name });
  await b.until(`location.hash.startsWith("#/${landHash}") && !document.body.innerText.includes("加载中")`, 40);
  return "switched";
}

/** 进某个服务的详情页并等到画完 */
export async function openService(b, id, extra = "") {
  await b.go(`service/${id}${extra}`, `!document.body.innerText.includes("加载中") && !!document.querySelector("main h1")`);
  await sleep(300);
}

/** 一段文字里是否包含所有片段；返回缺的 */
export function hasAll(text, parts) {
  const miss = parts.filter((part) => !text.includes(part));
  return { ok: miss.length === 0, miss };
}

/** 列表里同一行的文字（服务列表、调用记录等按表取） */
export const rowText = (row, max = 400) => cut((row ?? []).join(" | "), max);
