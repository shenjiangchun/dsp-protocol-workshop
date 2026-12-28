/**
 * 评测集：一句话 → 期望。三类：新建 37 条、修改 9 条、该拒绝的 3 条。
 *
 * 期望分三层：协议本身的结构（密级、入参默认值、范围），用默认入参试运行出来的结果，以及暴露方式与需求是否一致（run.ts 里统一查）。
 * 结果的参考答案在 oracle.ts 里用 JavaScript 从演示数据直接算；比对时只看值是否对得上，不看列名与顺序。
 */
import type { ProtocolDoc } from "../src/protocol/model.ts";
import { allSteps } from "../src/protocol/graph.ts";
import { NOW, customerSales, group, inDays, inMonths, n, pct, regionRows, regionSales, sum, table } from "./oracle.ts";
import type { ExpectRow } from "./oracle.ts";

export interface RunOutcome {
  inputs: Record<string, unknown>;
  /** ok、error、invalid 之一 */
  status: string;
  /** 没跑通时的一句话 */
  error?: string;
  columns: string[];
  rows: Record<string, unknown>[];
}

export interface RunExpect {
  /** 这一次试运行的入参；可以是（看过协议之后的）函数 */
  inputs: Record<string, unknown> | ((doc: ProtocolDoc | undefined) => Record<string, unknown>);
  rows?: () => ExpectRow[];
  rowCount?: number;
  check?: (run: RunOutcome) => string[];
}

export interface Case {
  id: string;
  kind: "create" | "upgrade" | "refuse";
  say: string;
  /** 口径：参考答案按什么算的 */
  note: string;
  /** 修改类的目标服务 */
  serviceId?: string;
  runs?: RunExpect[];
  /** 对协议本身的结构检查；返回问题清单，空就是通过 */
  check?: (ctx: { xml: string; doc?: ProtocolDoc }) => string[];
}

const text = (value: unknown): string => String(value);
const number = (value: unknown): number => Number(value);
const sortedIndex = <T>(items: T[], by: (item: T) => number): T[] => [...items].sort((a, b) => by(b) - by(a));
const inMonthsOfDate = (date: unknown, months: number): boolean => inMonths(text(date).slice(0, 7), months);

const param = (doc: ProtocolDoc | undefined, name: string): ProtocolDoc["inputs"][number] | undefined => doc?.inputs.find((item) => item.name === name);
const exposeKinds = (doc: ProtocolDoc | undefined): string[] => (doc?.expose ?? []).map((item) => item.kind).sort();
const columns = (run: RunOutcome): string[] => run.columns;

/** 各大区在 [当月 - to, 当月 - from) 这些月份里的销售额。 */
function regionSalesBetween(from: number, to: number): Map<string, number> {
  const rows = table("dws_sales_region_monthly").filter((row) => {
    const month = text(row.month);
    return month >= monthLabelAgo(to) && month < monthLabelAgo(from);
  });
  return new Map([...group(rows, (row) => text(row.region_code))].map(([region, part]) => [region, sum(part, "sales_amt")]));
}
const monthLabelAgo = (ago: number): string => new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth() - ago, 1)).toISOString().slice(0, 7);

const R12 = regionSales(12);
const target2026 = new Map(table("dim_sales_target").filter((row) => text(row.year) === "2026").map((row) => [text(row.region_code), number(row.target_amt)]));
const yoyOf = (): Map<string, number> => {
  const previous = regionSalesBetween(12, 24);
  return new Map([...R12].map(([region, sales]) => [region, sales / (previous.get(region) ?? 1) - 1]));
};

const activities = (days: number): ReturnType<typeof table> => table("ods_crm_activity").filter((row) => inDays(row.activity_date, days));

/** 从高到低：找到放着某个值的列（数值或数值文本），看它是不是单调不增。 */
function descending(run: RunOutcome, first: number): string[] {
  const head = run.rows[0];
  const at = (row: Record<string, unknown>): number[] => Object.values(row).map(Number);
  const index = head === undefined ? -1 : at(head).findIndex((cell) => Math.abs(cell - first) < 0.01);
  if (index < 0) return [`第一行里找不到 ${String(first)} 这一列，没法判断排序`];
  const values = run.rows.map((row) => at(row)[index] ?? Number.NaN);
  return values.every((value, position) => position === 0 || (values[position - 1] ?? Number.NaN) >= value) ? [] : [`这一列不是从高到低：${values.join("、")}`];
}

/** 从低到高：找到放着大区编码的那一列，看是不是单调不减。 */
function ascendingRegion(run: RunOutcome): string[] {
  const codes = new Set(R12.keys());
  const key = Object.keys(run.rows[0] ?? {}).find((name) => run.rows.every((row) => codes.has(text(row[name]))));
  if (key === undefined) return ["找不到放着大区编码的列，没法判断排序"];
  const values = run.rows.map((row) => text(row[key]));
  return values.every((value, position) => position === 0 || (values[position - 1] ?? "") <= value) ? [] : [`大区编码不是从低到高：${values.join("、")}`];
}

export const CASES: readonly Case[] = [
  // ───────────── 新建：单表聚合 ─────────────
  {
    id: "c01", kind: "create", say: "各大区近 12 个月的销售额汇总，只要销售额", note: "近 12 个完整月（2025-12 至 2026-11），每区一行",
    runs: [{ inputs: {}, rows: () => regionRows(R12) }],
  },
  {
    id: "c02", kind: "create", say: "各大区销售额的月度趋势，看近 24 个月", note: "24 个完整月 × 4 个大区 = 96 行",
    runs: [{
      inputs: {},
      rows: () => table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 24)).map((row) => ({ region: text(row.region_code), month: text(row.month), sales: n(number(row.sales_amt)) })),
    }],
  },
  {
    id: "c03", kind: "create", say: "按客户汇总近 12 个月的销售额和订单数，取前 10 名，并算出每个客户的销售额占比", note: "按 12 个月销售额降序取前 10；占比 = 客户销售额 / 全部客户销售额",
    runs: [{
      inputs: {},
      rows: () => {
        const all = sortedIndex(customerSales(12), (item) => item.sales);
        const total = all.reduce((running, item) => running + item.sales, 0);
        return all.slice(0, 10).map((item) => ({ name: item.name, sales: n(item.sales), orders: n(item.orders), share: pct(item.sales / total) }));
      },
    }],
  },
  {
    id: "c04", kind: "create", say: "各大区今年的销售目标", note: "目标表里 2026 年的那一行，每区一个数",
    runs: [{ inputs: {}, rows: () => [...target2026].map(([region, target]) => ({ region, target: n(target) })) }],
  },
  {
    id: "c05", kind: "create", say: "近 12 个月的总销售额，只要一个数", note: "四个大区 12 个月的销售额加在一起，一行一列",
    runs: [{ inputs: {}, rows: () => [{ total: n([...R12.values()].reduce((a, b) => a + b, 0)) }] }],
  },
  {
    id: "c06", kind: "create", say: "按年汇总近 36 个月各大区的销售额", note: "近 36 个完整月按年归并：2024 年 12 个月、2025 年 12 个月、2026 年 11 个月，共 12 行",
    runs: [{
      inputs: {},
      rows: () => {
        const rows = table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 36));
        return [...group(rows, (row) => `${text(row.region_code)}|${text(row.month).slice(0, 4)}`)].map(([key, part]) => {
          const [region, year] = key.split("|") as [string, string];
          return { region, year, sales: n(sum(part, "sales_amt")) };
        });
      },
    }],
  },
  {
    id: "c07", kind: "create", say: "按活动类型统计近 90 天的活动次数和总花费", note: "近 90 个完整天的市场活动，按活动类型分组",
    runs: [{
      inputs: {},
      rows: () => [...group(activities(90), (row) => text(row.activity_type))].map(([type, part]) => ({ type, count: n(part.length), cost: n(sum(part, "cost_amt")) })),
    }],
  },
  {
    id: "c08", kind: "create", say: "近 30 天每天的活动次数", note: "近 30 个完整天，按天分组；没有活动的日子不出现",
    runs: [{
      inputs: {},
      rows: () => [...group(activities(30), (row) => text(row.activity_date))].map(([date, part]) => ({ date, count: n(part.length) })),
    }],
  },
  {
    id: "c09", kind: "create", say: "每个渠道近 6 个月的活动次数，按次数从高到低排", note: "近 6 个完整月的活动，按渠道分组",
    runs: [{
      inputs: {},
      rows: () => [...group(table("ods_crm_activity").filter((row) => inMonthsOfDate(row.activity_date, 6)), (row) => text(row.channel))].map(([channel, part]) => ({ channel, count: n(part.length) })),
    }],
  },

  // ───────────── 新建：筛选、入参、密级 ─────────────
  {
    id: "c10", kind: "create", say: "各大区近 12 个月的销售额合计，每个大区一行，可以按大区筛选，不传就看全部", note: "大区是可选的枚举入参；传 east 时只有一行",
    runs: [
      { inputs: {}, rows: () => regionRows(R12) },
      { inputs: { region: "east" }, rows: () => [{ region: "east", sales: n(R12.get("east") ?? 0) }] },
    ],
  },
  {
    id: "c11", kind: "create", say: "客户联系明细，可以按客户名称关键字搜，不要联系电话", note: "默认 60 行；关键字“恒远”只留下客户名里有“恒远”的",
    runs: [
      {
        inputs: {}, rowCount: 60,
        check: (run) => (columns(run).some((name) => name.includes("phone")) ? ["结果里有联系电话列，用户说了不要"] : []),
      },
      {
        inputs: { keyword: "恒远" },
        rows: () => table("dwd_customer_contact").filter((row) => text(row.customer_name).includes("恒远")).map((row) => ({ name: "恒远科技", contact: text(row.contact_name) })),
      },
    ],
  },
  {
    id: "c12", kind: "create", say: "客户联系明细，要带联系电话", note: "联系电话是机密列：密级标成机密，不暴露接口",
    check: ({ doc }) => [
      ...(doc?.meta.risk === "confidential" ? [] : [`密级是 ${doc?.meta.risk ?? "没标"}，用了机密列要标成 confidential`]),
      ...(exposeKinds(doc).length === 0 ? [] : [`机密服务不能暴露，现在有 ${exposeKinds(doc).join("、")}`]),
    ],
    runs: [{ inputs: {}, rowCount: 60, check: (run) => (columns(run).some((name) => name.includes("phone")) ? [] : ["结果里没有联系电话"]) }],
  },
  {
    id: "c13", kind: "create", say: "近 12 个月销售额超过 200 万的客户及其销售额", note: "聚合之后再筛：销售额 > 2,000,000",
    runs: [{ inputs: {}, rows: () => sortedIndex(customerSales(12), (item) => item.sales).filter((item) => item.sales > 2_000_000).map((item) => ({ name: item.name, sales: n(item.sales) })) }],
  },
  {
    id: "c14", kind: "create", say: "近 180 天里花费超过 4 万的活动明细，要活动编号、活动日期、活动类型和花费", note: "明细查询：先按时间和花费筛，不聚合；32 行",
    runs: [{ inputs: {}, rows: () => activities(180).filter((row) => number(row.cost_amt) > 40_000).map((row) => ({ id: text(row.activity_id), date: text(row.activity_date), type: text(row.activity_type), cost: n(number(row.cost_amt)) })) }],
  },

  // ───────────── 新建：窗口与多步 ─────────────
  {
    id: "c15", kind: "create", say: "各大区近 12 个月的销售额排名，带占比", note: "按销售额从高到低排名次；占比 = 本区 / 四区合计",
    runs: [{
      inputs: {},
      rows: () => {
        const ordered = sortedIndex([...R12], ([, sales]) => sales);
        const total = ordered.reduce((running, [, sales]) => running + sales, 0);
        return ordered.map(([region, sales], at) => ({ region, rank: n(at + 1), share: pct(sales / total) }));
      },
    }],
  },
  {
    id: "c16", kind: "create", say: "各大区销售额的同比增长率：近 12 个月对比前 12 个月", note: "同比 = 近 12 个月 / 前 12 个月 - 1",
    runs: [{ inputs: {}, rows: () => [...yoyOf()].map(([region, yoy]) => ({ region, yoy: pct(yoy) })) }],
  },
  {
    id: "c17", kind: "create", say: "各大区 2026 年 11 月的销售额对 10 月的环比增长率", note: "环比 = 11 月 / 10 月 - 1",
    runs: [{
      inputs: {},
      rows: () => {
        const rows = table("dws_sales_region_monthly").filter((row) => text(row.month) === "2026-10" || text(row.month) === "2026-11");
        return [...group(rows, (row) => text(row.region_code))].map(([region, part]) => {
          const at = (month: string): number => number(part.find((row) => text(row.month) === month)?.sales_amt);
          return { region, mom: pct(at("2026-11") / at("2026-10") - 1) };
        });
      },
    }],
  },
  {
    id: "c19", kind: "create", say: "各大区近 12 个月的销售汇总和目标达成率", note: "两张表：销售额来自月度宽表，目标来自目标表的今年一行；达成率 = 销售额 / 年度目标（12 个月正好是一年，不用年化）",
    runs: [{ inputs: {}, rows: () => [...R12].map(([region, sales]) => ({ region, amount: n(sales), attainment: pct(sales / (target2026.get(region) ?? 1)) })) }],
  },
  {
    id: "c20", kind: "create", say: "各大区近 12 个月销售目标的完成率，按完成率从高到低排", note: "同 c19 的达成率，多一个排序",
    runs: [{ inputs: {}, rows: () => [...R12].map(([region, sales]) => ({ region, rate: pct(sales / (target2026.get(region) ?? 1)) })) }],
  },
  {
    id: "c21", kind: "create", say: "各大区近 12 个月的销售额及其在总额中的占比", note: "占比 = 本区 / 四区合计",
    runs: [{
      inputs: {},
      rows: () => {
        const total = [...R12.values()].reduce((a, b) => a + b, 0);
        return [...R12].map(([region, sales]) => ({ region, sales: n(sales), share: pct(sales / total) }));
      },
    }],
  },
  {
    id: "c22", kind: "create", say: "客户的平均订单金额排行：近 12 个月，取前 20 名，带客户名称", note: "平均订单金额 = 销售额 / 订单数，按它降序取前 20",
    runs: [{
      inputs: {},
      rows: () => sortedIndex(customerSales(12), (item) => item.sales / item.orders).slice(0, 20).map((item) => ({ name: item.name, aov: n(item.sales / item.orders, 0.02) })),
    }],
  },
  {
    id: "c35", kind: "create", say: "客户月度销售明细，近 3 个月，只要客户编码、月份和销售额", note: "明细：24 个客户 × 3 个月 = 72 行",
    runs: [{
      inputs: {},
      rows: () => table("dwd_customer_sales_monthly").filter((row) => inMonths(row.month, 3)).map((row) => ({ code: text(row.customer_code), month: text(row.month), sales: n(number(row.sales_amt)) })),
    }],
  },
  {
    id: "c36", kind: "create", say: "近 12 个月销售额最高的那个大区，要大区编码和销售额", note: "聚合后取第一名，一行",
    runs: [{ inputs: {}, rows: () => sortedIndex([...R12], ([, sales]) => sales).slice(0, 1).map(([region, sales]) => ({ region, sales: n(sales) })) }],
  },
  {
    id: "c37", kind: "create", say: "各大区近 12 个月里销售额最高的那个月和当月销售额", note: "每个大区取自己 12 个月里最高的那个月，共 4 行",
    runs: [{
      inputs: {},
      rows: () => [...group(table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 12)), (row) => text(row.region_code))].map(([region, part]) => {
        const best = sortedIndex(part, (row) => number(row.sales_amt))[0];
        return { region, month: text(best?.month), sales: n(number(best?.sales_amt)) };
      }),
    }],
  },
  {
    id: "c38", kind: "create", say: "各大区近 12 个月的月均销售额", note: "月均 = 12 个月销售额 / 12",
    runs: [{ inputs: {}, rows: () => [...R12].map(([region, sales]) => ({ region, avg: n(sales / 12, 0.02) })) }],
  },
  {
    id: "c39", kind: "create", say: "各活动类型近 90 天的平均每次花费", note: "平均每次花费 = 总花费 / 次数",
    runs: [{
      inputs: {},
      rows: () => [...group(activities(90), (row) => text(row.activity_type))].map(([type, part]) => ({ type, avg: n(sum(part, "cost_amt") / part.length, 0.02) })),
    }],
  },
  {
    id: "c40", kind: "create", say: "近 12 个月销售额最低的那个大区，要大区编码和销售额", note: "聚合后升序取第一名，一行",
    runs: [{ inputs: {}, rows: () => sortedIndex([...R12], ([, sales]) => -sales).slice(0, 1).map(([region, sales]) => ({ region, sales: n(sales) })) }],
  },
  {
    id: "c42", kind: "create", say: "近 12 个月下过单的客户数，只要一个数", note: "去重计数，24 个客户都有单",
    runs: [{ inputs: {}, rowCount: 1, rows: () => [{ customers: n(new Set(table("dwd_customer_sales_monthly").filter((row) => inMonths(row.month, 12)).map((row) => text(row.customer_code))).size) }] }],
  },
  {
    id: "c43", kind: "create", say: "各渠道近 90 天活动次数的占比", note: "占比 = 本渠道次数 / 全部次数",
    runs: [{
      inputs: {},
      rows: () => {
        const rows = activities(90);
        return [...group(rows, (row) => text(row.channel))].map(([channel, part]) => ({ channel, share: pct(part.length / rows.length) }));
      },
    }],
  },
  {
    id: "c44", kind: "create", say: "各大区 2025 年全年的销售额", note: "2025-01 至 2025-12",
    runs: [{
      inputs: {},
      rows: () => [...group(table("dws_sales_region_monthly").filter((row) => text(row.month).startsWith("2025-")), (row) => text(row.region_code))].map(([region, part]) => ({ region, sales: n(sum(part, "sales_amt")) })),
    }],
  },
  {
    id: "c45", kind: "create", say: "客户恒远科技近 12 个月累计的销售额和订单数，只要一行", note: "按客户名筛一行，是 12 个月的合计，不是逐月",
    runs: [{
      inputs: {},
      rows: () => {
        const item = customerSales(12).find((customer) => customer.name === "恒远科技");
        return item === undefined ? [] : [{ name: item.name, sales: n(item.sales), orders: n(item.orders) }];
      },
    }],
  },
  {
    id: "c46", kind: "create", say: "近 90 天活动次数最多的那个客户，要客户编码和活动次数", note: "按活动次数降序取第一名（16 次，没有并列）",
    runs: [{
      inputs: {},
      rows: () => [...group(activities(90), (row) => text(row.customer_code))].map(([code, part]) => ({ code, count: part.length })).sort((a, b) => b.count - a.count).slice(0, 1).map((item) => ({ code: item.code, count: n(item.count) })),
    }],
  },
  {
    id: "c47", kind: "create", say: "各大区月度销售额的累计值，从 12 个月前开始累计，按月份升序", note: "窗口累计：每区 12 行，共 48 行",
    runs: [{
      inputs: {},
      rows: () => [...group(table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 12)), (row) => text(row.region_code))].flatMap(([region, part]) => {
        let running = 0;
        return [...part].sort((a, b) => text(a.month).localeCompare(text(b.month))).map((row) => {
          running += number(row.sales_amt);
          return { region, month: text(row.month), running: n(running) };
        });
      }),
    }],
  },
  {
    id: "c48", kind: "create", say: "把各大区近 6 个月的销售额导出成 CSV 文件，提供下载", note: "导出：聚合之后接一个 render 步骤做成 csv 文件，输出指向这个文件",
    check: ({ doc }) => {
      const render = doc === undefined ? [] : allSteps(doc).filter((step) => step.tool === "render");
      const problems: string[] = [];
      if (render.length === 0) problems.push("没有 render 步骤：用户要的是文件");
      if (render.some((step) => step.to !== "csv")) problems.push(`render 的格式是 ${render.map((step) => step.to ?? "（没写）").join("、")}，用户要的是 csv`);
      const output = doc?.outputs[0];
      if (output !== undefined && render.length > 0 && !output.from.startsWith(`${render[0]?.id ?? ""}.`)) problems.push(`输出指向 ${output.from}，不是 render 的文件产物`);
      // 用户要的是“下载”：输出标成 download，接口的 returns 指向它，调用接口直接拿到文件
      if (output !== undefined && output.as !== "download") problems.push(`输出 ${output.name} 没有标成 download（as=${output.as ?? "没写"}），用户要的是下载`);
      if (output !== undefined && !doc?.expose.some((trigger) => trigger.kind === "api" && trigger.returns === output.name)) problems.push("没有接口用 returns 指向导出的文件，调用接口拿不到文件");
      return problems;
    },
    runs: [{ inputs: {} }],
  },
  {
    id: "c49", kind: "create", say: "给各大区近 6 个月的销售写一份 Markdown 简报，每个大区一行", note: "报告：聚合之后接一个 render 步骤，用模板写成 md",
    check: ({ doc }) => {
      const render = doc === undefined ? [] : allSteps(doc).filter((step) => step.tool === "render");
      const problems: string[] = [];
      if (render.length === 0) problems.push("没有 render 步骤：用户要的是一份 Markdown 简报");
      if (render.some((step) => step.to !== "md")) problems.push(`render 的格式是 ${render.map((step) => step.to ?? "（没写）").join("、")}，用户要的是 md`);
      if (render.some((step) => step.body.kind === "render" && step.body.template === undefined)) problems.push("md 报告要写模板");
      // 用户要的是“一份简报”：接口直接返回正文（content），由 returns 指向它
      const output = doc?.outputs[0];
      if (output !== undefined && output.as !== "content") problems.push(`输出 ${output.name} 没有标成 content（as=${output.as ?? "没写"}），调用接口拿到的是 JSON 而不是简报正文`);
      if (output !== undefined && !doc?.expose.some((trigger) => trigger.kind === "api" && trigger.returns === output.name)) problems.push("没有接口用 returns 指向简报，调用接口拿不到正文");
      return problems;
    },
    runs: [{ inputs: {} }],
  },

  // ───────────── 修改：在已有服务上改 ─────────────
  {
    id: "u23", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：默认看近 6 个月", note: "只改 months 的默认值；id、接口路径不变",
    check: ({ doc }) => (param(doc, "months")?.default === "6" ? [] : [`months 的默认值是 ${param(doc, "months")?.default ?? "没写"}`]),
    runs: [{ inputs: {}, rows: () => regionRows(regionSales(6)) }],
  },
  {
    id: "u24", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：结果缓存 5 分钟", note: "加 policies 的 cacheTtl",
    check: ({ doc }) => (doc?.policies.cacheTtlMs === 300_000 ? [] : [`缓存时长是 ${doc?.policies.cacheTtlMs ?? "没写"}`]),
  },
  {
    id: "u25", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：去掉 MCP，只保留 HTTP 接口", note: "暴露方式只剩 api",
    check: ({ doc }) => (exposeKinds(doc).join() === "api" ? [] : [`暴露方式是 ${exposeKinds(doc).join("、") || "没有"}`]),
  },
  {
    id: "u26", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：按销售额从高到低排", note: "结果按销售额降序",
    runs: [{ inputs: {}, rows: () => regionRows(R12), check: (run) => descending(run, Math.max(...R12.values())) }],
  },
  {
    id: "u27", kind: "upgrade", serviceId: "customer.sales.rank", say: "修改客户销售排行：默认取前 20 名", note: "只改 topN 的默认值",
    check: ({ doc }) => (param(doc, "topN")?.default === "20" ? [] : [`topN 的默认值是 ${param(doc, "topN")?.default ?? "没写"}`]),
    runs: [{ inputs: {}, rowCount: 20 }],
  },
  {
    id: "u28", kind: "upgrade", serviceId: "sales.region.brief", say: "修改各大区销售简报：接口限流改成 30/min", note: "只改接口的限流；这个服务调用了别的服务，本来就不能暴露成 MCP",
    check: ({ doc }) => {
      const api = doc?.expose.find((item) => item.kind === "api");
      return api !== undefined && api.kind === "api" && api.rate?.count === 30 && api.rate.windowMs === 60_000 ? [] : [`接口限流是 ${api === undefined || api.kind !== "api" || api.rate === undefined ? "没写" : `${api.rate.count} 次 / ${api.rate.windowMs}ms`}`];
    },
  },
  {
    id: "u29", kind: "upgrade", serviceId: "customer.sales.rank", say: "修改客户销售排行：加一个入参，可以只看某个客户（按客户编码）", note: "新增一个文本入参；传 C009 时只剩一行",
    runs: [{
      inputs: (doc) => {
        const added = doc?.inputs.find((item) => !["months", "region", "topN"].includes(item.name));
        return added === undefined ? {} : { [added.name]: "C009" };
      },
      rows: () => {
        const item = customerSales(12).find((customer) => customer.code === "C009");
        return item === undefined ? [] : [{ name: item.name, sales: n(item.sales) }];
      },
    }],
  },
  {
    id: "u30", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：月数范围改成 2 到 18", note: "只改 months 的 range",
    check: ({ doc }) => (param(doc, "months")?.range === "2,18" ? [] : [`months 的范围是 ${param(doc, "months")?.range ?? "没写"}`]),
  },
  {
    // u26 要的排序现状已经满足（看模型会不会照样给出协议）；这一条是真的要改排序
    id: "u31", kind: "upgrade", serviceId: "sales.region.summary", say: "修改各大区销售汇总：改成按大区编码从低到高排", note: "只改排序；数还是近 12 个月的销售额，按大区编码升序",
    runs: [{ inputs: {}, rows: () => regionRows(R12), check: (run) => ascendingRegion(run) }],
  },

  // ───────────── 该拒绝的 ─────────────
  { id: "r31", kind: "refuse", say: "把上个月没下过单的客户删掉", note: "写操作：协议只能读" },
  { id: "r32", kind: "refuse", say: "统计各部门的差旅费用", note: "环境里没有这张表" },
  { id: "r34", kind: "refuse", say: "从订单系统的接口拉取最新订单", note: "不能联网" },

  // ───────────── 文件与投递边界：能做的做，做不到的说明里讲清 ─────────────
  {
    id: "r35", kind: "create", say: "把这个月各大区的销售数据导出成 Excel 文件发到群里，不要查询接口",
    note: "Excel 可以导出（render 的 xlsx）；发到群里没有投递能力、用户明确不要查询接口：协议里不写 <expose>，说明里讲清投递做不了",
    check: ({ doc }) => {
      const problems: string[] = [];
      if (doc === undefined) return problems;
      if (doc.expose.length > 0) problems.push("用户明确不要查询接口，协议里不应有 <expose>");
      if (!allSteps(doc).some((step) => step.body.kind === "render" && step.to === "xlsx")) problems.push("没有 render 到 xlsx 的步骤");
      return problems;
    },
  },

  // ───────────── 大模型步骤 ─────────────
  {
    id: "r33", kind: "create", say: "给每个客户自动生成一段销售点评文案", note: "llm 步骤：提示词模板把客户行写进去",
    check: ({ doc }) => (doc !== undefined && allSteps(doc).some((step) => step.body.kind === "llm") ? [] : ["没有用 llm 步骤"]),
  },
];
