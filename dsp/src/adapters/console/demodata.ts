/**
 * 控制台的演示数据：两个数据源、五张表，内容全是编造的脱敏数据。
 *
 * demo.ts 里的两张表照用；这里补客户月度销售、客户联系人、CRM 活动三张表与 CRM 数据源，
 * 并给出控制台用的校验环境与工具端口。SQL 在演示数据源上真的执行。接上平台端口之后这些都不需要。
 */
import type { Row } from "../../core/table.ts";
import type { EnumValuesProvider } from "../../gateway/types.ts";
import type { FileParserPort, ToolPorts } from "../../platform/ports.ts";
import type { CheckEnv } from "../../protocol/rules.ts";
import { DEMO_ENV, demoTableData } from "../demo.ts";
import { createDemoSql } from "../demo-sql.ts";
import type { DemoTableData } from "../demo-sql.ts";

export type DemoRisk = "low" | "internal" | "secret" | "confidential";

export interface DemoColumn {
  name: string;
  type: string;
  risk?: DemoRisk;
  comment: string;
}

export interface DemoTable {
  name: string;
  comment: string;
  columns: DemoColumn[];
}

export interface DemoDatasource {
  id: string;
  name: string;
  dialect: string;
  defaultRisk: DemoRisk;
  forceReview: boolean;
  description: string;
  tables: DemoTable[];
}

// ───────────── 表的定义 ─────────────

export const CONSOLE_DATASOURCES: readonly DemoDatasource[] = Object.freeze([
  {
    id: "dw_sales",
    name: "营销数仓",
    dialect: "hive",
    defaultRisk: "internal",
    forceReview: false,
    description: "营销域的汇总层与明细层，按天更新",
    tables: [
      {
        name: "dws_sales_region_monthly",
        comment: "各大区月度销售宽表",
        columns: [
          { name: "region_code", type: "string", comment: "大区编码" },
          { name: "month", type: "string", comment: "统计月，格式 yyyy-MM" },
          { name: "sales_amt", type: "number", risk: "internal", comment: "销售额（元）" },
        ],
      },
      {
        name: "dim_sales_target",
        comment: "各大区年度销售目标",
        columns: [
          { name: "region_code", type: "string", comment: "大区编码" },
          { name: "target_amt", type: "number", comment: "年度目标（元）" },
          { name: "year", type: "string", comment: "年度" },
        ],
      },
      {
        name: "dwd_customer_sales_monthly",
        comment: "客户月度销售明细",
        columns: [
          { name: "customer_code", type: "string", comment: "客户编码" },
          { name: "customer_name", type: "string", comment: "客户名称" },
          { name: "region_code", type: "string", comment: "归属大区" },
          { name: "month", type: "string", comment: "统计月，格式 yyyy-MM" },
          { name: "sales_amt", type: "number", comment: "销售额（元）" },
          { name: "order_cnt", type: "number", comment: "订单数" },
        ],
      },
      {
        name: "dwd_customer_contact",
        comment: "客户联系人",
        columns: [
          { name: "customer_code", type: "string", comment: "客户编码" },
          { name: "customer_name", type: "string", comment: "客户名称" },
          { name: "contact_name", type: "string", comment: "联系人姓名" },
          { name: "title", type: "string", comment: "职位" },
          { name: "contact_phone", type: "string", risk: "confidential", comment: "联系电话（机密列）" },
          { name: "last_contact_date", type: "string", comment: "最近联系日期" },
        ],
      },
    ],
  },
  {
    id: "ods_crm",
    name: "CRM 贴源层",
    dialect: "mysql",
    defaultRisk: "internal",
    forceReview: false,
    description: "CRM 系统的贴源同步表，按天全量覆盖",
    tables: [
      {
        name: "ods_crm_activity",
        comment: "市场活动明细",
        columns: [
          { name: "activity_id", type: "string", comment: "活动编号" },
          { name: "customer_code", type: "string", comment: "客户编码" },
          { name: "activity_type", type: "string", comment: "活动类型" },
          { name: "channel", type: "string", comment: "渠道" },
          { name: "activity_date", type: "string", comment: "活动日期" },
          { name: "cost_amt", type: "number", comment: "花费（元）" },
        ],
      },
    ],
  },
]);

/** 控制台用的校验环境：两个数据源、五张表。其余与 demo.ts 相同。 */
export function consoleEnv(): CheckEnv {
  return {
    ...DEMO_ENV,
    datasources: new Map(CONSOLE_DATASOURCES.map((ds) => [ds.id, { dialect: ds.dialect, defaultRisk: ds.defaultRisk, forceReview: ds.forceReview }])),
    registeredTables: new Map(
      CONSOLE_DATASOURCES.flatMap((ds) => ds.tables.map((table) => [table.name, table.columns.map((column) => column.name)] as const)),
    ),
    // 表名 → 数据源：数据源范围收口时按它筛表（决策 D162）
    tableDatasources: new Map(CONSOLE_DATASOURCES.flatMap((ds) => ds.tables.map((table) => [table.name, ds.id] as const))),
  };
}

// ───────────── 编造的数据 ─────────────

/** 确定性伪随机数：同样的种子得到同样的演示数据，截图可复现。 */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const REGIONS = ["east", "north", "south", "west"] as const;
const CUSTOMER_NAMES = [
  "恒远科技", "星海制造", "蓝天物流", "嘉禾贸易", "启明电子", "中原机械", "南方纺织", "天成建材",
  "汇通商贸", "长风能源", "锦绣文旅", "华宇医药", "金石化工", "瑞丰农业", "云启信息", "海川港口",
  "同泰保险", "新元地产", "博雅教育", "正大餐饮", "凌云航空", "四方水务", "广厦装饰", "四海度假",
];
const CONTACT_SURNAMES = ["张", "王", "李", "刘", "陈", "杨", "赵", "黄", "周", "吴", "徐", "孙"];
const CONTACT_GIVEN = ["伟", "芳", "娜", "敏", "静", "磊", "军", "洋", "勇", "艳", "杰", "娟", "涛", "明", "超", "秀英"];
const TITLES = ["采购经理", "财务总监", "总经理", "供应链主管", "市场经理"];
const ACTIVITY_TYPES = ["展会", "上门拜访", "线上直播", "电话营销", "客户答谢会"];
const CHANNELS = ["直销", "渠道", "官网", "企业微信"];

interface Customer {
  code: string;
  name: string;
  region: string;
  weight: number;
}

const CUSTOMERS: readonly Customer[] = Object.freeze(
  CUSTOMER_NAMES.map((name, index) => ({
    code: `C${String(index + 1).padStart(3, "0")}`,
    name,
    region: REGIONS[index % REGIONS.length] ?? "east",
    weight: 0.4 + ((index * 37) % 100) / 70,
  })),
);

function monthLabel(now: Date, monthsAgo: number): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1)).toISOString().slice(0, 7);
}

function dayLabel(now: Date, daysAgo: number): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo)).toISOString().slice(0, 10);
}

/** 客户月度销售：每个客户 36 个月，随时间缓涨并带季节起伏。 */
export function customerSalesRows(now: Date): Row[] {
  const rows: Row[] = [];
  const random = prng(20260101);
  for (const customer of CUSTOMERS) {
    for (let ago = 35; ago >= 0; ago--) {
      const seasonal = 1 + 0.18 * Math.sin(((ago % 12) * Math.PI) / 6);
      const sales = Math.round(90_000 * customer.weight * (1 + 0.008 * (35 - ago)) * seasonal * (0.85 + random() * 0.3));
      rows.push({
        customer_code: customer.code,
        customer_name: customer.name,
        region_code: customer.region,
        month: monthLabel(now, ago),
        sales_amt: sales,
        order_cnt: Math.max(1, Math.round(sales / 12_000)),
      });
    }
  }
  return rows;
}

/** 客户联系人：每个客户两到三位。电话号码是按规则编出来的，不是真实号码。 */
export function customerContactRows(now: Date): Row[] {
  const random = prng(20260202);
  const rows: Row[] = [];
  CUSTOMERS.forEach((customer, index) => {
    const count = 2 + (index % 2);
    for (let i = 0; i < count; i++) {
      const surname = CONTACT_SURNAMES[(index * 3 + i * 5) % CONTACT_SURNAMES.length] ?? "张";
      const given = CONTACT_GIVEN[(index * 7 + i * 3) % CONTACT_GIVEN.length] ?? "伟";
      rows.push({
        customer_code: customer.code,
        customer_name: customer.name,
        contact_name: `${surname}${given}`,
        title: TITLES[(index + i) % TITLES.length] ?? "采购经理",
        contact_phone: `139${String(10000000 + ((index * 131 + i * 17) % 89999999)).padStart(8, "0")}`,
        last_contact_date: dayLabel(now, Math.floor(random() * 60)),
      });
    }
  });
  return rows;
}

/** 市场活动：最近 180 天，约 500 条。 */
export function crmActivityRows(now: Date): Row[] {
  const random = prng(20260303);
  const rows: Row[] = [];
  for (let i = 0; i < 520; i++) {
    const customer = CUSTOMERS[Math.floor(random() * CUSTOMERS.length)] ?? CUSTOMERS[0]!;
    rows.push({
      activity_id: `A${String(i + 1).padStart(4, "0")}`,
      customer_code: customer.code,
      activity_type: ACTIVITY_TYPES[Math.floor(random() * ACTIVITY_TYPES.length)] ?? "展会",
      channel: CHANNELS[Math.floor(random() * CHANNELS.length)] ?? "直销",
      activity_date: dayLabel(now, Math.floor(random() * 180)),
      cost_amt: Math.round(800 + random() * 42_000),
    });
  }
  return rows.sort((a, b) => String(a.activity_date).localeCompare(String(b.activity_date)));
}

// ───────────── 查询端口 ─────────────

/** 三张新表的数据生成器。 */
const ROWS: Readonly<Record<string, (now: Date) => Row[]>> = {
  dwd_customer_sales_monthly: customerSalesRows,
  dwd_customer_contact: customerContactRows,
  ods_crm_activity: crmActivityRows,
};

/** 一张演示表的数据：三张新表在这里生成，两张宽表来自 demo.ts；不是演示表时为 undefined。 */
export function demoRowsOf(table: string, now: Date): readonly Row[] | undefined {
  const generate = ROWS[table];
  return generate === undefined ? demoTableData(now).find((data) => data.name === table)?.rows : generate(now);
}

/**
 * 控制台用的工具端口：五张演示表装进演示数据源，SQL 真的执行（见 ../demo-sql.ts）；数据权限对所有人放行。
 * 查了不属于这个数据源的表会被拒绝，和真实数据源一样。文件入参的解析器由对接层给（files）。
 */
/** 机密列清单：表名 → 机密列名集合（演示数据权限按它拦截非管理员/非评审读取）。 */
export function confidentialColumns(): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const ds of CONSOLE_DATASOURCES) for (const table of ds.tables) {
    const cols = table.columns.filter((column) => column.risk === "confidential").map((column) => column.name);
    if (cols.length > 0) out.set(table.name, new Set(cols));
  }
  return out;
}

/** 调用者是否有跨机密列权限（管理员或 dsp-reviewer；owner 定时触发按服务权限走）。 */
export function canReadConfidential(principal: { kind: string; caller?: { isAdmin: boolean; roles: readonly string[] } }): boolean {
  if (principal.kind !== "caller" || principal.caller === undefined) return true;
  return principal.caller.isAdmin || principal.caller.roles.includes("dsp-reviewer");
}

/** 本次查询要读的机密列（表.列）；没有返回 undefined。 */
export function confidentialDenied(tables: Array<{ table: string; columns: string[] }>, principal: Parameters<typeof canReadConfidential>[0]): string | undefined {
  if (canReadConfidential(principal)) return undefined;
  const known = confidentialColumns();
  for (const { table, columns } of tables) {
    const secret = known.get(table);
    if (secret === undefined) continue;
    const wanted = columns.length === 0 ? ["*"] : columns;
    const hit = wanted.find((column) => column === "*" || secret.has(column));
    if (hit !== undefined) return `${table}.${hit === "*" ? [...secret].join("/") : hit}`;
  }
  return undefined;
}

export function createConsoleToolPorts(now: () => Date = (): Date => new Date(), files?: FileParserPort): ToolPorts {
  const at = now();
  const tables: DemoTableData[] = CONSOLE_DATASOURCES.flatMap((ds) =>
    ds.tables.flatMap((table) => {
      const rows = demoRowsOf(table.name, at);
      return rows === undefined ? [] : [{ datasource: ds.id, name: table.name, columns: table.columns.map((column) => ({ name: column.name, type: column.type })), rows }];
    }));
  const sql = createDemoSql(tables, now);
  return {
    // 演示查询按「多取一行」判断截断（LIMIT 到请求的行数），所以源侧截断标记恒为 false；
    // 返回的表格可能多一行，由 sql 工具自己判断。
    query: { async query(req) { const result = sql.query(req.sql, req.datasource, req.options.maxRows); return { ...result, truncated: false }; } },
    permission: {
      async check(req) {
        const denied = confidentialDenied(req.tables, req.principal);
        return req.tables.map(({ table }) => denied !== undefined && denied.startsWith(`${table}.`)
          ? { table, allowed: false, reason: `机密列 ${denied} 仅管理员或评审角色可读取` }
          : { table, allowed: true });
      },
      // 演示权限放行其余表且不做行级重写：原句回传，走的是与内网相同的 authorizeSql 入口。
      async authorizeSql(req) {
        const denied = confidentialDenied(req.tables, req.principal);
        return denied === undefined ? { allowed: true, sql: req.sql } : { allowed: false, denyReason: `机密列 ${denied} 仅管理员或评审角色可读取` };
      },
    },
    ...(files === undefined ? {} : { files }),
  };
}

/**
 * 演示里的枚举维度取值：入参 enum 的 source → 取值。内网由语义平台的维度给（platform.enumValues）；
 * 这里给了一份，本机的枚举入参和内网一样校验取值，清单外的值被拒。
 */
export function consoleEnumValues(): EnumValuesProvider {
  return async (source) => (source === "d.region.code" ? [...REGIONS] : undefined);
}

export { CUSTOMERS, REGIONS as REGION_CODES };
