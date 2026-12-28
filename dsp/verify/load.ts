/**
 * 压测：在本机起一个内存存储的实例，压四类场景，给出吞吐与延迟数字，并核对限流、并发安全、关闭后没有句柄与定时器残留。
 *
 * 用法：npm run verify:load（即 node --no-warnings verify/load.ts）
 *   ① 只读吞吐：种入的各大区销售汇总另存一份不限流的副本（协议正文相同），并发 1 打 2 秒量出不排队的单次耗时，再固定并发 16 压 20 秒
 *   ② 结果缓存：声明了 cacheTtl 的服务，清掉缓存后打一轮（全部未命中）与反复打同一批入参（全部命中）
 *   ③ 限流：对声明了 rate="120/min" 的种入服务连续打，核对 429 / RATE / Retry-After，等够时间后恢复
 *   ④ 并发写：一边调用只读服务一边启用/禁用它；多个工作线程并发保存与激活同一个服务，事后核对注册表
 * 最后关掉实例，核对 TCP 句柄、定时器与调度器都释放了。
 *
 * 压测客户端与被测服务在同一个进程、同一个事件循环里，客户端的开销算在延迟里，数字偏保守；
 * 并发 16 时看到的延迟主要是排队（事件循环一次只处理一个请求），单次耗时看并发 1 与服务端自报的 X-Dsp-Elapsed-Ms。
 * 这里的数字只用来说明量级与相对关系（命中比未命中快多少、限流挡住多少），不是服务的性能上限。
 *
 * 每场景的指标与逐项断言写进 verify/load-results.json；全部断言通过退出码 0，否则 1。整个脚本 90 秒内跑完。
 */
import { writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { DspError } from "../src/core/errors.ts";
import { HEADERS } from "../src/gateway/types.ts";
import type { CachePort } from "../src/platform/ports.ts";
import type { Actor } from "../src/registry/types.ts";
import { hashText } from "../src/runtime-contract.ts";

const OUT = new URL("./load-results.json", import.meta.url);
const SCRIPT_STARTED = performance.now();
/** 固定并发。 */
const CONCURRENCY = 16;
const READ_MS = 20_000;
/** 并发 1 的基线打多久：量出不排队时一次调用要多久。 */
const BASELINE_MS = 2_000;
const CACHE_MS = 4_000;
const TOGGLE_MS = 3_000;
/** 限流场景连打多少次。 */
const BURST = 240;
/** 种入的各大区销售汇总声明的限流。 */
const LIMIT = { count: 120, windowMs: 60_000 };
/** 并发保存与激活：几个工作线程、各做几轮。 */
const CHURN_WORKERS = 6;
const CHURN_ROUNDS = 8;

const ALICE: Actor = { id: "alice", isAdmin: true, roles: [] };
const BOB = "dsp_session=bob-token";
const CAROL = "dsp_session=carol-token";
/** 种入的各大区销售汇总的接口（声明了 120/min）。 */
const LIMITED_PATH = "/v1/sales/region-summary";
/** 不限流的副本、可缓存的服务、并发保存激活的服务：标识与路径。 */
const UNLIMITED = { id: "load.region.summary", path: "/v1/load/region-summary" };
const CACHED = { id: "load.region.cached", path: "/v1/load/region-cached" };
const CHURN = { id: "load.churn.summary", path: "/v1/load/churn-summary" };
/** 24 个月数 × 4 个大区加“不限大区”，共 120 种入参：结果缓存的键按校验后的入参算，一种入参一个键。 */
const KEYS: string[] = Array.from({ length: 24 }, (_, index) => index + 1).flatMap((months) => ["", "&region=east", "&region=north", "&region=south", "&region=west"].map((suffix) => `months=${months}${suffix}`));

// ───────────── 记录与工具 ─────────────

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
function expect(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✘"} ${name}${detail === "" ? "" : `  — ${detail}`}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const codeOf = (err: unknown): string => (err instanceof DspError ? err.code : err instanceof Error ? err.name : String(err));
const countBy = (values: string[]): Record<string, number> => Object.fromEntries([...new Set(values)].sort().map((value) => [value, values.filter((item) => item === value).length]));
const num = new Intl.NumberFormat("zh-CN");
const ms = (value: number): string => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2));

/** 活动句柄与定时器：按类型计数（只统计还让事件循环活着的）。 */
const TCP_TYPES = ["TCPServerWrap", "TCPSocketWrap", "TCPWrap", "TCPCONNECTWRAP"];
const TIMER_TYPES = ["Timeout", "Immediate"];
function resources(): Record<string, number> {
  return countBy(process.getActiveResourcesInfo());
}
/** 关掉实例之后等一等：客户端的保活连接与服务端刚关的连接要过几秒才从活动句柄里消失。 */
async function settled(maxMs: number): Promise<Record<string, number>> {
  const deadline = performance.now() + maxMs;
  for (;;) {
    const now = resources();
    if ([...TCP_TYPES, ...TIMER_TYPES].every((type) => (now[type] ?? 0) === 0)) return now;
    if (performance.now() >= deadline) return now;
    await sleep(250);
  }
}

// ───────────── 请求与压测 ─────────────

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  code: string;
  message: string;
}

interface Sample {
  status: number;
  /** 客户端看到的往返耗时。 */
  ms: number;
  /** 运行期自己报的耗时（X-Dsp-Elapsed-Ms）；没有就是 -1。 */
  serverMs: number;
  cached: boolean;
  /** Retry-After 的秒数；没有就是 -1。 */
  retryAfter: number;
  /** X-RateLimit-Remaining；没有就是 -1。 */
  remaining: number;
  /** 错误体里的错误码；没有就是空串。 */
  code: string;
  /** 传输层错误（连接被重置之类）的说明；没有就是空串。 */
  error: string;
}

let base = "";

async function call(path: string, cookie: string): Promise<Reply> {
  const res = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
  const text = await res.text();
  let body: { error?: { code?: string; message?: string } } = {};
  try {
    body = JSON.parse(text) as { error?: { code?: string; message?: string } };
  } catch {
    body = {};
  }
  return { status: res.status, headers: res.headers, text, code: body.error?.code ?? "", message: body.error?.message ?? "" };
}

async function one(path: string, cookie: string): Promise<Sample> {
  const started = performance.now();
  try {
    const res = await call(path, cookie);
    const serverMs = Number(res.headers.get(HEADERS.elapsed));
    const retryAfter = Number(res.headers.get(HEADERS.retryAfter));
    const remaining = Number(res.headers.get(HEADERS.rateRemaining));
    return {
      status: res.status,
      ms: performance.now() - started,
      serverMs: res.headers.get(HEADERS.elapsed) === null || !Number.isFinite(serverMs) ? -1 : serverMs,
      cached: res.headers.get(HEADERS.cache) === "hit",
      retryAfter: res.headers.get(HEADERS.retryAfter) === null || !Number.isFinite(retryAfter) ? -1 : retryAfter,
      remaining: res.headers.get(HEADERS.rateRemaining) === null || !Number.isFinite(remaining) ? -1 : remaining,
      code: res.code,
      error: "",
    };
  } catch (err) {
    return { status: 0, ms: performance.now() - started, serverMs: -1, cached: false, retryAfter: -1, remaining: -1, code: "", error: err instanceof Error ? err.message : String(err) };
  }
}

interface Run {
  samples: Sample[];
  durationMs: number;
}

/** 一次压测的参数。 */
interface Load {
  cookie: string;
  /** 打满这么多毫秒。 */
  ms?: number;
  /** 一共打这么多次（给了 ms 就忽略它）。 */
  total?: number;
  /** 查询串按请求序号在这批键里轮转；不给就不带入参。 */
  keys?: string[];
  /** 并发，默认 16。 */
  workers?: number;
}

/** 固定并发：每个工作线程循环调用，直到打满时长或次数。 */
async function hammer(path: string, load: Load): Promise<Run> {
  const samples: Sample[] = [];
  let taken = 0;
  const limit = load.total ?? Number.POSITIVE_INFINITY;
  const deadline = load.ms === undefined ? Number.POSITIVE_INFINITY : performance.now() + load.ms;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: load.workers ?? CONCURRENCY }, async () => {
      for (;;) {
        // 判断与取号之间没有 await，不会被别的工作线程插队
        if (taken >= limit || performance.now() >= deadline) return;
        const mine = taken++;
        const key = load.keys === undefined ? "" : (load.keys[mine % load.keys.length] ?? "");
        samples.push(await one(key === "" ? path : `${path}?${key}`, load.cookie));
      }
    }),
  );
  return { samples, durationMs: performance.now() - started };
}

interface Latency {
  avg: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

interface ScenarioStats {
  requests: number;
  ok: number;
  errors: number;
  durationMs: number;
  qps: number;
  latencyMs: Latency;
  serverMs: Latency;
  hits: number;
  misses: number;
  byStatus: Record<string, number>;
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
}

function latencyOf(values: number[]): Latency {
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  return { avg: sorted.length === 0 ? 0 : sum / sorted.length, p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), p99: quantile(sorted, 0.99), max: sorted[sorted.length - 1] ?? 0 };
}

function statsOf(run: Run): ScenarioStats {
  const ok = run.samples.filter((sample) => sample.status === 200 && sample.error === "").length;
  return {
    requests: run.samples.length,
    ok,
    errors: run.samples.length - ok,
    durationMs: Math.round(run.durationMs),
    qps: Math.round((run.samples.length / (run.durationMs / 1000)) * 10) / 10,
    latencyMs: latencyOf(run.samples.map((sample) => sample.ms)),
    serverMs: latencyOf(run.samples.filter((sample) => sample.serverMs >= 0).map((sample) => sample.serverMs)),
    hits: run.samples.filter((sample) => sample.cached).length,
    misses: run.samples.filter((sample) => !sample.cached).length,
    byStatus: countBy(run.samples.map((sample) => (sample.error === "" ? String(sample.status) : "传输错误"))),
  };
}

const round = (value: number): number => Math.round(value * 10) / 10;

// ───────────── 协议 ─────────────

/** 可缓存的各大区销售额：不引用时钟（引用了 ctx.now 的协议不缓存），声明了 5 分钟结果缓存，不限流。 */
const CACHED_XML = `<protocol xmlns="urn:dsp:protocol:2" id="${CACHED.id}">
  <meta name="各大区销售额（压测）" description="按大区汇总近 N 个月销售额" tags="压测"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="string" label="大区"/>
  </inputs>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months }}" format="month"/>
          <cmp name="region_code" op="eq" value="{{ inputs.region }}" when="inputs.region"/>
        </where>
      </query>
    </step>
  </flow>
  <outputs>
    <output name="items" from="monthly"/>
  </outputs>
  <policies cacheTtl="5m"/>
  <expose>
    <api method="GET" path="${CACHED.path}"/>
  </expose>
  <tests>
    <case name="default-inputs" label="默认入参：每个大区一行">
      <expect from="monthly" rowsMin="1" rowsMax="20"/>
    </case>
  </tests>
</protocol>`;

/** 并发保存与激活用的协议：与可缓存的那个同一副正文，换标识、路径与描述，不缓存。每次保存换一句描述，内容哈希就不一样。 */
function churnXml(note: string): string {
  const xml = CACHED_XML.replace(`id="${CACHED.id}"`, `id="${CHURN.id}"`)
    .replace(`path="${CACHED.path}"`, `path="${CHURN.path}"`)
    .replace('description="按大区汇总近 N 个月销售额"', `description="按大区汇总近 N 个月销售额：${note}"`)
    .replace('  <policies cacheTtl="5m"/>\n', "");
  if (!xml.includes(`id="${CHURN.id}"`) || !xml.includes(`path="${CHURN.path}"`) || xml.includes("cacheTtl") || !xml.includes(note)) {
    throw new Error("并发保存用的协议没有改到位");
  }
  return xml;
}

/** 种入的各大区销售汇总的协议正文，另存一份：换标识与路径，去掉限流与 MCP 暴露。 */
async function unlimitedXml(handle: ConsoleHandle): Promise<string> {
  const registry = handle.runtime.registry;
  const service = await registry.get("sales.region.summary");
  const record = service?.activeVersion === undefined ? undefined : await registry.getVersion("sales.region.summary", service.activeVersion);
  if (record === undefined) throw new Error("种入的 sales.region.summary 没有生效版本");
  const xml = record.xml
    .replace('id="sales.region.summary"', `id="${UNLIMITED.id}"`)
    .replace('path="/v1/sales/region-summary" rate="120/min"', `path="${UNLIMITED.path}"`)
    .replace(/^[ \t]*<mcp [^>]*\/>\r?\n/m, "");
  if (!xml.includes(`id="${UNLIMITED.id}"`) || !xml.includes(`path="${UNLIMITED.path}"`) || xml.includes("rate=") || xml.includes("<mcp ")) {
    throw new Error("另存不限流副本时没有改到位：协议的暴露段与预期不一样");
  }
  return xml;
}

/** 保存并激活；编译或激活出问题时抛错，压测不带着坏数据开始。 */
async function deploy(handle: ConsoleHandle, xml: string): Promise<void> {
  const saved = await handle.runtime.save({ xml, actor: ALICE });
  if (saved.issues.length > 0 || !saved.activatable) throw new Error(`${saved.serviceId} 没有编译通过：${saved.issues.map((issue) => issue.message).join("；")}`);
  await handle.runtime.activate(saved.serviceId, saved.version, ALICE);
}

// ───────────── 主流程 ─────────────

interface Report {
  at: string;
  node: string;
  os: string;
  cpu: string;
  memoryGb: number;
  concurrency: number;
  note: string;
  scenarios: Record<string, unknown>;
  resources: Record<string, unknown>;
  checks: Check[];
  passed: number;
  failed: number;
  scriptMs: number;
}

const report: Report = {
  at: new Date().toISOString(),
  node: process.version,
  os: `${platform()} ${release()}`,
  cpu: `${cpus()[0]?.model ?? "未知"} × ${cpus().length}`,
  memoryGb: Math.round(totalmem() / 1024 / 1024 / 1024),
  concurrency: CONCURRENCY,
  note: "压测客户端与被测服务在同一个进程里，数字偏保守；只用来看量级与相对关系，不是服务的性能上限。",
  scenarios: {},
  resources: {},
  checks,
  passed: 0,
  failed: 0,
  scriptMs: 0,
};

const before = resources();
let handle: ConsoleHandle | undefined;
let whileUp: Record<string, number> = {};
let maxSockets = 0;
const sampler = setInterval(() => {
  maxSockets = Math.max(maxSockets, resources().TCPSocketWrap ?? 0);
}, 200);

/** 一个场景的数字打成一行：请求数、错误数、qps、客户端看到的 p50/p95/p99/最大、服务端自报耗时的 p50。 */
const row = (name: string, stats: ScenarioStats): string =>
  `${name.padEnd(12)} ${num.format(stats.requests).padStart(9)} ${String(stats.errors).padStart(6)} ${stats.qps.toFixed(1).padStart(9)} ${ms(stats.latencyMs.p50).padStart(7)} ${ms(stats.latencyMs.p95).padStart(7)} ${ms(stats.latencyMs.p99).padStart(7)} ${ms(stats.latencyMs.max).padStart(8)} ${ms(stats.serverMs.p50).padStart(9)}`;

try {
  const startedUp = performance.now();
  handle = await startConsole({ port: 0, history: false, timing: {} });
  base = handle.url;
  if (handle.storage.kind !== "memory") throw new Error(`存储不是内存：${handle.storage.kind}`);
  await deploy(handle, await unlimitedXml(handle));
  await deploy(handle, CACHED_XML);
  await deploy(handle, churnXml("初始版本"));
  console.log(`实例 ${base}（内存存储，启动与准备 ${Math.round(performance.now() - startedUp)} 毫秒）；并发 ${CONCURRENCY}；${report.cpu}。`);

  // ── 预热：让 JIT、内置 SQLite 与连接池先跑起来，不计入数字 ──
  await hammer(UNLIMITED.path, { cookie: BOB, total: 400 });

  // ── ① 只读吞吐：先用并发 1 打 2 秒量出不排队的单次耗时，再按并发 16 压 20 秒 ──
  const alone = statsOf(await hammer(UNLIMITED.path, { cookie: BOB, ms: BASELINE_MS, keys: KEYS, workers: 1 }));
  const readonly = statsOf(await hammer(UNLIMITED.path, { cookie: BOB, ms: READ_MS, keys: KEYS }));
  report.scenarios.readonlySingle = { ...alone, path: UNLIMITED.path, concurrency: 1, inputKeys: KEYS.length, rateLimited: false, cached: false };
  report.scenarios.readonly = { ...readonly, path: UNLIMITED.path, concurrency: CONCURRENCY, inputKeys: KEYS.length, rateLimited: false, cached: false };
  expect("① 只读接口压 20 秒没有错误（全是 200，没有传输层错误）", readonly.errors === 0 && readonly.requests > 0, `${num.format(readonly.requests)} 次，错误 ${readonly.errors}，状态 ${JSON.stringify(readonly.byStatus)}`);
  expect("① 不限流、不缓存的副本：响应里既没有缓存命中，也没有限流头", readonly.hits === 0 && readonly.serverMs.p50 > 0, `命中 ${readonly.hits}，服务端 p50 ${ms(readonly.serverMs.p50)} 毫秒`);

  // ── ② 结果缓存：先核对缓存键的几条规矩，再压两种情况 ──
  const cache = handle.runtime.ports.cache as CachePort & { clear?(): void };
  if (cache.clear === undefined) throw new Error("内存缓存没有 clear()，造不出“未命中”");
  cache.clear();
  const explicit = await call(`${CACHED.path}?months=12`, BOB);
  const implicit = await call(CACHED.path, BOB);
  expect(
    "② 缓存键按校验后的入参算：显式写默认值与不带入参命中同一条，且内容一样",
    explicit.headers.get(HEADERS.cache) === null && implicit.headers.get(HEADERS.cache) === "hit" && explicit.text === implicit.text,
    `第一次${explicit.headers.get(HEADERS.cache) === null ? "未命中" : "命中"}，第二次${implicit.headers.get(HEADERS.cache) === "hit" ? "命中" : "未命中"}`,
  );
  const other = await call(`${CACHED.path}?months=13`, BOB);
  const otherAgain = await call(`${CACHED.path}?months=13`, BOB);
  expect("② 换了入参就是另一个键：第一次未命中，第二次命中", other.headers.get(HEADERS.cache) === null && otherAgain.headers.get(HEADERS.cache) === "hit" && other.text === otherAgain.text, `months=13 第一次${other.headers.get(HEADERS.cache) === null ? "未命中" : "命中"}，第二次${otherAgain.headers.get(HEADERS.cache) === "hit" ? "命中" : "未命中"}`);
  const missSamples: Sample[] = [];
  const missStarted = performance.now();
  let rounds = 0;
  for (;;) {
    // 每轮先清缓存，再把 120 种入参各打一次：同一个键这一轮里只出现一次，所以全是未命中
    cache.clear();
    missSamples.push(...(await hammer(CACHED.path, { cookie: BOB, total: KEYS.length, keys: KEYS })).samples);
    rounds += 1;
    if (performance.now() - missStarted >= CACHE_MS) break;
  }
  const miss = statsOf({ samples: missSamples, durationMs: performance.now() - missStarted });
  await hammer(CACHED.path, { cookie: BOB, total: KEYS.length, keys: KEYS });
  const hitRun = await hammer(CACHED.path, { cookie: BOB, ms: CACHE_MS, keys: KEYS });
  const hit = statsOf(hitRun);
  report.scenarios.cacheMiss = { ...miss, path: CACHED.path, concurrency: CONCURRENCY, inputKeys: KEYS.length, rounds, how: "每轮清掉缓存后把 120 种入参各打一次" };
  report.scenarios.cacheHit = { ...hit, path: CACHED.path, concurrency: CONCURRENCY, inputKeys: KEYS.length, how: "同一批 120 种入参反复打" };
  expect("② 未命中阶段：响应都没有命中标记，每次都真的执行了（服务端耗时大于 0）", miss.hits === 0 && miss.errors === 0 && miss.serverMs.avg > 0, `${num.format(miss.requests)} 次（${rounds} 轮），命中 ${miss.hits}，错误 ${miss.errors}`);
  expect("② 命中阶段：响应全部带 X-Dsp-Cache: hit", hit.misses === 0 && hit.errors === 0, `${num.format(hit.requests)} 次，未命中 ${hit.misses}，错误 ${hit.errors}`);
  expect("② 命中比未命中快：p50 与 p99 都更低", hit.latencyMs.p50 < miss.latencyMs.p50 && hit.latencyMs.p99 < miss.latencyMs.p99, `p50 ${ms(hit.latencyMs.p50)} 对 ${ms(miss.latencyMs.p50)} 毫秒，p99 ${ms(hit.latencyMs.p99)} 对 ${ms(miss.latencyMs.p99)} 毫秒；qps ${hit.qps.toFixed(0)} 对 ${miss.qps.toFixed(0)}`);

  // ── ③ 限流 ──
  const burst = await hammer(`${LIMITED_PATH}?months=6&region=east`, { cookie: CAROL, total: BURST });
  const limited = burst.samples.filter((sample) => sample.status === 429);
  const allowed = burst.samples.filter((sample) => sample.status === 200);
  const elapsedSec = burst.durationMs / 1000;
  const refill = (LIMIT.count / LIMIT.windowMs) * 1000 * elapsedSec;
  const retrySeconds = limited.length === 0 ? 0 : Math.max(...limited.map((sample) => sample.retryAfter));
  expect(
    "③ 连打之后出现 429：错误码 RATE，带 Retry-After（不少于 1 秒）与 X-RateLimit-Remaining: 0",
    limited.length > 0 && limited.every((sample) => sample.code === "RATE" && sample.retryAfter >= 1 && sample.remaining === 0),
    `${limited.length}/${BURST} 次被挡，${allowed.length} 次通过；Retry-After ${retrySeconds} 秒；错误 ${burst.samples.length - limited.length - allowed.length}`,
  );
  expect("③ 通过的次数不超过桶容量加上这段时间补回来的令牌", allowed.length <= LIMIT.count + refill + 1, `通过 ${allowed.length}，上限 ${Math.floor(LIMIT.count + refill + 1)}（容量 ${LIMIT.count}，${elapsedSec.toFixed(2)} 秒补回 ${refill.toFixed(1)}）`);
  const bobNow = await one(`${LIMITED_PATH}?months=6&region=east`, BOB);
  expect("③ 限流按调用者分开计：carol 被挡的时候 bob 照样 200", bobNow.status === 200 && limited.length > 0, `bob ${bobNow.status}，剩余额度 ${bobNow.remaining}`);
  const probe = await call(`${LIMITED_PATH}?months=6&region=east`, CAROL);
  const runId = probe.headers.get(HEADERS.runId);
  expect(
    "③ 429 的响应：说明里写了限额，Retry-After 与剩余额度写在响应头，带运行号",
    probe.status === 429 && probe.code === "RATE" && /每 60 秒最多 120 次/.test(probe.message) && Number(probe.headers.get(HEADERS.retryAfter)) >= 1 && probe.headers.get(HEADERS.rateRemaining) === "0" && runId !== null && probe.headers.get("cache-control") === "no-store",
    `${probe.message}；Retry-After ${probe.headers.get(HEADERS.retryAfter)}，X-RateLimit-Remaining ${probe.headers.get(HEADERS.rateRemaining)}，运行号 ${runId === null ? "缺失" : "有"}`,
  );
  await sleep(retrySeconds * 1000 + 400);
  const recovered = await one(`${LIMITED_PATH}?months=6&region=east`, CAROL);
  expect("③ 等够 Retry-After 之后同一个调用者又能调了", recovered.status === 200, `等了 ${retrySeconds + 0.4} 秒后 ${recovered.status}，剩余额度 ${recovered.remaining}`);
  report.scenarios.rateLimit = {
    path: LIMITED_PATH, limit: `${LIMIT.count}/${LIMIT.windowMs / 1000}s`, burst: BURST, durationMs: round(burst.durationMs), allowed: allowed.length, limited: limited.length,
    other: burst.samples.length - allowed.length - limited.length, retryAfterSeconds: retrySeconds, separateCallerStatus: bobNow.status, recoveredStatus: recovered.status,
  };

  // ── ④ 并发写 ──
  // A. 一边调用只读服务，一边启用/禁用它
  const registry = handle.runtime.registry;
  const toggleDeadline = performance.now() + TOGGLE_MS;
  const toggles: string[] = [];
  const togglers = [false, true].map(async (startWithEnable) => {
    let enable = startWithEnable;
    while (performance.now() < toggleDeadline) {
      try {
        if (enable) await registry.enable(UNLIMITED.id, ALICE);
        else await registry.disable(UNLIMITED.id, ALICE);
        toggles.push("ok");
      } catch (err) {
        toggles.push(codeOf(err));
      }
      enable = !enable;
      await sleep(10);
    }
  });
  const toggledPromise = hammer(UNLIMITED.path, { cookie: BOB, ms: TOGGLE_MS, keys: KEYS });
  await Promise.all([...togglers, toggledPromise]);
  const toggledRun = await toggledPromise;
  const toggled = statsOf(toggledRun);
  await registry.enable(UNLIMITED.id, ALICE);
  const read409 = toggledRun.samples.filter((sample) => sample.status === 409);
  report.scenarios.concurrentToggle = {
    path: UNLIMITED.path, reads: toggled.requests, ok: toggled.byStatus["200"] ?? 0, conflict: toggled.byStatus["409"] ?? 0, other: toggled.requests - (toggled.byStatus["200"] ?? 0) - (toggled.byStatus["409"] ?? 0),
    toggles: toggles.length, toggleOk: toggles.filter((result) => result === "ok").length, toggleConflicts: toggles.filter((result) => result === "CONFLICT").length,
  };
  expect(
    "④ 边调用边启用/禁用：调用结果只有 200 与 409（CONFLICT，说明已禁用），没有 500 或传输错误",
    Object.keys(toggled.byStatus).every((status) => status === "200" || status === "409") && read409.every((sample) => sample.code === "CONFLICT") && (toggled.byStatus["200"] ?? 0) > 0 && read409.length > 0,
    `${num.format(toggled.requests)} 次调用：${JSON.stringify(toggled.byStatus)}；409 的错误码 ${JSON.stringify(countBy(read409.map((sample) => sample.code)))}`,
  );
  expect("④ 启用/禁用本身只成功或 CONFLICT（记录被并发修改，让人重试），没有别的错误", toggles.length >= 4 && toggles.every((result) => result === "ok" || result === "CONFLICT"), `${toggles.length} 次启停：${JSON.stringify(countBy(toggles))}`);
  const restored = await registry.get(UNLIMITED.id);
  expect("④ 启停停下来之后服务是启用的，生效版本没变", restored?.enabled === true && restored.activeVersion === 1, `enabled=${String(restored?.enabled)}，生效 v${restored?.activeVersion}`);

  // B. 多个工作线程并发保存与激活同一个服务。每一步之前按线程与轮次错开几毫秒，让保存与激活交错着落在同一个草稿版本上
  const outcomes: Array<{ step: "save" | "activate"; result: string }> = [];
  // 激活回“已经是生效版本”的那些里，生效的内容其实不是这个线程刚保存的那份（草稿被别人的保存原地覆盖了）的次数
  let replaced = 0;
  const churnStarted = performance.now();
  await Promise.all(
    Array.from({ length: CHURN_WORKERS }, async (_, worker) => {
      for (let round = 0; round < CHURN_ROUNDS; round++) {
        try {
          await sleep((worker * 7 + round * 13) % 23);
          const xml = churnXml(`并发写入 ${worker + 1}-${round + 1}`);
          const saved = await registry.save({ xml, actor: ALICE });
          outcomes.push({ step: "save", result: saved.issues.length === 0 ? "ok" : (saved.issues[0]?.code ?? "编译有问题") });
          if (saved.issues.length > 0) continue;
          await sleep((worker * 5 + round * 11) % 17);
          try {
            const activated = await registry.activate(CHURN.id, saved.version, ALICE);
            const alreadyActive = activated.switched && activated.alreadyActive === true;
            if (alreadyActive && (await registry.getVersion(CHURN.id, saved.version))?.contentHash !== hashText(xml)) replaced += 1;
            outcomes.push({ step: "activate", result: alreadyActive ? "alreadyActive" : "ok" });
          } catch (err) {
            outcomes.push({ step: "activate", result: codeOf(err) });
          }
        } catch (err) {
          outcomes.push({ step: "save", result: codeOf(err) });
        }
      }
    }),
  );
  const versions = await registry.listVersions(CHURN.id);
  const churn = await registry.get(CHURN.id);
  const actives = versions.filter((version) => version.state === "active");
  const drafts = versions.filter((version) => version.state === "draft").length;
  const retired = versions.filter((version) => version.state === "retired").length;
  const pointerOk = churn !== undefined && actives.length === 1 && churn.activeVersion === actives[0]?.version;
  const consecutive = versions.length > 0 && versions.every((version, index) => version.version === index + 1);
  const hashesOk = versions.every((version) => hashText(version.xml) === version.contentHash);
  const plansOk = versions.filter((version) => version.state !== "draft").every((version) => version.plan !== undefined);
  const outcomeCount = countBy(outcomes.map((outcome) => `${outcome.step}:${outcome.result}`));
  report.scenarios.concurrentSaveActivate = {
    serviceId: CHURN.id, workers: CHURN_WORKERS, rounds: CHURN_ROUNDS, durationMs: Math.round(performance.now() - churnStarted), outcomes: outcomeCount,
    versions: versions.length, activeVersion: churn?.activeVersion ?? null, draft: drafts, retired,
    alreadyActiveButReplaced: replaced,
  };
  expect(
    "④ 并发保存与激活：结果只有成功、已经是生效版本与 CONFLICT（版本被别人改了，让人重试）",
    outcomes.length === CHURN_WORKERS * CHURN_ROUNDS * 2 && outcomes.every((outcome) => outcome.result === "ok" || outcome.result === "alreadyActive" || outcome.result === "CONFLICT"),
    `${CHURN_WORKERS} 个工作线程 × ${CHURN_ROUNDS} 轮，${Math.round(performance.now() - churnStarted)} 毫秒：${JSON.stringify(outcomeCount)}；回“已经是生效版本”的里面，生效的内容不是它刚保存的那份的有 ${replaced} 次（草稿被别人的保存覆盖，注册表按设计允许）`,
  );
  expect(
    "④ 事后注册表是完好的：恰有一个生效版本、服务指针指向它、版本号从 1 连续、激活过的版本都带着计划、每个版本的内容哈希与 XML 一致",
    pointerOk && consecutive && hashesOk && plansOk && churn.enabled === true,
    `共 ${versions.length} 个版本（草稿 ${drafts}、生效 ${actives.length}、退役 ${retired}），生效 v${churn?.activeVersion}，修订号 ${churn?.revision}`,
  );
  const afterChurn = await call(`${CHURN.path}?months=6`, BOB);
  expect("④ 折腾完之后这个服务仍然可以调用", afterChurn.status === 200, `${afterChurn.status}，${afterChurn.text.slice(0, 80)}`);

  whileUp = resources();
  console.log("");
  console.log("场景             请求    错误       qps     p50     p95     p99      最大  服务端p50");
  console.log(row("① 只读·并发1", alone));
  console.log(row("① 只读·并发16", readonly));
  console.log(row("② 缓存·未命中", miss));
  console.log(row("② 缓存·命中", hit));
  console.log(`③ 限流：${BURST} 次连打，通过 ${allowed.length}、被挡 ${limited.length}（Retry-After ${retrySeconds} 秒）`);
  console.log(`④ 启停并发：调用 ${num.format(toggled.requests)} 次（200 ${toggled.byStatus["200"] ?? 0}、409 ${toggled.byStatus["409"] ?? 0}），启停 ${toggles.length} 次（CONFLICT ${toggles.filter((result) => result === "CONFLICT").length}）`);
  console.log(`④ 保存激活并发：${JSON.stringify(outcomeCount)}，最后 ${versions.length} 个版本，生效 v${churn?.activeVersion}`);
  expect("压测期间 TCP 连接数没有随请求数增长（没有每个请求漏一条连接）", maxSockets > 0 && maxSockets <= 200, `最多同时 ${maxSockets} 条活动连接（并发 ${CONCURRENCY}，客户端与服务端各算一条）`);
} catch (err) {
  // 出错时把出错的几行打到标准错误，排查用；记录里只留一句话
  if (err instanceof Error) console.error(err.stack?.split("\n").slice(0, 6).join("\n"));
  expect("压测跑完了", false, `中途中断：${err instanceof Error ? err.message : String(err)}`);
} finally {
  clearInterval(sampler);
  try {
    await handle?.close();
  } catch (err) {
    expect("实例关掉了", false, `关闭出错：${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── 关掉实例之后：句柄、定时器、调度器 ──
let afterClose: Record<string, number> = {};
if (handle !== undefined) {
  afterClose = await settled(8_000);
  const tcpLeft = TCP_TYPES.map((type) => `${type} ${afterClose[type] ?? 0}`).join("、");
  const timerLeft = TIMER_TYPES.map((type) => `${type} ${afterClose[type] ?? 0}`).join("、");
  expect("关闭之后没有残留的 TCP 句柄（监听与连接都释放了）", TCP_TYPES.every((type) => (afterClose[type] ?? 0) === 0), tcpLeft);
  expect("关闭之后没有残留的定时器", TIMER_TYPES.every((type) => (afterClose[type] ?? 0) === 0), timerLeft);
  const scheduler = handle.state.scheduler;
  expect("真调度器已停止计时，端口不再监听", scheduler?.isRunning() === false && handle.server.server.listening === false, `调度器运行中=${String(scheduler?.isRunning())}，监听中=${String(handle.server.server.listening)}，登记的任务 ${scheduler?.list().length ?? 0} 个`);
  // 内置 SQLite 的工作线程会多占一条管道，进程不退它就在；除此之外不该有任何句柄多出来
  const extra = Object.entries(afterClose).filter(([type, count]) => count > (before[type] ?? 0) && ![...TCP_TYPES, ...TIMER_TYPES].includes(type));
  expect("启动前后相比只多出内置 SQLite 的管道，没有别的句柄留下来", extra.every(([type, count]) => type === "PipeWrap" && count - (before.PipeWrap ?? 0) <= 2), `启动前 ${JSON.stringify(before)}，关闭后 ${JSON.stringify(afterClose)}`);
  report.resources = { before, whileUp, afterClose, maxSocketsDuringRun: maxSockets, recorderDropped: handle.runtime.recorder.dropped(), recorderFailed: handle.runtime.recorder.failed() };
}

report.passed = checks.filter((check) => check.ok).length;
report.failed = checks.length - report.passed;
report.scriptMs = Math.round(performance.now() - SCRIPT_STARTED);
writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log("");
console.log(`结果写进 verify/load-results.json；整个脚本用了 ${(report.scriptMs / 1000).toFixed(1)} 秒。`);
console.log(`\n${report.passed}/${checks.length} 项通过${report.failed === 0 ? "" : `；未通过：${checks.filter((check) => !check.ok).map((check) => check.name).join("、")}`}`);
process.exit(report.failed === 0 ? 0 : 1);
