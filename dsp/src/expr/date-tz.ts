// 日期与时区的换算：函数表（functions.ts）与期间函数（period.ts）共用。
//
// - "YYYY-MM-DD" 与不带时区的日期时间按协议时区解释（scope.ctx.tz，缺省 Asia/Shanghai）；
// - 换算用 Intl 的 IANA 时区数据，与本机时区无关；
// - 时刻统一用 epoch 毫秒（数值）表示。

import type { ExprPos } from "./ast.ts";
import { Decimal, toDecimal } from "./decimal.ts";
import { ExprError } from "./errors.ts";
import { isNullish, memberOf } from "./values.ts";
import type { Scope } from "./values.ts";

const NO_POS: ExprPos = { line: 0, column: 0 };
export const DAY_MS = 86_400_000;
export const DEFAULT_TZ = "Asia/Shanghai";

function fail(message: string, hint?: string): never {
  throw new ExprError("EXPR", message, { hint });
}

/** 参数的类型描述，用在报错信息里。 */
function kindOf(v: unknown): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return "数组";
  if (v instanceof Decimal) return `十进制数 ${v.toString()}`;
  if (v instanceof Date) return "日期";
  if (typeof v === "string") return v.length > 20 ? "字符串" : `字符串 "${v}"`;
  if (typeof v === "boolean") return `布尔值 ${v}`;
  return typeof v === "object" ? "对象" : `${typeof v} ${String(v)}`;
}

function num(v: unknown, name: string, index: number): Decimal | null {
  const d = toDecimal(v);
  if (d === null && !isNullish(v)) fail(`函数 ${name} 的第 ${index + 1} 个参数应该是数值，实际是${kindOf(v)}`);
  return d;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      });
    } catch {
      fail(`时区 "${tz}" 无效`, "请使用 IANA 时区名，如 Asia/Shanghai、America/New_York");
    }
    if (formatters.size >= 64) formatters.clear();
    formatters.set(tz, f);
  }
  return f;
}

/** 年月日时分秒，都是数值。 */
export interface DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** 某一时刻在 tz 时区的年月日时分秒（数值）。 */
export function dateParts(tz: string, ms: number): DateParts {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(ms)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { year: p.year ?? 0, month: p.month ?? 0, day: p.day ?? 0, hour: p.hour ?? 0, minute: p.minute ?? 0, second: p.second ?? 0 };
}

/** 某一时刻在 tz 时区的各部分文本：月、日、时、分、秒补足两位。 */
export function formattedParts(tz: string, ms: number): Record<string, string> {
  const p: Record<string, string> = {};
  for (const part of formatter(tz).formatToParts(ms)) if (part.type !== "literal") p[part.type] = part.value;
  return p;
}

/** 某一时刻 tz 时区相对 UTC 的偏移（毫秒）。 */
function offsetMs(tz: string, utcMs: number): number {
  const whole = Math.floor(utcMs / 1000) * 1000;
  const p = dateParts(tz, whole);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}

/** tz 时区里的某个当地时间对应的时刻。偏移量取两遍，跨夏令时切换点也能得到确定结果。 */
export function zonedToUtc(tz: string, p: DateParts): number {
  const guess = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const first = offsetMs(tz, guess);
  const utc = guess - first;
  const second = offsetMs(tz, utc);
  return first === second ? utc : guess - second;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DATE_TIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

function zoneOffsetMs(text: string): number | null {
  if (text === "Z" || text === "z") return 0;
  const digits = text.slice(1).replace(":", "");
  const hours = Number(digits.slice(0, 2));
  const minutes = Number(digits.slice(2));
  return hours > 23 || minutes > 59 ? null : (text.charCodeAt(0) === 45 ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

function toEpoch(tz: string, y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number, offset: number | null): number | null {
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (y < 100 || mo < 1 || mo > 12 || d < 1 || d > lastDay || h > 23 || mi > 59 || s > 59) return null;
  if (offset !== null) return Date.UTC(y, mo - 1, d, h, mi, s, ms) - offset;
  return zonedToUtc(tz, { year: y, month: mo, day: d, hour: h, minute: mi, second: s }) + ms;
}

/** 解析日期文本："YYYY-MM-DD" 或带时间的 ISO 串；没有时区的按 tz 解释。不合法得 null。 */
export function parseDateText(text: string, tz: string): number | null {
  const time = DATE_TIME_RE.exec(text);
  if (time === null) {
    const date = DATE_ONLY_RE.exec(text);
    return date === null ? null : toEpoch(tz, Number(date[1]), Number(date[2]), Number(date[3]), 0, 0, 0, 0, null);
  }
  const zone = time[8];
  const offset = zone === undefined || zone === "" ? null : zoneOffsetMs(zone);
  if (offset === null && zone !== undefined && zone !== "") return null;
  const ms = Number((time[7] ?? "").padEnd(3, "0").slice(0, 3));
  return toEpoch(tz, Number(time[1]), Number(time[2]), Number(time[3]), Number(time[4]), Number(time[5]), Number(time[6] ?? 0), ms, offset);
}

/** 时刻参数：Date、epoch 毫秒（数值）或日期文本。 */
export function epochArg(v: unknown, name: string, index: number, tz: string): number | null {
  if (isNullish(v)) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === "string") return parseDateText(v.trim(), tz);
  const d = num(v, name, index);
  return d === null ? null : Number(d.toString());
}

/** 协议时区：显式给了 tz 用 tz，否则 scope.ctx.tz，再没有用 Asia/Shanghai。 */
export function timezone(scope: Scope, given?: unknown): string {
  if (!isNullish(given)) {
    if (typeof given !== "string") fail(`函数 dateFormat 的第 3 个参数应该是时区名（字符串），实际是${kindOf(given)}`);
    return given;
  }
  const ctx = memberOf(scope, "ctx", NO_POS);
  const tz = ctx === null ? null : memberOf(ctx, "tz", NO_POS);
  return typeof tz === "string" && tz !== "" ? tz : DEFAULT_TZ;
}
