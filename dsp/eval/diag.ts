// eval/diag.ts — 评测集的几个边界检查：并列、阈值是否有区分度
import { customerSales, table, inDays, inMonths, regionSales, group } from "./oracle.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const text = (v: unknown): string => String(v);
const cur = regionSales(12);
const prevRows = table("dws_sales_region_monthly").filter((row) => { const m = text(row.month); return m >= "2024-12" && m < "2025-12"; });
const prev = new Map([...group(prevRows, (row) => text(row.region_code))].map(([r, part]) => [r, part.reduce((t, x) => t + Number(x.sales_amt), 0)]));
const lines: string[] = [];
lines.push("同比：" + [...cur].map(([r, s]) => `${r} ${((s / (prev.get(r) ?? 1) - 1) * 100).toFixed(3)}%`).join("，"));
const bySales = [...customerSales(12)].sort((a, b) => b.sales - a.sales);
lines.push("客户 12 个月销售额第 8–12 名：" + bySales.slice(7, 12).map((c, i) => `${i + 8}.${c.name} ${c.sales}`).join("，"));
const aov = [...customerSales(12)].sort((a, b) => b.sales / b.orders - a.sales / a.orders);
lines.push("平均订单金额第 18–22 名：" + aov.slice(17, 22).map((c, i) => `${i + 18}.${c.name} ${(c.sales / c.orders).toFixed(2)}`).join("，"));
const act = table("ods_crm_activity").filter((row) => inDays(row.activity_date, 90));
const counts = [...group(act, (row) => text(row.customer_code))].map(([code, part]) => ({ code, n: part.length })).sort((a, b) => b.n - a.n);
lines.push("近 90 天活动次数前 8：" + counts.slice(0, 8).map((c) => `${c.code}:${c.n}`).join("，"));
for (const threshold of [30000, 38000, 40000, 41000]) {
  lines.push(`近 180 天花费超过 ${threshold} 的活动：${table("ods_crm_activity").filter((row) => inDays(row.activity_date, 180) && Number(row.cost_amt) > threshold).length} 条`);
}
const big = bySales.filter((c) => c.sales > 2_000_000).map((c) => `${c.name} ${c.sales}`);
lines.push("超过 200 万的客户：" + big.join("，") + "；第 5 名 " + (bySales[4]?.sales ?? 0));
lines.push("近 3 年的月份范围：" + [...new Set(table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 36)).map((row) => text(row.month)))].sort().at(0) + " ~ " + [...new Set(table("dws_sales_region_monthly").filter((row) => inMonths(row.month, 36)).map((row) => text(row.month)))].sort().at(-1));
writeFileSync(join(import.meta.dirname, "out", "diag.txt"), lines.join("\n") + "\n", "utf8");
