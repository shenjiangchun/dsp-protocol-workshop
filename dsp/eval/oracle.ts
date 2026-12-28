/**
 * 评测的参考答案：从演示数据里用 JavaScript 直接算出来的数，不经过 SQL、不经过内核。
 *
 * 时间的口径与内核一致：近 N 个完整月是 [当月 - N, 当月)，近 N 天是 [今天 - N, 今天)；
 * 现在的时刻固定在 2026-12-26 08:00（UTC），每个用例都从同一份数据出发。
 */
import { REGION_CODES, demoRowsOf } from "../src/adapters/console/demodata.ts";
import type { Row } from "../src/core/table.ts";

export const NOW = new Date("2026-12-26T08:00:00Z");

/** 期望的一个值：字符串要相等；数值在容差内相等。ratio 的可以写成小数，也可以写成百分数。 */
export interface ExpectValue {
  v: string | number;
  tol?: number;
  ratio?: boolean;
}

/** 期望的一行：这些值要同时出现在实际结果的某一行里（列名不限，多出来的列不管）。字符串直接写，数值用 n、pct。 */
export type ExpectRow = Record<string, ExpectValue | string>;

const text = (value: unknown): string => String(value);
const number = (value: unknown): number => (typeof value === "number" ? value : Number(value));

/** 数值：默认容差 0.01（金额都是整数，和、计数都精确）。 */
export const n = (v: number, tol = 0.01): ExpectValue => ({ v, tol });
/** 比例：容忍两位小数的舍入，也接受写成百分数。 */
export const pct = (v: number): ExpectValue => ({ v, tol: 0.0051, ratio: true });
/** 率值，容忍四位小数的舍入。 */
export const ratio4 = (v: number): ExpectValue => ({ v, tol: 0.000051, ratio: true });

const isoMonth = (date: Date): string => date.toISOString().slice(0, 7);
const isoDay = (date: Date): string => date.toISOString().slice(0, 10);

/** 近 n 个完整月：[起, 止)，标签 YYYY-MM；止是当月（不含）。 */
export function monthWindow(n: number): { from: string; to: string } {
  const end = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1));
  return { from: isoMonth(new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - n, 1))), to: isoMonth(end) };
}

/** 近 n 个完整天：[今天 - n, 今天)，标签 YYYY-MM-DD。 */
export function dayWindow(n: number): { from: string; to: string } {
  const today = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()));
  return { from: isoDay(new Date(today.getTime() - n * 86_400_000)), to: isoDay(today) };
}

const between = (value: unknown, window: { from: string; to: string }): boolean => {
  const label = text(value);
  return label >= window.from && label < window.to;
};
export const inMonths = (month: unknown, n: number): boolean => between(month, monthWindow(n));
export const inDays = (date: unknown, n: number): boolean => between(date, dayWindow(n));

export const table = (name: string): Row[] => [...(demoRowsOf(name, NOW) ?? [])];

export function group<K extends string>(rows: readonly Row[], keyOf: (row: Row) => K): Map<K, Row[]> {
  const out = new Map<K, Row[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const bucket = out.get(key);
    if (bucket === undefined) out.set(key, [row]);
    else bucket.push(row);
  }
  return out;
}

export const sum = (rows: readonly Row[], field: string): number => rows.reduce((total, row) => total + (row[field] === null || row[field] === undefined ? 0 : number(row[field])), 0);
export const round = (value: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/** 各大区近 n 个完整月的销售额（按大区编码）。 */
export function regionSales(months: number): Map<string, number> {
  const rows = table("dws_sales_region_monthly").filter((row) => inMonths(row.month, months));
  return new Map([...group(rows, (row) => text(row.region_code))].map(([region, part]) => [region, sum(part, "sales_amt")]));
}

/** 各客户近 n 个完整月的销售额与订单数（按客户编码，值带客户名）。 */
export function customerSales(months: number): Array<{ code: string; name: string; sales: number; orders: number }> {
  const rows = table("dwd_customer_sales_monthly").filter((row) => inMonths(row.month, months));
  return [...group(rows, (row) => text(row.customer_code))].map(([code, part]) => ({
    code,
    name: text(part[0]?.customer_name),
    sales: sum(part, "sales_amt"),
    orders: sum(part, "order_cnt"),
  }));
}

export const regionRows = (amounts: Map<string, number>): ExpectRow[] => [...amounts].map(([region, sales]) => ({ region, sales: n(sales) }));
export const REGIONS: readonly string[] = REGION_CODES;
