/**
 * 控制台的演示种子：账号、服务、版本历史与合成的调用记录。
 *
 * 服务都是真协议，经真编译器保存、验收、激活；调用历史是按作息规律编出来的，启动时直接写进监控存储。
 */
import type { Actor } from "../../registry/types.ts";
import { allSteps } from "../../protocol/graph.ts";
import type { Plan } from "../../protocol/plan.ts";
import type { StepMeta } from "../../core/types.ts";
import type { CallRecord } from "../../runtime-contract.ts";
import { DEMO_XML } from "../demo.ts";
import type { Accounts, ConsoleState } from "./state.ts";
import type { ConsoleUser, Mods } from "./types.ts";
import { loadXml } from "./views.ts";
import { fixTestCase } from "./agent/index.ts";
import type { FixedCase } from "./agent/index.ts";
import { TEMPLATES } from "./agent/templates.ts";
import { CUSTOMERS, prng } from "./demodata.ts";

/** 三个演示账号：负责人（管理员）、销售、评审。令牌是“用户名-token”。 */
export const CONSOLE_ACCOUNTS: Accounts = Object.freeze({
  alice: { token: "alice-token", name: "李敏", title: "数据分析师 · 管理员", roles: [], isAdmin: true },
  bob: { token: "bob-token", name: "赵强", title: "销售", roles: ["sales"], isAdmin: false },
  carol: { token: "carol-token", name: "周妍", title: "数据评审", roles: ["dsp-reviewer"], isAdmin: false },
});

export const OWNER: Actor = { id: "alice", isAdmin: true, roles: [] };

export function usersOf(accounts: Accounts): ConsoleUser[] {
  return Object.entries(accounts).map(([id, account]) => ({ id, name: account.name, title: account.title, isAdmin: account.isAdmin, roles: [...account.roles] }));
}

// ───────────── 服务 ─────────────

/** 跑一次调试，把结果固化成用例：行数；只有一行时再固化第一列的取值（equals 要求每一行都相等）。 */
async function fixedFrom(state: ConsoleState, xml: string, inputs: Record<string, unknown>, label: string): Promise<FixedCase> {
  const result = await state.runtime.runDebug({ xml, inputs, principal: { kind: "caller", caller: { id: OWNER.id, roles: [], isAdmin: true, credentials: {} } } });
  const product = Object.values(result.outputs)[0];
  const table = product !== undefined && typeof product.value === "object" && product.value !== null && "rows" in product.value ? (product.value as { rows: Record<string, unknown>[]; columns: Array<{ name: string }> }) : undefined;
  const first = table?.rows[0];
  const column = table?.columns[0]?.name;
  const fixed: FixedCase = { inputs, label, rowsMin: 1, rowsMax: Math.max(1, table?.rows.length ?? 1) };
  if (table?.rows.length === 1 && first !== undefined && column !== undefined) {
    fixed.field = column;
    fixed.equals = String(first[column]);
  }
  return fixed;
}

/** 演示用的客户名单：三个客户（编码来自 demodata 的客户表），CSV，一行表头。 */
const ROSTER_SAMPLE = `data:text/csv;base64,${Buffer.from("customer_code,customer_name\nC001,示例甲公司\nC002,示例乙公司\nC003,示例丙公司\n", "utf8").toString("base64")}`;

/** 文件入参的演示协议：名单经文件入参解析成表格，在 formula 里与库里的销售数据关联。相对时间用 range 声明，每次调用按当时算。 */
const ROSTER_XML = `<protocol xmlns="urn:dsp:protocol:2" id="sales.customer.roster">
  <meta name="客户名单销售比对" description="上传一份客户名单，返回名单里每个客户近 N 个月的销售额与订单数" tags="销售,名单"/>
  <intent>
    <question>这批客户最近买了多少？</question>
  </intent>
  <inputs>
    <param name="roster" type="file" label="客户名单" required="true" accept="text/csv" fields="customer_code:string,customer_name:string"/>
    <param name="months" type="integer" label="统计月数" default="12" range="1,24"/>
  </inputs>
  <flow>
    <step id="sales" tool="sql" datasource="dw_sales" maxRows="10000" timeout="30s">
      <query>
        <from table="dwd_customer_sales_monthly"/>
        <dim name="customer_code"/>
        <agg func="sum" name="sales_amt"/>
        <agg func="sum" name="order_cnt"/>
        <where>
          <range name="month" grain="month" last="{{ inputs.months }}" format="month"/>
        </where>
      </query>
    </step>
    <step id="matched" tool="formula" from="inputs.roster,sales">
      <join left="inputs.roster" right="sales" on="customer_code" type="left"/>
      <derive name="amount"><![CDATA[ coalesce(sales_amt, 0) ]]></derive>
      <derive name="orders"><![CDATA[ coalesce(order_cnt, 0) ]]></derive>
      <sort by="amount desc"/>
    </step>
  </flow>
  <outputs>
    <output name="items" from="matched"/>
  </outputs>
  <expose>
    <api method="POST" path="/v1/sales/customer-roster" rate="30/min"/>
  </expose>
</protocol>`;

interface Deploy {
  /** 由模板生成时给的槽位；不是模板服务时给 xml。 */
  mods?: Mods;
  xml?: string;
  note: string;
  cases?: FixedCase[];
  activate?: boolean;
}

/** 保存（带验收用例）并按需激活；出问题直接抛错，启动失败好过带着坏数据启动。 */
async function deploy(state: ConsoleState, serviceId: string, options: Deploy): Promise<number> {
  const template = state.templates.get(serviceId);
  let xml = options.xml;
  if (template !== undefined) {
    xml = template.render({ ...template.base, ...(options.mods ?? {}) });
    state.seedMods.set(serviceId, options.mods ?? {});
  }
  if (xml === undefined) throw new Error(`没有可部署的协议：${serviceId}`);
  for (const fixed of options.cases ?? []) xml = fixTestCase(xml, fixed, fixed.name);
  const saved = await state.runtime.save({ xml, actor: OWNER });
  if (saved.issues.length > 0 || !saved.activatable) {
    throw new Error(`演示协议 ${serviceId} 没有编译通过：${saved.issues.map((issue) => issue.message).join("；")}`);
  }
  state.notes.set(`${serviceId}@${saved.version}`, options.note);
  if (options.activate !== false) await state.runtime.activate(serviceId, saved.version, OWNER);
  return saved.version;
}

/** 装配演示服务。顺序有依赖：简报嵌套调用汇总，所以汇总先激活。 */
export async function seedServices(state: ConsoleState): Promise<void> {
  const { regionSummary, customerRank, contactDetail } = TEMPLATES;
  for (const template of [regionSummary, customerRank, contactDetail]) state.templates.set(template.serviceId, template);

  // 各大区销售汇总：v1 只有销售额与同比；v2 加上年度目标与达成率（兼容升级）
  const v1Xml = regionSummary.render({ ...regionSummary.base, attainment: false });
  await deploy(state, regionSummary.serviceId, {
    mods: { attainment: false },
    note: "首版：各大区销售额与同比，默认近 12 个月",
    cases: [await fixedFrom(state, v1Xml, {}, "默认入参：每个大区一行")],
  });
  await deploy(state, regionSummary.serviceId, {
    note: "加上年度目标与达成率；验收用例两组",
    cases: [
      { name: "default-inputs", inputs: {}, label: "默认入参：每个大区一行", rowsMin: 1, rowsMax: 20 },
      { name: "east-6-months", inputs: { region: "east", months: "6" }, label: "只看一个大区、近 6 个月：只有一行", rowsMin: 1, rowsMax: 1, field: "region_code", equals: "east" },
    ],
  });
  state.seedMods.set(regionSummary.serviceId, {});

  // 各大区销售简报：嵌套调用汇总，定时生成
  await deploy(state, "sales.region.brief", { xml: DEMO_XML[1], note: "首版：销售额前三的大区，每天八点生成" });

  // 客户名单销售比对：调用方上传一份客户名单（文件入参），返回名单里每个客户近 N 个月的销售额
  await deploy(state, "sales.customer.roster", {
    xml: ROSTER_XML,
    note: "首版：上传客户名单（CSV），比对近 12 个月销售额",
    cases: [await fixedFrom(state, ROSTER_XML, { roster: ROSTER_SAMPLE }, "上传三个客户的名单（调试固化）")],
  });

  // 客户销售排行：用例里固化了华东区第一名
  // 排行是看板常查的：结果缓存 5 分钟，演示历史里的命中缓存与监控的缓存命中率都落在它身上
  const rankMods = { cache: "300s" };
  const rankXml = customerRank.render({ ...customerRank.base, ...rankMods });
  await deploy(state, customerRank.serviceId, {
    mods: rankMods,
    note: "首版：按客户汇总销售额与订单数，默认取前 10 名；结果缓存 5 分钟",
    cases: [
      { name: "default-inputs", inputs: {}, label: "默认入参：至多 10 行", rowsMin: 1, rowsMax: 10 },
      await fixedFrom(state, rankXml, { region: "east", topN: 1 }, "华东区销售额第一名（调试固化）"),
    ],
  });

  // 客户联系明细：机密草稿，等第二人激活
  const contactXml = contactDetail.render(contactDetail.base);
  await deploy(state, contactDetail.serviceId, {
    note: "首版草稿：含机密列，须第二人激活",
    cases: [await fixedFrom(state, contactXml, { keyword: CUSTOMERS[0]?.name ?? "" }, `按关键字「${CUSTOMERS[0]?.name ?? ""}」查联系人（调试固化）`)],
    activate: false,
  });
}

// ───────────── 合成的调用历史 ─────────────

interface HistorySpec {
  serviceId: string;
  /** 每小时基准调用次数。 */
  base: number;
  elapsed: [number, number];
  errors: Array<[code: CallRecord["errorCode"], percent: number]>;
  /** 每次调用带一条嵌套调用记录。 */
  nested?: string;
}

/** 每个步骤大致返回多少行，按服务与步骤写死。 */
const ROWS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  "sales.region.summary": { monthly: 48, target: 4, summary: 4 },
  "customer.sales.rank": { detail: 24, rank: 10 },
  "sales.region.brief": { summary: 4, top: 3 },
};

const HISTORY: readonly HistorySpec[] = [
  { serviceId: "sales.region.summary", base: 5.5, elapsed: [140, 420], errors: [["INPUT", 1.4], ["RATE", 0.5]] },
  { serviceId: "customer.sales.rank", base: 3.2, elapsed: [160, 520], errors: [["INPUT", 1.1], ["TIMEOUT", 0.3]] },
  { serviceId: "sales.region.brief", base: 1.4, elapsed: [260, 760], errors: [["RATE", 0.6]], nested: "sales.region.summary" },
];

/** 默认合成 7 天：够 7 天以内的监控图看，启动又不慢。 */
export const DEFAULT_HISTORY_DAYS = 7;
/** 最多合成多少天：再多的演示数据没有意义，启动却要等很久（接 MySQL 时逐条写库）。 */
export const MAX_HISTORY_DAYS = 366;

/**
 * 合成多少天的调用历史：没给就是 7 天。不是 1 到 366 的整数直接报错：配置写错了不该悄悄带着错数据启动。
 * 环境变量 DSP_HISTORY_DAYS 由命令行入口读（platform/config.ts），经选项 historyDays 传到这里。
 */
export function historyDaysOf(option: number | undefined): number {
  const days = option ?? DEFAULT_HISTORY_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_HISTORY_DAYS) {
    throw new RangeError(`合成的调用历史天数必须是 1 到 ${MAX_HISTORY_DAYS} 的整数（选项 historyDays 或环境变量 DSP_HISTORY_DAYS），实际是 ${String(option)}`);
  }
  return days;
}

/** 按作息规律：夜里少、上午十点与下午三点多、周末少。小时按上海时间。 */
function diurnal(ms: number): number {
  const hour = new Date(ms + 8 * 3_600_000).getUTCHours();
  const day = new Date(ms + 8 * 3_600_000).getUTCDay();
  const shape = hour < 7 ? 0.15 : hour < 9 ? 0.7 : hour === 10 || hour === 11 || hour === 15 || hour === 16 ? 1.6 : hour < 18 ? 1.2 : hour < 21 ? 0.7 : 0.3;
  return shape * (day === 0 || day === 6 ? 0.45 : 1);
}

/**
 * 长期的缓涨：离现在越远的日子调用越少，30 天、90 天的趋势图上能看出增长。
 * 最近 7 天系数恒为 1，默认那 7 天的合成结果与加这个函数之前逐条相同。
 */
function growth(daysAgo: number): number {
  return 1 - 0.004 * Math.max(0, daysAgo - 7);
}

/** 造每个步骤的运行信息。 */
function stepMetaOf(stepIds: readonly string[], rowsOf: Readonly<Record<string, number>>, elapsed: number, failed: boolean): Record<string, StepMeta> {
  const out: Record<string, StepMeta> = {};
  const share = Math.max(1, Math.floor(elapsed / Math.max(1, stepIds.length)));
  stepIds.forEach((id, index) => {
    if (failed && index === stepIds.length - 1) out[id] = { status: "failed", rows: null, truncated: false, elapsedMs: share, attempts: 1 };
    else out[id] = { status: "ok", rows: rowsOf[id] ?? 4, truncated: false, elapsedMs: share, attempts: 1 };
  });
  return out;
}

function skipped(stepIds: readonly string[]): Record<string, StepMeta> {
  return Object.fromEntries(stepIds.map((id) => [id, { status: "skipped" as const, rows: null, truncated: false, elapsedMs: 0, attempts: 0 }]));
}

/** 近 days 天的调用记录（不含当前小时），写到监控存储。 */
export async function seedHistory(state: ConsoleState, now: Date, days: number = DEFAULT_HISTORY_DAYS): Promise<number> {
  const random = prng(20261226);
  const store = state.runtime.ports.monitorStore;
  const hourMs = 3_600_000;
  const dayMs = 24 * hourMs;
  const end = Math.floor(now.getTime() / hourMs) * hourMs;
  const start = end - days * dayMs;
  const callers = ["bob", "bob", "bob", "alice", "carol", "bob", "alice"];

  const info = new Map<string, { version: number; plan: Plan; steps: string[]; cacheable: boolean }>();
  for (const spec of HISTORY) {
    const service = await state.runtime.registry.get(spec.serviceId);
    if (service?.activeVersion === undefined) throw new Error(`演示服务 ${spec.serviceId} 没有生效版本`);
    const record = await state.runtime.registry.getVersion(spec.serviceId, service.activeVersion);
    if (record?.plan === undefined) throw new Error(`演示服务 ${spec.serviceId} 没有计划`);
    const doc = loadXml(record.xml).doc;
    if (doc === undefined) throw new Error(`演示服务 ${spec.serviceId} 的协议解析不了`);
    // 与网关同一套判断：没配缓存时长、引用了时钟或请求号、结果依赖调用者的版本不会命中缓存，演示历史里也不能有
    const { facts, policies } = record.plan;
    const cacheable = (policies.cacheTtlMs ?? 0) > 0 && !facts.nondeterministic && !facts.dependsOnCaller;
    info.set(spec.serviceId, { version: record.version, plan: record.plan, steps: allSteps(doc).map((step) => step.id), cacheable });
  }

  let count = 0;
  const batch: CallRecord[] = [];
  const flush = async (): Promise<void> => {
    for (const record of batch) await store.append(record);
    batch.length = 0;
  };
  const push = (record: CallRecord): void => {
    batch.push(record);
    count += 1;
  };

  for (const spec of HISTORY) {
    const meta = info.get(spec.serviceId);
    if (meta === undefined) continue;
    const nestedMeta = spec.nested === undefined ? undefined : info.get(spec.nested);
    for (let hour = start; hour < end; hour += hourMs) {
      const expected = spec.base * diurnal(hour) * growth((end - hour) / dayMs);
      let calls = Math.floor(expected);
      if (random() < expected - calls) calls += 1;
      for (let i = 0; i < calls; i++) {
        const startedAt = new Date(hour + Math.floor(random() * hourMs));
        const roll = random();
        const error = spec.errors.find(([, percent]) => roll < percent / 100);
        const elapsed = Math.round(spec.elapsed[0] + random() * (spec.elapsed[1] - spec.elapsed[0]));
        const callerId = callers[Math.floor(random() * callers.length)] ?? "bob";
        const before = error !== undefined && error[0] !== "TIMEOUT";
        const record: CallRecord = {
          runId: `seed-${count + 1}`,
          serviceId: spec.serviceId,
          version: meta.version,
          trigger: "api",
          callerId,
          status: error === undefined ? "ok" : "error",
          startedAt: startedAt.toISOString(),
          endedAt: new Date(startedAt.getTime() + elapsed).toISOString(),
          elapsedMs: elapsed,
          steps: before ? skipped(meta.steps) : stepMetaOf(meta.steps, ROWS[spec.serviceId] ?? {}, elapsed, error !== undefined),
          dbCalls: Object.values(meta.plan.stepIndex).filter((step) => step.tool === "sql").length,
          httpCalls: 0,
        };
        if (error !== undefined) record.errorCode = error[0];
        else if (meta.cacheable && random() < 0.06) record.cached = true;
        push(record);
        if (nestedMeta !== undefined && !before) {
          const inner: CallRecord = {
            runId: `seed-${count + 1}`,
            serviceId: spec.nested ?? "",
            version: nestedMeta.version,
            trigger: "api",
            callerId,
            status: error === undefined ? "ok" : "error",
            startedAt: record.startedAt,
            endedAt: new Date(startedAt.getTime() + Math.round(elapsed * 0.7)).toISOString(),
            elapsedMs: Math.round(elapsed * 0.7),
            steps: stepMetaOf(nestedMeta.steps, ROWS[spec.nested ?? ""] ?? {}, Math.round(elapsed * 0.7), false),
            dbCalls: 2,
            httpCalls: 0,
            callerServiceId: spec.serviceId,
          };
          if (error !== undefined) inner.errorCode = error[0];
          push(inner);
        }
        if (batch.length >= 200) await flush();
      }
    }
    // 每天早上八点（上海时间）的定时触发（简报）
    if (spec.nested !== undefined) {
      for (let day = 0; day <= days; day++) {
        const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - day, 0, 0));
        if (at.getTime() >= end || at.getTime() < start) continue;
        const elapsed = 620;
        push({
          runId: `seed-${count + 1}`, serviceId: spec.serviceId, version: meta.version, trigger: "schedule", callerId: "alice", status: "ok",
          startedAt: at.toISOString(), endedAt: new Date(at.getTime() + elapsed).toISOString(), elapsedMs: elapsed,
          steps: stepMetaOf(meta.steps, ROWS[spec.serviceId] ?? {}, elapsed, false), dbCalls: 0, httpCalls: 0,
        });
        const inner = nestedMeta;
        if (inner !== undefined) {
          push({
            runId: `seed-${count + 1}`, serviceId: spec.nested ?? "", version: inner.version, trigger: "api", callerId: "alice", status: "ok",
            startedAt: at.toISOString(), endedAt: new Date(at.getTime() + 430).toISOString(), elapsedMs: 430,
            steps: stepMetaOf(inner.steps, ROWS[spec.nested ?? ""] ?? {}, 430, false), dbCalls: 2, httpCalls: 0, callerServiceId: spec.serviceId,
          });
        }
      }
    }
  }
  await flush();
  return count;
}

export async function seedConsole(state: ConsoleState, options: { history?: boolean; now?: Date; days?: number } = {}): Promise<void> {
  // 换了持久化存储时库里可能已经有上一次的数据：有服务就不再种，也不灌合成的调用历史；模板照样登记，规则版智能体才认得这些服务
  const existing = await state.runtime.registry.listServices();
  if (existing.length > 0) {
    const { regionSummary, customerRank, contactDetail } = TEMPLATES;
    for (const template of [regionSummary, customerRank, contactDetail]) state.templates.set(template.serviceId, template);
    state.seedMods.set(regionSummary.serviceId, {});
    return;
  }
  await seedServices(state);
  if (options.history !== false) {
    await seedHistory(state, options.now ?? new Date(), historyDaysOf(options.days));
    state.seededHistory = true;
  }
}
