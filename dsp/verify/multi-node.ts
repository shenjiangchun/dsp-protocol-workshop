/**
 * 多节点验证：两个真的进程共用一个 MySQL，定时任务到点只执行一次；一个节点禁用服务，另一个节点撤掉任务。
 *
 * 用法：DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/db node --no-warnings verify/multi-node.ts
 * 会清掉这个库里 DSP 的五张表（演示库专用），再启动两个本机实例（127.0.0.1:18787 与 18788），跑完自动停掉。
 * 每项结论追加到 verify/multi-node-results.jsonl。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createCompiler } from "../src/adapters/compiler.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { OWNER } from "../src/adapters/console/seed.ts";
import { consoleEnv } from "../src/adapters/console/demodata.ts";
import { createMySqlStores } from "../src/platform/mysql/index.ts";

const url = process.env.DSP_MYSQL_URL;
if (url === undefined || url === "") {
  console.error("需要 DSP_MYSQL_URL（指向一个可以清空的演示库）");
  process.exit(2);
}
const PORTS = [18787, 18788] as const;
const SERVICE = "cron.minute";
const MINUTE = 60_000;
const OUT = new URL("./multi-node-results.jsonl", import.meta.url);

interface Result {
  name: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];
function record(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  appendFileSync(OUT, `${JSON.stringify({ at: new Date().toISOString(), name, ok, detail })}\n`);
  console.log(`${ok ? "✔" : "✘"} ${name}${detail === "" ? "" : `  — ${detail}`}`);
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 接口的应答：json 直接按 any 读，验证脚本不逐层收窄。 */
type Reply = { status: number; json: any; cookie?: string };

async function call(port: number, method: string, path: string, body?: unknown, cookie = ""): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (cookie !== "") headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, json, cookie: setCookie === null ? undefined : (setCookie.split(";")[0] ?? "") };
}

async function login(port: number): Promise<string> {
  const res = await call(port, "POST", "/console/api/login", { userId: "alice" });
  if (res.cookie === undefined) throw new Error(`登录失败：HTTP ${res.status}`);
  return res.cookie;
}

/** 起一个实例，等到它打印出页面地址为止。 */
function startNode(port: number): { child: ChildProcess; log: string[]; ready: Promise<void> } {
  const log: string[] = [];
  const child = spawn(process.execPath, ["--no-warnings", "src/adapters/start.ts", String(port)], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, DSP_MYSQL_URL: url },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const take = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim() !== "") log.push(line);
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`端口 ${port} 的实例 30 秒内没有就绪`)), 30_000);
    const check = (): void => {
      if (log.some((line) => line.includes("页面："))) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on("data", () => check());
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`端口 ${port} 的实例提前退出了（代码 ${code}）：\n${log.join("\n")}`));
    });
  });
  return { child, log, ready };
}

function stop(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("exit", () => resolve());
    child.kill();
  });
}

const nodes: ChildProcess[] = [];
let failed = false;
try {
  // ── 准备：清库，种演示数据，再放一个每分钟触发、立刻激活的服务 ──
  const compiler = createCompiler(consoleEnv());
  const stores = await createMySqlStores({ url, compile: (xml) => compiler.compile(xml) });
  for (const table of Object.values(stores.tables)) await stores.db.query(`DELETE FROM ${table}`);
  await stores.close();
  const state = await createConsoleState({ mysql: { url }, history: false });
  const source = readFileSync(new URL("../test/fixtures/protocols/01-json-api.dsp.xml", import.meta.url), "utf8");
  const xml = source.replace('id="sales.region.summary"', `id="${SERVICE}"`).replace(/<expose>[\s\S]*<\/expose>/, `<expose><schedule cron="* * * * *" tz="UTC"/></expose>`);
  const saved = await state.runtime.save({ xml, actor: OWNER });
  if (saved.issues.length > 0) throw new Error(`准备用的协议没有编译通过：${saved.issues.map((issue) => issue.message).join("；")}`);
  await state.runtime.activate(saved.serviceId, saved.version, OWNER);
  await state.platform.close();
  record("准备：库里有一个每分钟触发的生效服务", true, SERVICE);

  // ── 起两个节点 ──
  const a = startNode(PORTS[0]);
  nodes.push(a.child);
  await a.ready;
  const b = startNode(PORTS[1]);
  nodes.push(b.child);
  await b.ready;
  record("两个节点各自启动成功，库里已有服务所以不再种演示数据", true, a.log.filter((line) => line.includes("已登记")).join(" / ") + " | " + b.log.filter((line) => line.includes("已登记")).join(" / "));
  record("两个节点都登记了这个定时任务", a.log.some((line) => /已登记 2 个任务/.test(line)) && b.log.some((line) => /已登记 2 个任务/.test(line)));

  const cookieA = await login(PORTS[0]);
  const cookieB = await login(PORTS[1]);
  const startedAt = Date.now();

  // ── 等两个整分钟过去（从现在起后面的第 2 个整分钟再多等 4 秒）──
  const boundaries = 2;
  const target = (Math.floor(startedAt / MINUTE) + boundaries) * MINUTE + 4000;
  await sleep(target - Date.now());
  const calls = await call(PORTS[0], "GET", `/console/api/calls?serviceId=${SERVICE}&limit=50`, undefined, cookieA);
  const scheduleCalls: Array<{ trigger: string; startedAt: string; status: string }> = (calls.json.calls ?? []).filter((row: { trigger?: string; startedAt?: string }) => row.trigger === "schedule" && Date.parse(row.startedAt ?? "") >= startedAt);
  const firedTotal = [...a.log, ...b.log].filter((line) => line.includes("已执行")).length;
  const takenTotal = [...a.log, ...b.log].filter((line) => line.includes("别的节点已经执行了这一次")).length;
  record(`${boundaries} 个整分钟过去，调用记录里恰好有 ${boundaries} 条定时触发`, scheduleCalls.length === boundaries, `实际 ${scheduleCalls.length} 条，状态 ${scheduleCalls.map((row) => row.status).join(",")}`);
  record("两个节点日志里「已执行」恰好出现同样多次，另一次都是「别的节点已经执行了」", firedTotal === boundaries && takenTotal === boundaries, `已执行 ${firedTotal}，跳过 ${takenTotal}`);

  // ── 节点 B 禁用，节点 A 应该在对账之后撤掉任务 ──
  const disabled = await call(PORTS[1], "POST", `/console/api/services/${SERVICE}/disable`, {}, cookieB);
  record("在节点 B 上禁用服务", disabled.status === 200 && disabled.json.ok === true, `HTTP ${disabled.status}`);
  await sleep(12_000);
  const seenOnA = await call(PORTS[0], "GET", `/console/api/services/${SERVICE}`, undefined, cookieA);
  record("节点 A 读到节点 B 做的禁用（读缓存有效期之后）", seenOnA.json?.service?.enabled === false, `enabled=${String(seenOnA.json?.service?.enabled)}`);
  const leases = await createMySqlStores({ url, compile: (xml) => compiler.compile(xml) });
  const before = Number((await leases.db.query(`SELECT COUNT(*) AS n FROM ${leases.tables.lease}`)).rows[0]?.n ?? -1);
  await leases.close();
  const next = (Math.floor(Date.now() / MINUTE) + 2) * MINUTE + 4000;
  await sleep(next - Date.now());
  const after = await createMySqlStores({ url, compile: (xml) => compiler.compile(xml) });
  const afterCount = Number((await after.db.query(`SELECT COUNT(*) AS n FROM ${after.tables.lease}`)).rows[0]?.n ?? -2);
  await after.close();
  record("禁用之后又过了一个整分钟：没有新的触发（租约表行数不变）", before === afterCount && before === boundaries, `禁用前 ${before} 行，之后 ${afterCount} 行`);
} catch (err) {
  failed = true;
  record("多节点验证跑完了", false, err instanceof Error ? err.message : String(err));
} finally {
  for (const child of nodes) await stop(child);
}

const passed = results.filter((item) => item.ok).length;
console.log(`\n多节点验证：${passed}/${results.length} 项通过${failed ? "（中途中断）" : ""}`);
process.exit(passed === results.length ? 0 : 1);
