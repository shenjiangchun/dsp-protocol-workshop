/**
 * 直连脚本核对（补充）：http-check.mjs 没覆盖的几块——匿名访问与 429、文件交付与文件类渲染（Excel、PNG）、文件入参上传、定时任务的下一次触发、出站演示接口、MySQL 模式启动行。
 *
 * 用法：npm run verify:http-extra（即 node --no-warnings verify/http-check-extra.ts）
 *   自己起一个本机实例（127.0.0.1:18799：内存存储、真调度器、出站白名单只放行它自己的 /demo-api/），跑完关掉；
 *   每项结论追加到 verify/http-results-extra.jsonl。
 *   设了 DSP_MYSQL_URL 才多跑“MySQL 模式启动行”这一项，没设记为跳过。地址要指向一个可以写入的库：五张表 IF NOT EXISTS 自动建，
 *   库是空的会种入演示服务（之后不再种），脚本不清库：
 *     DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/dbname npm run verify:http-extra
 *   全部通过退出码 0，否则 1；跳过的项不算失败。地址里的口令只交给连接池，不打印。
 */
import { appendFileSync, readFileSync } from "node:fs";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { createCompiler } from "../src/adapters/compiler.ts";
import { DspError } from "../src/core/errors.ts";
import { HEADERS } from "../src/gateway/types.ts";
import type { Actor } from "../src/registry/types.ts";
import { hashText } from "../src/runtime-contract.ts";

const OUT = new URL("./http-results-extra.jsonl", import.meta.url);
/** 固定端口：出站白名单要在启动前写死地址前缀。 */
const PORT = 18799;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const ALICE: Actor = { id: "alice", isAdmin: true, roles: [] };
const TOKEN = { alice: "dsp_session=alice-token", bob: "dsp_session=bob-token", carol: "dsp_session=carol-token" } as const;
/** 种入的定时任务：各大区销售简报，每天八点（上海时间）。 */
const BRIEF = "sales.region.brief";
const JOB = `${BRIEF}@1#0`;

// ───────────── 记录 ─────────────

type Status = "pass" | "fail" | "skip";

interface Result {
  name: string;
  status: Status;
  detail: string;
}

const results: Result[] = [];
function record(name: string, status: Status, detail = ""): void {
  results.push({ name, status, detail });
  // ok：通过 true、未通过 false、跳过 null
  appendFileSync(OUT, `${JSON.stringify({ at: new Date().toISOString(), name, ok: status === "skip" ? null : status === "pass", status, detail })}\n`);
  console.log(`${status === "pass" ? "✔" : status === "fail" ? "✘" : "跳过"} ${name}${detail === "" ? "" : `  — ${detail}`}`);
}
const expect = (name: string, ok: boolean, detail = ""): void => record(name, ok ? "pass" : "fail", detail);
const skip = (name: string, why: string): void => record(name, "skip", why);

const codeOf = (err: unknown): string => (err instanceof DspError ? err.code : err instanceof Error ? err.name : String(err));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────── 请求 ─────────────

/** 接口的应答：json 直接按 any 读，验证脚本不逐层收窄。 */
interface Reply {
  status: number;
  headers: Headers;
  text: string;
  json: any;
  code: string;
  message: string;
  hint: string;
}

interface CallOptions {
  cookie?: string;
  /** JSON 请求体。 */
  body?: unknown;
  /** 原始字节的请求体（上传文件）。 */
  raw?: Uint8Array;
  /** 原始请求体的媒体类型。 */
  type?: string;
}

async function call(base: string, method: string, path: string, options: CallOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) headers.Cookie = options.cookie;
  if (options.raw !== undefined) headers["Content-Type"] = options.type ?? "application/octet-stream";
  else if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${path}`, { method, headers, redirect: "manual", body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)) });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json, code: json?.error?.code ?? "", message: json?.error?.message ?? "", hint: json?.error?.hint ?? "" };
}

/** 保存并激活一份协议（以 alice 的身份）；出问题抛错，后面的项不带着坏数据跑。 */
async function deploy(handle: ConsoleHandle, xml: string, label: string): Promise<void> {
  const saved = await handle.runtime.save({ xml, actor: ALICE });
  if (saved.issues.length > 0 || !saved.activatable) throw new Error(`${label}没有编译通过：${saved.issues.map((issue) => issue.message).join("；")}`);
  await handle.runtime.activate(saved.serviceId, saved.version, ALICE);
}

/** 活动句柄与定时器：按类型计数（只统计还让事件循环活着的）。 */
const WATCHED = ["TCPServerWrap", "TCPSocketWrap", "TCPWrap", "TCPCONNECTWRAP", "Timeout", "Immediate"];
function resources(): Record<string, number> {
  const list = process.getActiveResourcesInfo();
  return Object.fromEntries([...new Set(list)].sort().map((type) => [type, list.filter((item) => item === type).length]));
}
const watchedLeft = (counts: Record<string, number>): string => WATCHED.map((type) => `${type} ${counts[type] ?? 0}`).join("、");
/** 关掉实例之后等一等，直到连接与定时器不多过 baseline（客户端的保活连接与服务端刚关的连接要过几秒才从活动句柄里消失），最多等 maxMs。 */
async function settled(baseline: Record<string, number>, maxMs: number): Promise<Record<string, number>> {
  const deadline = performance.now() + maxMs;
  for (;;) {
    const now = resources();
    if (WATCHED.every((type) => (now[type] ?? 0) <= (baseline[type] ?? 0))) return now;
    if (performance.now() >= deadline) return now;
    await sleep(250);
  }
}

// ───────────── 协议 ─────────────

/** 文件输出：把各大区销售额渲染成 Markdown 文本产物，按 download 交付（经网关代理下载，逐次校验调用者）。 */
const REPORT_XML = `<protocol xmlns="urn:dsp:protocol:2" id="verify.region.report">
  <meta name="各大区销售额文件（验证）" description="把各大区销售额渲染成 Markdown 文件供下载" tags="验证"/>
  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
  </inputs>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dws_sales_region_monthly"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
      </query>
    </step>
    <step id="report" tool="render" to="md" from="monthly">
      <out name="out" type="text" media="text/markdown"/>
      <template><![CDATA[# 各大区销售额（近 {{ inputs.months }} 个月）

| 大区 | 销售额 |
| --- | ---: |
{{#each monthly}}
| {{ region_code }} | {{ num(sales_amt, "#,##0") }} |
{{/each}}
]]></template>
    </step>
  </flow>
  <outputs>
    <output name="items" from="monthly"/>
    <output name="report" from="report.out" as="download" filename="各大区销售额.md" ttl="1h"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/verify/region-report.md" returns="report"/>
    <api method="GET" path="/v1/verify/region-report"/>
  </expose>
  <tests>
    <case name="default-inputs" label="默认入参：每个大区一行">
      <expect from="monthly" rowsMin="1" rowsMax="20"/>
    </case>
  </tests>
</protocol>`;

/** 文件入参：与 test/file-input.test.ts 里的名单比对相同——上传客户名单，返回名单里每个客户近 N 个月的销售额；验收用例里用 data URL 给文件。 */
const ROSTER_XML = `<protocol xmlns="urn:dsp:protocol:2" id="demo.roster.match">
  <meta name="名单比对" description="上传客户名单，返回其中每个客户近 N 个月的销售额" tags="演示,名单"/>
  <inputs>
    <param name="roster" type="file" label="客户名单" required="true" accept="text/csv" fields="customer_code:string,note:string"/>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
  </inputs>
  <flow>
    <step id="sales" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dwd_customer_sales_monthly"/>
        <dim name="customer_code"/>
        <agg func="sum" name="sales_amt"/>
        <where><range name="month" grain="month" last="{{ inputs.months }}" format="month"/></where>
      </query>
    </step>
    <step id="matched" tool="formula" from="inputs.roster,sales">
      <join left="inputs.roster" right="sales" on="customer_code" type="left"/>
    </step>
  </flow>
  <outputs>
    <output name="items" from="matched"/>
  </outputs>
  <expose>
    <api method="POST" path="/v1/demo/roster-match"/>
  </expose>
  <tests>
    <case name="sample" label="样例名单能比对（用例里用 data URL 给文件）">
      <with><param name="roster">data:text/csv;base64,Y3VzdG9tZXJfY29kZSxub3RlCkMwMDAxLGE=</param></with>
      <expect from="matched" rowsMin="1" rowsMax="10"/>
    </case>
  </tests>
</protocol>`;

/** 出站：http 步骤经真实客户端访问本机的演示接口（汇率）。 */
const HTTP_XML = `<protocol xmlns="urn:dsp:protocol:2" id="verify.exchange.rate">
  <meta name="汇率（验证）" description="经出站客户端取某一天的外部汇率" tags="验证"/>
  <inputs>
    <param name="date" type="date" label="日期" required="true"/>
  </inputs>
  <flow>
    <step id="rate" tool="http" timeout="5s">
      <request method="GET" url="${ORIGIN}/demo-api/exchange-rate"><param name="date">{{ inputs.date }}</param></request>
      <out name="out" type="json" fields="date:string,base:string,rates:object"/>
    </step>
  </flow>
  <outputs>
    <output name="rate" from="rate.out"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/verify/exchange-rate"/>
  </expose>
  <tests>
    <case name="sample" label="2026-12-26 的汇率">
      <with><param name="date">2026-12-26</param></with>
      <expect from="rate.out" field="base" equals="USD"/>
    </case>
  </tests>
</protocol>`;

/** 匿名接口：低敏的常数接口，auth="none"。 */
const anonymousXml = (id: string, path: string): string => `<protocol xmlns="urn:dsp:protocol:2" id="${id}">
  <meta name="匿名接口（验证）" description="低敏的常数接口" tags="验证"/>
  <inputs>
    <param name="n" type="integer" label="加数" default="1" range="0,100"/>
  </inputs>
  <flow>
    <step id="c" tool="expr"><expr>1 + inputs.n</expr></step>
  </flow>
  <outputs>
    <output name="value" from="c"/>
  </outputs>
  <expose>
    <api method="GET" path="${path}" auth="none"/>
  </expose>
  <tests>
    <case name="default"><expect from="c" equals="2"/></case>
  </tests>
</protocol>`;

// ───────────── 主流程 ─────────────

let handle: ConsoleHandle | undefined;
const beforeStart = resources();
try {
  handle = await startConsole({ port: PORT, history: false, timing: {}, outbound: [`${ORIGIN}/demo-api/`] });
  const base = handle.url;
  console.log(`实例 ${base}（内存存储，真调度器，出站只放行 ${ORIGIN}/demo-api/）。`);

  // ── 未登录与匿名 ──
  const noAuth = await call(base, "GET", "/v1/sales/region-summary?months=6&region=east");
  expect("未登录调用数据接口：401 AUTH，提示先登录", noAuth.status === 401 && noAuth.code === "AUTH" && /单点登录/.test(noAuth.hint), `${noAuth.status} ${noAuth.code}：${noAuth.message}`);
  const forged = await call(base, "GET", "/v1/sales/region-summary", { cookie: "dsp_session=no-such-token" });
  expect("伪造的令牌调数据接口：照样 401", forged.status === 401 && forged.code === "AUTH", `${forged.status} ${forged.code}`);
  const noConsole = await call(base, "GET", "/console/api/services");
  expect("未登录调控制台接口：401 AUTH", noConsole.status === 401 && noConsole.code === "AUTH", `${noConsole.status} ${noConsole.code}：${noConsole.message}`);
  const noConsoleWrite = await call(base, "POST", "/console/api/services/sales.region.summary/disable", { body: {} });
  expect("未登录调控制台的写接口：401，服务没有被禁用", noConsoleWrite.status === 401 && (await handle.runtime.registry.get("sales.region.summary"))?.enabled === true, `${noConsoleWrite.status} ${noConsoleWrite.code}`);

  // 匿名接口：控制台的校验环境里平台开关是关的，auth="none" 在编译期就被拒
  const anonymous = await handle.runtime.save({ xml: anonymousXml("verify.public", "/v1/verify/public"), actor: ALICE });
  const anonymousIssue = anonymous.issues.find((issue) => (issue.detail as { rule?: string } | undefined)?.rule === "ANONYMOUS");
  expect("匿名接口在平台开关关闭时编译不过：ANONYMOUS「匿名访问默认关闭」，保存成不能激活的版本", anonymous.activatable === false && anonymousIssue !== undefined && /匿名访问默认关闭/.test(anonymousIssue.message), anonymousIssue?.message ?? JSON.stringify(anonymous.issues));
  let activated = "";
  try {
    await handle.runtime.activate(anonymous.serviceId, anonymous.version, ALICE);
    activated = "竟然激活成功了";
  } catch (err) {
    activated = `${codeOf(err)} ${(err instanceof DspError ? err.message : "")}`.trim();
  }
  expect("匿名接口的版本激活被拒", activated.startsWith("SEMANTIC") && /不能激活/.test(activated), activated);
  // 网关这一关：模拟“开关打开时登记进注册表的匿名路由，开关关掉之后还在”。开关打开时的校验环境能编译出计划，把它直接写进注册表，
  // 再匿名调用——网关按运行期的平台策略（anonymousAllowed 为 false）拒绝
  const routeXml = anonymousXml("verify.public.route", "/v1/verify/public-route");
  const compiled = await createCompiler({ ...handle.state.env, anonymousAllowed: true }).compile(routeXml);
  if (compiled.errors.length > 0 || compiled.plan === undefined) throw new Error(`开关打开时也没编译出匿名协议：${compiled.errors.map((issue) => issue.message).join("；")}`);
  const store = handle.runtime.ports.registryStore;
  const at = new Date().toISOString();
  await store.transaction(async () => {
    const written = await store.putService({ id: "verify.public.route", name: "匿名接口（验证）", ownerId: "alice", enabled: true, alias: { stable: 1 }, revision: 0, createdAt: at, updatedAt: at, activeVersion: 1 }, 0);
    if (!written) throw new Error("匿名路由的服务记录没有写进注册表");
    // 存储只收草稿状态的新版本，再把它标成生效：与注册表切换版本时的两步一样
    const record = { serviceId: "verify.public.route", version: 1, xml: routeXml, contentHash: hashText(routeXml), activatable: true, issues: [], createdBy: "alice", createdAt: at, plan: compiled.plan, warnings: [] };
    await store.putVersion({ ...record, state: "draft" });
    await store.putVersion({ ...record, state: "active" });
  });
  const denied = await call(base, "GET", "/v1/verify/public-route?n=5");
  expect("匿名访问（auth=\"none\"）在平台策略没打开时被网关拒绝：401 AUTH「平台未开放匿名访问」", denied.status === 401 && denied.code === "AUTH" && /平台未开放匿名访问/.test(denied.message), `${denied.status} ${denied.code}：${denied.message}`);
  const deniedBob = await call(base, "GET", "/v1/verify/public-route?n=5", { cookie: TOKEN.bob });
  const deniedAdmin = await call(base, "GET", "/v1/verify/public-route?n=5", { cookie: TOKEN.alice });
  expect("同一个匿名路由，带上登录 Cookie（普通用户与管理员）也是 401：开关关着时谁的请求都不放行", deniedBob.status === 401 && deniedBob.code === "AUTH" && deniedAdmin.status === 401 && deniedAdmin.code === "AUTH", `bob ${deniedBob.status}，alice ${deniedAdmin.status}`);
  const sso = await call(base, "GET", "/v1/sales/region-summary?months=6&region=east", { cookie: TOKEN.bob });
  expect("对照：同一个实例上 auth=\"sso\" 的接口带 Cookie 正常 200", sso.status === 200 && sso.json?.items?.length === 1, `${sso.status}，${sso.json?.items?.length} 行`);

  // ── 限流 ──
  const RANK = "/v1/customer/sales-rank?topN=3";
  const first = await call(base, "GET", RANK, { cookie: TOKEN.carol });
  const second = await call(base, "GET", RANK, { cookie: TOKEN.carol });
  const remainingOf = (reply: Reply): number => Number(reply.headers.get(HEADERS.rateRemaining));
  expect("声明了 rate 的接口每次响应带 X-RateLimit-Remaining，随调用递减", first.status === 200 && remainingOf(first) === 59 && remainingOf(second) === 58, `第一次 ${first.headers.get(HEADERS.rateRemaining)}，第二次 ${second.headers.get(HEADERS.rateRemaining)}（60/min）`);
  const burst = await Promise.all(Array.from({ length: 100 }, () => call(base, "GET", RANK, { cookie: TOKEN.carol })));
  const limited = burst.filter((reply) => reply.status === 429);
  const passed = burst.filter((reply) => reply.status === 200);
  const retryAfter = limited.length === 0 ? 0 : Math.max(...limited.map((reply) => Number(reply.headers.get(HEADERS.retryAfter))));
  expect(
    "超过限流：429，错误码 RATE，Retry-After 是不少于 1 的秒数，X-RateLimit-Remaining 为 0，Cache-Control: no-store",
    limited.length > 0 && limited.every((reply) => reply.code === "RATE" && Number(reply.headers.get(HEADERS.retryAfter)) >= 1 && reply.headers.get(HEADERS.rateRemaining) === "0" && reply.headers.get("cache-control") === "no-store"),
    `连打 100 次：通过 ${passed.length}、被挡 ${limited.length}；${limited[0]?.message}；Retry-After ${retryAfter} 秒`,
  );
  const others = await call(base, "GET", RANK, { cookie: TOKEN.bob });
  expect("限流按调用者分开：carol 被挡时 bob 调同一个接口 200", limited.length > 0 && others.status === 200, `bob ${others.status}，剩余额度 ${others.headers.get(HEADERS.rateRemaining)}`);
  await sleep(retryAfter * 1000 + 400);
  const recovered = await call(base, "GET", RANK, { cookie: TOKEN.carol });
  expect("等够 Retry-After 之后恢复 200", recovered.status === 200, `等了 ${retryAfter + 0.4} 秒后 ${recovered.status}，剩余额度 ${recovered.headers.get(HEADERS.rateRemaining)}`);

  // ── 文件交付 ──
  await deploy(handle, REPORT_XML, "文件输出协议");
  const report = await call(base, "GET", "/v1/verify/region-report?months=3", { cookie: TOKEN.bob });
  const descriptor = report.json?.report as { handle: string; url: string; name: string; media: string; size: number; expiresAt: string } | undefined;
  const ttlMinutes = descriptor === undefined ? 0 : (Date.parse(descriptor.expiresAt) - Date.now()) / 60_000;
  expect(
    "文件输出：默认接口 200，JSON 里给出下载地址、句柄、文件名、媒体类型、大小与有效期",
    report.status === 200 && descriptor !== undefined && descriptor.url.startsWith("/dsp/files/") && descriptor.media === "text/markdown" && descriptor.name === "各大区销售额.md" && descriptor.size > 0 && ttlMinutes > 55 && ttlMinutes <= 61,
    report.status === 200 && descriptor !== undefined ? `${descriptor.name}，${descriptor.media}，${descriptor.size} 字节，有效期 ${Math.round(ttlMinutes)} 分钟，地址 ${descriptor.url}` : `${report.status} ${report.text.slice(0, 120)}`,
  );
  const redirect = await call(base, "GET", "/v1/verify/region-report.md?months=3", { cookie: TOKEN.bob });
  expect("文件输出：带 returns 的接口 302 到下载地址，响应头 Cache-Control: no-store", redirect.status === 302 && (redirect.headers.get("location") ?? "").startsWith("/dsp/files/") && redirect.headers.get("cache-control") === "no-store" && redirect.json?.url === redirect.headers.get("location"), `${redirect.status} → ${redirect.headers.get("location")}`);
  if (descriptor === undefined) throw new Error("没有拿到下载地址，文件交付的后面几项没法跑");
  const download = await call(base, "GET", descriptor.url, { cookie: TOKEN.bob });
  const items: Array<{ region_code: string; sales_amt: number }> = report.json?.items ?? [];
  const rowsOk = items.length > 0 && items.every((item) => download.text.includes(`| ${item.region_code} | ${item.sales_amt.toLocaleString("en-US")} |`));
  expect(
    "带 Cookie 下载：200，text/markdown，Content-Disposition: attachment 带原文件名，正文是渲染出的 Markdown",
    download.status === 200 && download.headers.get("content-type") === "text/markdown" && /attachment;/.test(download.headers.get("content-disposition") ?? "") && (download.headers.get("content-disposition") ?? "").includes(encodeURIComponent("各大区销售额.md")) && download.text.startsWith("# 各大区销售额（近 3 个月）") && rowsOk,
    `${download.status}，${download.headers.get("content-type")}，${download.text.length} 字符，${download.text.trim().split("\n").length} 行`,
  );
  const stolen = await call(base, "GET", descriptor.url, { cookie: TOKEN.carol });
  expect("换一个用户下载：403 FORBIDDEN「只有文件的拥有者或管理员可以下载」", stolen.status === 403 && stolen.code === "FORBIDDEN" && /拥有者或管理员/.test(stolen.message), `${stolen.status} ${stolen.code}：${stolen.message}`);
  const anonymousDownload = await call(base, "GET", descriptor.url);
  expect("未登录下载：401 AUTH", anonymousDownload.status === 401 && anonymousDownload.code === "AUTH", `${anonymousDownload.status} ${anonymousDownload.code}`);
  const adminDownload = await call(base, "GET", descriptor.url, { cookie: TOKEN.alice });
  expect("管理员下载别人的文件：200（管理员例外）", adminDownload.status === 200 && adminDownload.text === download.text, `${adminDownload.status}，内容与拥有者下载的一致=${String(adminDownload.text === download.text)}`);
  const missing = await call(base, "GET", "/dsp/files/no-such-handle", { cookie: TOKEN.bob });
  expect("不存在的句柄：404 NOT_FOUND，提示重新调用接口拿地址", missing.status === 404 && missing.code === "NOT_FOUND" && /重新调用接口/.test(missing.hint), `${missing.status} ${missing.code}：${missing.message}`);

  // ── 文件类渲染（内置渲染器）：样例 02 导出 Excel，样例 04 出 PNG ──
  const fetchBytes = async (url: string, cookie: string): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> => {
    const res = await fetch(`${base}${url}`, { headers: { Cookie: cookie }, redirect: "manual" });
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  await deploy(handle, readFileSync(new URL("../test/fixtures/protocols/02-excel-export.dsp.xml", import.meta.url), "utf8"), "Excel 导出协议");
  const excel = await call(base, "GET", "/v1/sales/region-summary.xlsx?months=3", { cookie: TOKEN.bob });
  const excelDescriptor = excel.json as { handle?: string; url?: string; name?: string } | undefined;
  expect(
    "样例 02：xlsx 接口 302 到下载地址，响应体是下载描述（句柄、地址与文件名）",
    excel.status === 302 && excelDescriptor !== undefined && (excelDescriptor.url ?? "").startsWith("/dsp/files/") && typeof excelDescriptor.handle === "string" && excelDescriptor.name === "各大区销售汇总.xlsx",
    `${excel.status}，${excelDescriptor?.url}，${excelDescriptor?.name}`,
  );
  if (excelDescriptor?.url !== undefined) {
    const excelDownload = await fetchBytes(excelDescriptor.url, TOKEN.bob);
    const zipMagic = excelDownload.bytes.length > 4 && excelDownload.bytes[0] === 0x50 && excelDownload.bytes[1] === 0x4b && excelDownload.bytes[2] === 0x03 && excelDownload.bytes[3] === 0x04;
    expect(
      "样例 02：下载下来的是 ZIP 包（xlsx），Content-Type 正确，Content-Disposition 带文件名",
      excelDownload.status === 200 && zipMagic && excelDownload.headers.get("content-type") === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" && (excelDownload.headers.get("content-disposition") ?? "").includes(encodeURIComponent("各大区销售汇总.xlsx")),
      `${excelDownload.status}，${excelDownload.bytes.length} 字节，头四个字节 ${[...excelDownload.bytes.slice(0, 4)].join(" ")}`,
    );
  }
  await deploy(handle, readFileSync(new URL("../test/fixtures/protocols/04-chart-png.dsp.xml", import.meta.url), "utf8"), "图表 PNG 协议");
  const chart = await fetchBytes("/v1/sales/region-summary/trend.png?months=3", TOKEN.alice);
  const pngMagic = chart.bytes.length > 8 && chart.bytes[0] === 0x89 && chart.bytes[1] === 0x50 && chart.bytes[2] === 0x4e && chart.bytes[3] === 0x47;
  const ihdr = pngMagic ? new DataView(chart.bytes.buffer, chart.bytes.byteOffset, chart.bytes.byteLength) : undefined;
  expect(
    "样例 04：png 接口直接返回 200 与图片字节（as=content），按 <opt> 出 1280 × 640",
    chart.status === 200 && chart.headers.get("content-type") === "image/png" && pngMagic && ihdr !== undefined && ihdr.getUint32(16) === 1280 && ihdr.getUint32(20) === 640,
    `${chart.status}，${chart.bytes.length} 字节，${chart.headers.get("content-type")}，${pngMagic ? `${ihdr?.getUint32(16)}×${ihdr?.getUint32(20)}` : "不是 PNG"}`,
  );

  // ── 文件入参上传 ──
  const rank = await call(base, "GET", "/v1/customer/sales-rank?topN=2", { cookie: TOKEN.alice });
  const codes: string[] = (rank.json?.items ?? []).map((item: { customer_code: string }) => item.customer_code);
  const csv = `customer_code,note\n${codes[0] ?? "C001"},重点\nNO_SUCH_CUSTOMER,查不到\n`;
  const encoder = new TextEncoder();
  const upload = async (cookie: string | undefined, name: string, content: Uint8Array, type: string): Promise<Reply> =>
    call(base, "POST", `/dsp/files?name=${encodeURIComponent(name)}`, { cookie, raw: content, type });
  const uploaded = await upload(TOKEN.alice, "roster.csv", encoder.encode(csv), "text/csv");
  const uploadInfo = uploaded.json as { handle: string; name: string; media: string; size: number; expiresAt: string } | undefined;
  expect(
    "上传：POST /dsp/files?name=roster.csv，请求体是原始字节，Content-Type 是媒体类型 → 201，返回句柄、文件名、类型、大小与有效期",
    uploaded.status === 201 && uploadInfo !== undefined && typeof uploadInfo.handle === "string" && uploadInfo.name === "roster.csv" && uploadInfo.media === "text/csv" && uploadInfo.size === encoder.encode(csv).byteLength && Date.parse(uploadInfo.expiresAt) > Date.now(),
    `${uploaded.status} ${uploaded.text.slice(0, 160)}`,
  );
  const uploadAnonymous = await upload(undefined, "a.csv", encoder.encode("a\n1"), "text/csv");
  const uploadPdf = await upload(TOKEN.alice, "a.pdf", encoder.encode("%PDF"), "application/pdf");
  const uploadEmpty = await upload(TOKEN.alice, "a.csv", new Uint8Array(0), "text/csv");
  const uploadJson = await upload(TOKEN.alice, "list.json", encoder.encode('[{"customer_code":"C001"}]'), "application/json");
  expect("上传的鉴权：未登录 401", uploadAnonymous.status === 401 && uploadAnonymous.code === "AUTH", `${uploadAnonymous.status} ${uploadAnonymous.code}`);
  expect(
    "上传的校验：不接受的类型 400 并列出可接受的类型；空文件 400；JSON 文件（application/json）在可接受之列，201",
    uploadPdf.status === 400 && uploadPdf.code === "INPUT" && /text\/csv/.test(uploadPdf.hint) && uploadEmpty.status === 400 && uploadJson.status === 201 && uploadJson.json?.media === "application/json",
    `PDF ${uploadPdf.status}（${uploadPdf.hint.slice(0, 60)}…），空文件 ${uploadEmpty.status}（${uploadEmpty.message}），JSON ${uploadJson.status}`,
  );
  await deploy(handle, ROSTER_XML, "名单比对协议");
  const roster = async (cookie: string, rosterValue: unknown): Promise<Reply> => call(base, "POST", "/v1/demo/roster-match", { cookie, body: { roster: rosterValue, months: 12 } });
  if (uploadInfo === undefined) throw new Error("没有拿到上传的句柄，句柄调用的几项没法跑");
  const matched = await roster(TOKEN.alice, { handle: uploadInfo.handle });
  const rows: Array<{ customer_code: string; note: string; sales_amt: number | null }> = matched.json?.items ?? [];
  expect(
    "句柄调用走通：用上传的句柄调名单比对接口 200，名单里的客户对上销售额，库里没有的客户是空值",
    matched.status === 200 && rows.length === 2 && rows[0]?.customer_code === codes[0] && rows[0]?.note === "重点" && typeof rows[0]?.sales_amt === "number" && rows[1]?.sales_amt === null,
    `${matched.status}，${rows.map((row) => `${row.customer_code}=${String(row.sales_amt)}`).join("，")}；激活时验收用例里用 data URL 给的文件也通过了`,
  );
  const stolenHandle = await roster(TOKEN.bob, { handle: uploadInfo.handle });
  expect("别人用我的句柄被拒：400 INPUT「不存在或已过期…只对上传者与管理员有效」", stolenHandle.status === 400 && stolenHandle.code === "INPUT" && /不存在或已过期/.test(stolenHandle.message) && /上传者与管理员/.test(stolenHandle.hint), `${stolenHandle.status} ${stolenHandle.code}：${stolenHandle.message}`);
  const bobUpload = (await upload(TOKEN.bob, "roster.csv", encoder.encode(csv), "text/csv")).json as { handle: string };
  const adminUse = await roster(TOKEN.alice, { handle: bobUpload.handle });
  expect("管理员能用别人上传的句柄：200", adminUse.status === 200, `${adminUse.status}`);
  const inline = await roster(TOKEN.alice, `data:text/csv;base64,${Buffer.from(csv).toString("base64")}`);
  expect("不上传、直接在入参里给 data URL 也行：200，结果与用句柄一样", inline.status === 200 && JSON.stringify(inline.json?.items) === JSON.stringify(matched.json?.items), `${inline.status}`);

  // ── 定时任务的下一次触发 ──
  const scheduler = handle.state.scheduler;
  const next = scheduler?.nextFires().get(JOB);
  const now = Date.now();
  const shanghai = next === undefined ? undefined : new Date(next + 8 * 3_600_000);
  expect(
    "timing 模式：调度器在计时，登记了 sales.region.brief@1#0，nextFires 里的时刻晚于现在，是上海时间的下一个八点整",
    scheduler !== undefined && scheduler.isRunning() && scheduler.list().includes(JOB) && next !== undefined && next > now && next - now < 26 * 3_600_000 && shanghai?.getUTCHours() === 8 && shanghai.getUTCMinutes() === 0 && scheduler.invalid().size === 0,
    next === undefined ? "nextFires 里没有这个任务" : `下一次 ${new Date(next).toISOString()}（${shanghai?.toISOString().replace("Z", "+08:00").replace("T", " ")} 上海时间，${Math.round((next - now) / 60000)} 分钟后）；表达式有误的任务 ${scheduler?.invalid().size ?? 0} 个`,
  );
  await handle.runtime.disable(BRIEF, ALICE);
  const afterDisable = scheduler?.list().includes(JOB) ?? true;
  const nextAfterDisable = scheduler?.nextFires().get(JOB);
  expect("禁用服务：调度器撤掉它的任务", afterDisable === false && nextAfterDisable === undefined, `登记的任务：${scheduler?.list().join("、") || "无"}`);
  await handle.runtime.enable(BRIEF, ALICE);
  const reRegistered = scheduler?.nextFires().get(JOB);
  expect("启用服务：任务登记回来，下一次触发的时刻不变", reRegistered !== undefined && next !== undefined && reRegistered === next, reRegistered === undefined ? "没有登记回来" : `下一次 ${new Date(reRegistered).toISOString()}`);

  // ── 出站演示接口 ──
  const rate = await call(base, "GET", "/demo-api/exchange-rate?date=2026-12-26");
  const rateAgain = await call(base, "GET", "/demo-api/exchange-rate?date=2026-12-26");
  const cny = Number(rate.json?.rates?.CNY);
  expect("演示接口 GET /demo-api/exchange-rate?date=2026-12-26：200，rates.CNY 在 5 到 10 之间", rate.status === 200 && cny > 5 && cny < 10 && rate.json?.date === "2026-12-26" && rate.json?.base === "USD", `${rate.status}，CNY=${cny}，${Object.keys(rate.json?.rates ?? {}).join("/")}，Cache-Control ${rate.headers.get("cache-control")}`);
  expect("同一天问两次是同一个数（按日期确定地编出来）", rateAgain.status === 200 && rateAgain.text === rate.text, "");
  const holidays = await call(base, "GET", "/demo-api/holidays?month=2026-10");
  const days: string[] = holidays.json?.days ?? [];
  expect("演示接口 GET /demo-api/holidays?month=2026-10：200，日期都在这个月里且升序", holidays.status === 200 && days.length >= 2 && days.every((day) => day.startsWith("2026-10-")) && JSON.stringify(days) === JSON.stringify([...days].sort()), `${holidays.status}，${days.join("、")}`);
  const badDate = await call(base, "GET", "/demo-api/exchange-rate?date=not-a-date");
  expect("演示接口参数不对：400，说明怎么写", badDate.status === 400 && /YYYY-MM-DD/.test(badDate.json?.error?.message ?? ""), `${badDate.status} ${badDate.json?.error?.message}`);
  await deploy(handle, HTTP_XML, "http 步骤协议");
  const viaStep = await call(base, "GET", "/v1/verify/exchange-rate?date=2026-12-26", { cookie: TOKEN.bob });
  const stepCny = Number(viaStep.json?.rate?.rates?.CNY);
  expect("协议里的 http 步骤经真实出站客户端访问演示接口：接口返回 200，拿到的 CNY 与直接访问一致", viaStep.status === 200 && stepCny === cny, `${viaStep.status}，CNY=${stepCny}，运行号响应头 ${viaStep.headers.get(HEADERS.runId) === null ? "缺失" : "有"}`);
  const outside = await handle.runtime.save({ xml: HTTP_XML.replace(`${ORIGIN}/demo-api/exchange-rate`, `${ORIGIN}/console/api/services`), actor: ALICE });
  const outsideIssue = outside.issues.find((issue) => (issue.detail as { rule?: string } | undefined)?.rule === "URL_ALLOWED");
  expect("出站白名单：地址不在白名单里（同一个服务的 /console/api/）在编译期就被拒", outside.activatable === false && outsideIssue !== undefined, outsideIssue?.message ?? JSON.stringify(outside.issues));
} catch (err) {
  if (err instanceof Error) console.error(err.stack?.split("\n").slice(0, 6).join("\n"));
  record("补充走查跑完了", "fail", `中途中断：${err instanceof Error ? err.message : String(err)}`);
} finally {
  try {
    await handle?.close();
  } catch (err) {
    record("实例关掉了", "fail", `关闭出错：${err instanceof Error ? err.message : String(err)}`);
  }
}
if (handle !== undefined) {
  // 等连接散掉再退出：Windows 上刚关的句柄还没清完就 process.exit 会触发 libuv 的断言
  const after = await settled(beforeStart, 5_000);
  expect("实例关闭之后没有残留的连接与定时器", WATCHED.every((type) => (after[type] ?? 0) <= (beforeStart[type] ?? 0)), `关闭后 ${watchedLeft(after)}`);
  await sleep(200);
}

// ── MySQL 模式启动行：设了 DSP_MYSQL_URL 才跑 ──
const mysqlUrl = process.env.DSP_MYSQL_URL;
if (mysqlUrl === undefined || mysqlUrl === "") {
  skip(
    "MySQL 模式启动行",
    "跳过：没有设 DSP_MYSQL_URL。设了才跑：DSP_MYSQL_URL=mysql://用户:口令@主机:端口/库名 npm run verify:http-extra（库要先建好，五张表自动建；库是空的会种入演示服务，脚本不清库）",
  );
} else {
  let mysql: ConsoleHandle | undefined;
  const beforeMySql = resources();
  try {
    mysql = await startConsole({ port: 0, history: false, mysql: { url: mysqlUrl } });
    const storage = mysql.storage;
    expect(
      "MySQL 模式启动行：startConsole({ mysql }) 起得来，handle.storage.kind 是 mysql，带版本号与五张表名",
      storage.kind === "mysql" && mysql.state.storage === "mysql" && storage.tables.length === 5 && storage.version !== "",
      storage.kind === "mysql" ? `MySQL ${storage.version}，表 ${storage.tables.join("、")}；库里 ${ (await mysql.runtime.registry.listServices()).length } 个服务` : JSON.stringify(storage),
    );
    const login = await call(mysql.url, "POST", "/console/api/login", { body: { userId: "alice" } });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const list = await call(mysql.url, "GET", "/console/api/services", { cookie });
    expect("MySQL 模式的实例：登录发 Cookie，服务列表从库里读出来", login.status === 200 && cookie.startsWith("dsp_session=") && list.status === 200 && Array.isArray(list.json?.services) && list.json.services.length >= 4, `登录 ${login.status}，服务列表 ${list.status}，${list.json?.services?.length} 个`);
  } catch (err) {
    record("MySQL 模式启动行", "fail", `起不来：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try {
      await mysql?.close();
    } catch (err) {
      record("MySQL 实例关掉了", "fail", `关闭出错：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (mysql !== undefined) {
    // 关掉之后等连接与定时器散掉（等连接散掉再退出，见上面）
    const after = await settled(beforeMySql, 8_000);
    expect("MySQL 实例关闭之后没有残留的连接与定时器", WATCHED.every((type) => (after[type] ?? 0) <= (beforeMySql[type] ?? 0)), `关闭后 ${watchedLeft(after)}`);
    await sleep(200);
  }
}

const passedCount = results.filter((item) => item.status === "pass").length;
const failed = results.filter((item) => item.status === "fail");
const skipped = results.filter((item) => item.status === "skip").length;
console.log(`\n${passedCount} 项通过、${failed.length} 项未通过、${skipped} 项跳过${failed.length === 0 ? "" : `；未通过：${failed.map((item) => item.name).join("、")}`}`);
console.log(`逐项结论追加到 verify/http-results-extra.jsonl。`);
process.exit(failed.length === 0 ? 0 : 1);
