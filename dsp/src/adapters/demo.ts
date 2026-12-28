/**
 * 本机演示：样例 01（各大区销售汇总）从保存、激活到接口与 MCP 调用跑通，外加一个嵌套调用它的简报服务。
 *
 * 协议是真正的 XML，经真正的编译器（adapters/compiler.ts）做完整校验并编译成计划；
 * 数据源查询走演示数据源（内置 SQLite，真的执行 SQL，见 demo-sql.ts），数据权限是内存里的假端口。接上平台端口之后，createRuntime 的用法不变。
 *
 * 起法：const demo = await startDemo();  // 监听 127.0.0.1:8787
 *      curl -H "Cookie: dsp_session=alice-token" "http://127.0.0.1:8787/v1/sales/region-summary?months=6&region=east"
 *      await demo.close();
 */
import { DspError } from "../core/errors.ts";
import { createDemoSql } from "./demo-sql.ts";
import type { DemoTableData } from "./demo-sql.ts";
import { FILES_PREFIX } from "../gateway/types.ts";
import type { ToolPorts } from "../platform/ports.ts";
import { BUILTIN_TOOLS } from "../protocol/model.ts";
import type { CheckEnv } from "../protocol/rules.ts";
import type { Actor } from "../registry/types.ts";
import { createCompiler } from "./compiler.ts";
import { startDemoServer } from "./http-server.ts";
import type { DemoServer } from "./http-server.ts";
import { createFakeRuntimePorts, createLocalRenderPort, createLocalSandbox } from "../platform/index.ts";
import type { FakeUsers } from "../platform/index.ts";
import { createRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";

/** 演示服务默认端口；只在 127.0.0.1 上监听。 */
export const DEMO_PORT = 8787;
/** 演示协议的负责人：alice，管理员。 */
export const DEMO_OWNER: Actor = { id: "alice", isAdmin: true, roles: [] };
/** 可登录的用户：alice 是负责人，bob 是销售。令牌是“用户名-token”，放在 Cookie dsp_session 或 Authorization: Bearer 里。 */
export const DEMO_ACCOUNTS: FakeUsers = {
  alice: { token: "alice-token", roles: [], isAdmin: true },
  bob: { token: "bob-token", roles: ["sales"], isAdmin: false },
};

/** 演示用数据源里的两张表。 */
export const DEMO_TABLES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  dws_sales_region_monthly: ["region_code", "month", "sales_amt"],
  dim_sales_target: ["region_code", "target_amt", "year"],
});

/** 演示用的校验环境：一个数据源、两张表、八个内置工具、内置的文本与文件渲染目标；脚本走内置沙箱（已通过隔离自检）；没有出站与大模型。 */
export const DEMO_ENV: CheckEnv = Object.freeze({
  datasources: new Map([["dw_sales", { dialect: "hive", defaultRisk: "internal" as const }]]),
  registeredTables: new Map(Object.entries(DEMO_TABLES).map(([table, columns]) => [table, [...columns]])),
  tools: new Set(BUILTIN_TOOLS),
  renderTargets: new Set(["md", "html", "txt", "csv", "xlsx", "docx", "pptx", "pdf", "parquet", "svg", "png"]),
  credentialSources: new Set<string>(),
  outboundAllow: () => false,
  sandboxVerified: true,
  llmAvailable: false,
  anonymousAllowed: false,
});

// ───────────── 两个演示协议 ─────────────

const SUMMARY = "sales.region.summary";
const BRIEF = "sales.region.brief";

/** 演示协议的 XML，按依赖顺序排列：简报服务嵌套调用各大区销售汇总。 */
export const DEMO_XML: readonly string[] = Object.freeze([
  `<protocol xmlns="urn:dsp:protocol:2" id="${SUMMARY}">
  <meta name="各大区销售汇总" description="按大区汇总近 N 个月销售额、同比与目标达成率" tags="销售,大区"/>

  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="enum" source="d.region.code" label="大区"/>
  </inputs>

  <flow>
    <!-- 同比要用到 12 个月前的数据：这里取全部历史，要展示的月份在下一步筛。
         同一数据源的两张表（月度销售额 + 年度目标）在数据源上关联成一条 SQL（决策 D02），formula 只做筛选与聚合 -->
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <sql><![CDATA[
        SELECT m.region_code, m.month,
               SUM(m.sales_amt) AS sales_amt,
               SUM(m.sales_amt) / LAG(SUM(m.sales_amt), 12) OVER (PARTITION BY m.region_code ORDER BY m.month) - 1 AS yoy,
               MAX(t.target_amt) AS target_amt
        FROM   dws_sales_region_monthly m
        JOIN   dim_sales_target t ON m.region_code = t.region_code AND t.year = year(current_date)
        WHERE  1 = 1
        {{#if inputs.region}} AND m.region_code = {{ inputs.region }}{{/if}}
        GROUP  BY m.region_code, m.month
      ]]></sql>
    </step>

    <step id="summary" tool="formula" from="monthly">
      <filter><![CDATA[ month >= dateFormat(addMonths(date(ctx.now), 1 - inputs.months), "YYYY-MM") ]]></filter>
      <aggregate by="region_code">
        <column func="sum"  field="sales_amt"  as="amount"/>
        <column func="max"  field="target_amt" as="target"/>
        <column func="last" field="yoy" as="yoy" orderBy="month"/>
      </aggregate>
      <derive name="attainment"><![CDATA[ round(amount / target * 12 / inputs.months, 4) ]]></derive>
      <sort by="amount desc"/>
    </step>
  </flow>

  <outputs>
    <output name="items" from="summary"/>
  </outputs>

  <expose>
    <api method="GET" path="/v1/sales/region-summary" rate="120/min"/>
    <mcp tool="sales_region_summary" description="各大区销售汇总、同比与目标达成率"/>
  </expose>

  <tests>
    <case name="default-inputs" label="默认入参：每个大区一行，达成率在 0 到 10 之间">
      <expect from="summary" rowsMin="1" rowsMax="20"/>
      <expect from="summary" field="attainment" between="0,10"/>
    </case>
    <case name="east-6-months" label="只看一个大区、近 6 个月：只有一行">
      <with>
        <param name="region">east</param>
        <param name="months">6</param>
      </with>
      <expect from="summary" rowsMin="1" rowsMax="1"/>
      <expect from="summary" field="region_code" equals="east"/>
    </case>
  </tests>
</protocol>
`,
  `<protocol xmlns="urn:dsp:protocol:2" id="${BRIEF}">
  <meta name="各大区销售简报" description="销售额前三的大区，每天早上八点生成" tags="销售,大区"/>

  <inputs>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
    <param name="region" type="enum" source="d.region.code" label="大区"/>
  </inputs>

  <flow>
    <!-- 嵌套调用：被调协议的输出 items 成为本步骤的产物 -->
    <step id="summary" tool="protocol" timeout="40s">
      <call id="${SUMMARY}" alias="stable"/>
      <arg name="months">{{ inputs.months }}</arg>
      <arg name="region">{{ inputs.region }}</arg>
      <out name="items"/>
    </step>

    <step id="top" tool="formula" from="summary.items">
      <sort by="amount desc"/>
      <limit count="3"/>
    </step>
  </flow>

  <outputs>
    <output name="items" from="top"/>
  </outputs>

  <expose>
    <api method="GET" path="/v1/sales/region-brief"/>
    <schedule cron="0 8 * * *" tz="Asia/Shanghai">
      <arg name="months">3</arg>
    </schedule>
  </expose>

  <tests>
    <case name="default-inputs" label="默认入参：至多三行">
      <expect from="top" rowsMin="1" rowsMax="3"/>
    </case>
  </tests>
</protocol>
`,
]);

// ───────────── 内存里的演示数据 ─────────────

const REGIONS = ["east", "north", "south", "west"] as const;
const BASE: Record<(typeof REGIONS)[number], number> = { east: 1200, north: 800, south: 950, west: 600 };
/** 内置的历史月数：够算最近 24 个月的同比。 */
const HISTORY_MONTHS = 36;

/** 某个月前（0 是当月）的年月标签。 */
function monthLabel(now: Date, monthsAgo: number): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1)).toISOString().slice(0, 7);
}

/** 某个月的销售额：随时间缓涨，带季节起伏。age 从最老的月份数起。 */
function salesOf(region: string, monthsAgo: number): number {
  const age = HISTORY_MONTHS - 1 - monthsAgo;
  const seasonal = 1 + 0.12 * Math.sin(((age % 12) * Math.PI) / 6);
  return Math.round(BASE[region as (typeof REGIONS)[number]] * (1 + 0.006 * age) * seasonal);
}

/** 演示用两张表的数据：四个大区各 36 个月的月度销售；今年与去年的年度目标（今年的比去年高约 4%）。 */
export function demoTableData(now: Date): DemoTableData[] {
  const year = String(now.getUTCFullYear());
  return [
    {
      datasource: "dw_sales",
      name: "dws_sales_region_monthly",
      columns: [{ name: "region_code", type: "string" }, { name: "month", type: "string" }, { name: "sales_amt", type: "number" }],
      rows: REGIONS.flatMap((code) =>
        Array.from({ length: HISTORY_MONTHS }, (_, ago) => ({ region_code: code, month: monthLabel(now, ago), sales_amt: salesOf(code, ago) }))),
    },
    {
      datasource: "dw_sales",
      name: "dim_sales_target",
      columns: [{ name: "region_code", type: "string" }, { name: "target_amt", type: "number" }, { name: "year", type: "string" }],
      rows: REGIONS.flatMap((code) => [
        { region_code: code, target_amt: Math.round(BASE[code] * 12 * 1.08), year },
        { region_code: code, target_amt: Math.round(BASE[code] * 12 * 1.04), year: String(Number(year) - 1) },
      ]),
    },
  ];
}

/** 演示用的工具端口：SQL 在演示数据源上真的执行；数据权限对所有人放行；文件类渲染与脚本沙箱用内置实现。 */
export function createDemoToolPorts(now: () => Date = (): Date => new Date()): ToolPorts {
  const sql = createDemoSql(demoTableData(now()), now);
  return {
    query: { async query(req) { const result = sql.query(req.sql, req.datasource, req.options.maxRows); return { ...result, truncated: false }; } },
    permission: {
      async check(req) { return req.tables.map(({ table }) => ({ table, allowed: true })); },
      // 演示权限放行全部、不做行级重写：原句回传，走的是与内网相同的 authorizeSql 入口。
      async authorizeSql(req) { return { allowed: true, sql: req.sql }; },
    },
    render: createLocalRenderPort(),
    sandbox: createLocalSandbox(),
  };
}

// ───────────── 装配与起服务 ─────────────

export interface DemoRuntimeOptions {
  now?: () => Date;
  users?: FakeUsers;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；下载链接带上它。 */
  basePath?: string;
}

/** 一个装好的演示运行期（内存端口、真正的编译器与演示环境、演示数据）。 */
export function createDemoRuntime(options: DemoRuntimeOptions = {}): Runtime {
  const now = options.now ?? ((): Date => new Date());
  const ports = createFakeRuntimePorts({ users: options.users ?? DEMO_ACCOUNTS, now });
  return createRuntime({
    ports: {
      registryStore: ports.registryStore,
      monitorStore: ports.monitorStore,
      cache: ports.cache,
      rateLimiter: ports.rateLimiter,
      auth: ports.authenticator,
      artifacts: ports.artifacts,
      jobStore: ports.jobStore,
      scheduler: ports.scheduler,
      recorder: ports.recorder,
      tools: createDemoToolPorts(now),
    },
    compiler: createCompiler(DEMO_ENV),
    policy: { anonymousAllowed: false, sandboxVerified: true },
    basePath: options.basePath ?? "",
    toolsOptions: { textRender: { fileUrl: (ref) => `${options.basePath ?? ""}${FILES_PREFIX}${ref.handle}` } },
    now,
  });
}

/** 把演示协议按依赖顺序保存并激活；编译或激活出问题时直接抛错。 */
export async function deployDemos(runtime: Runtime, owner: Actor = DEMO_OWNER): Promise<void> {
  for (const xml of DEMO_XML) {
    const saved = await runtime.save({ xml, actor: owner });
    if (saved.issues.length > 0 || !saved.activatable) {
      throw new DspError({ code: "SEMANTIC", message: "演示协议没有编译通过", detail: { issues: saved.issues.map((issue) => issue.message) } });
    }
    await runtime.activate(saved.serviceId, saved.version, owner);
  }
}

export interface DemoHandle {
  runtime: Runtime;
  server: DemoServer;
  /** 关掉演示服务（内存里的数据随之丢弃）。 */
  close(): Promise<void>;
}

/** 起本机演示：装好运行期、保存并激活演示协议、在 127.0.0.1 上监听。端口默认 8787。 */
export async function startDemo(options: { port?: number; now?: () => Date; basePath?: string } = {}): Promise<DemoHandle> {
  const runtime = createDemoRuntime({ now: options.now, basePath: options.basePath });
  await deployDemos(runtime);
  await runtime.gateway.recoverJobs();
  const server = await startDemoServer(runtime.gateway, options.port ?? DEMO_PORT, { basePath: options.basePath ?? "" });
  return { runtime, server, close: () => server.close() };
}
