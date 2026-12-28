/**
 * 演示用的「外部系统接口」：挂在同一个本机服务上，给协议里的 http 步骤调用。
 *
 * 它扮演一个只读的第三方接口（汇率、节假日），协议经出站白名单访问它；
 * 出站请求走真实的 Node http 客户端（见 ../http-client.ts），所以这里收到的是一次真的网络请求。
 * 数据按日期确定地编出来，不访问任何外部网络。
 *
 *   GET /demo-api/exchange-rate?date=YYYY-MM-DD[&base=USD]   → { date, base, rates: { CNY, EUR, JPY, HKD } }
 *   GET /demo-api/holidays?month=YYYY-MM                      → { month, days: ["YYYY-MM-DD", …] }
 */
import { JSON_MEDIA } from "../../gateway/types.ts";
import type { GatewayRequest, GatewayResponse } from "../../gateway/types.ts";

const DAY_MS = 86_400_000;
const CURRENCIES = ["CNY", "EUR", "JPY", "HKD"] as const;

/** 一个日期的汇率：以 2026-12-01 为基准做小幅波动，同一天谁来问都是同一个数。 */
export function exchangeRates(date: string, base = "USD"): Record<string, number> | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const days = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse("2026-12-01T00:00:00Z")) / DAY_MS);
  if (!Number.isFinite(days) || Math.abs(days) > 40_000) return undefined;
  const anchor: Record<string, number> = { USD: 1, CNY: 7.12, EUR: 0.92, JPY: 148.5, HKD: 7.81 };
  const baseRate = anchor[base];
  if (baseRate === undefined) return undefined;
  const out: Record<string, number> = {};
  for (const code of ["USD", ...CURRENCIES]) {
    const wave = 1 + 0.012 * Math.sin(days / 9 + code.charCodeAt(0)) + 0.006 * Math.cos(days / 23 + code.length);
    out[code] = Math.round(((anchor[code] ?? 1) / baseRate) * wave * 10_000) / 10_000;
  }
  return out;
}

/** 一个月里的节假日：每月 1 号加上第 2、4 个周六之外再凑两个固定日子，演示用。 */
export function holidaysOf(month: string): string[] | undefined {
  if (!/^\d{4}-\d{2}$/.test(month)) return undefined;
  const [year, mon] = month.split("-").map(Number);
  if (year === undefined || mon === undefined || mon < 1 || mon > 12) return undefined;
  const last = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const saturdays: number[] = [];
  for (let day = 1; day <= last; day += 1) {
    if (new Date(Date.UTC(year, mon - 1, day)).getUTCDay() === 6) saturdays.push(day);
  }
  const days = [1, saturdays[1] ?? 8, Math.min(15, last), last];
  return [...new Set(days)].sort((a, b) => a - b).map((day) => `${month}-${String(day).padStart(2, "0")}`);
}

const json = (status: number, value: unknown, cacheControl = "no-store"): GatewayResponse => ({
  status,
  headers: { "Content-Type": JSON_MEDIA, "Cache-Control": cacheControl },
  body: JSON.stringify(value),
});

export function handleDemoApi(req: GatewayRequest): GatewayResponse {
  const param = (name: string): string => {
    const value = req.query[name];
    return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
  };
  if (req.method === "GET" && req.path === "/demo-api/exchange-rate") {
    const date = param("date");
    const base = param("base") === "" ? "USD" : param("base").toUpperCase();
    const rates = exchangeRates(date, base);
    if (rates === undefined) return json(400, { error: { code: "INPUT", message: "date 要写成 YYYY-MM-DD，base 只认 USD、CNY、EUR、JPY、HKD" } });
    return json(200, { date, base, rates }, "public, max-age=86400");
  }
  if (req.method === "GET" && req.path === "/demo-api/holidays") {
    const month = param("month");
    const days = holidaysOf(month);
    if (days === undefined) return json(400, { error: { code: "INPUT", message: "month 要写成 YYYY-MM" } });
    return json(200, { month, days });
  }
  return json(404, { error: { code: "NOT_FOUND", message: `外部接口没有这个地址：${req.method} ${req.path}` } });
}
