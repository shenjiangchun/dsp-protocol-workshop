// 期间函数：相对时间的边界。<query> 的 range 条件与表达式里的“近 N 个月”都从这里取，两边算出来一定是同一个值。
//
//   periodStart(grain, last, offset?, complete?)   窗口的第一天（含）
//   periodEnd(grain, last, offset?, complete?)     窗口结束后的第一天（不含）
//   addMonths(date, n)                              按月加减；日超出了目标月的天数时取月末
//
// grain 是 day、month、year；last 是期数；offset 是在完整期的基础上再往前的期数
// （last 为 1、offset 为 0 就是上一个完整期，offset 为 1 是再往前一期）。
// complete 默认为真：还没走完的当前期不算在内，否则当月的数据没走完就会被算进去。
// 时间取 scope.ctx.now（协议的运行时钟，按协议时区；Date、epoch 毫秒或 ISO 文本都认），没有才用系统时钟。结果是当地零点的 epoch 毫秒。

import type { ExprPos } from "./ast.ts";
import { dateParts, DAY_MS, epochArg, timezone, zonedToUtc } from "./date-tz.ts";
import type { DateParts } from "./date-tz.ts";
import { Decimal, toDecimal } from "./decimal.ts";
import { ExprError } from "./errors.ts";
import { isNullish, memberOf } from "./values.ts";
import type { FunctionDef, Scope } from "./values.ts";

const NO_POS: ExprPos = { line: 0, column: 0 };
type Grain = "day" | "month" | "year";
const GRAINS: readonly Grain[] = ["day", "month", "year"];

function fail(message: string, hint?: string): never {
  throw new ExprError("EXPR", message, { hint });
}

/** 整数参数：空值得 null，不是整数报错。 */
function intArg(v: unknown, name: string, index: number): number | null {
  if (isNullish(v)) return null;
  const d = toDecimal(v);
  if (d === null || !d.isInteger()) fail(`函数 ${name} 的第 ${index + 1} 个参数应该是整数，实际是${typeof v === "string" ? `字符串 "${v}"` : typeof v === "boolean" ? `布尔值 ${v}` : String(v)}`);
  return Number(d.toString());
}

/**
 * 现在的时刻：协议的运行时钟优先，没有才用系统时钟。
 * 引擎给的 ctx.now 是 ISO 文本（协议里当文本用），必须解析它——以前只认 Date 和数字，遇到文本就悄悄退回了系统时钟，
 * 注入了时钟也不生效（评测跨过零点后“近 N 天”整体错位一天才暴露）。
 */
function nowMs(scope: Scope): number {
  const ctx = memberOf(scope, "ctx", NO_POS);
  const now = ctx === null ? null : memberOf(ctx, "now", NO_POS);
  if (now instanceof Date || typeof now === "string" || typeof now === "number") {
    const ms = epochArg(now, "ctx.now", 0, timezone(scope));
    if (ms !== null) return ms;
  }
  return Date.now();
}

/** 某个粒度的“期序号”：天是从公元元年数起的天数，月是 年×12+（月−1），年就是年份。 */
function indexOf(grain: Grain, ms: number, tz: string): number {
  const p = dateParts(tz, ms);
  if (grain === "year") return p.year;
  if (grain === "month") return p.year * 12 + p.month - 1;
  return Date.UTC(p.year, p.month - 1, p.day) / DAY_MS;
}

/** 期序号变回这一期第一天的当地零点。 */
function startOf(grain: Grain, index: number, tz: string): number {
  const midnight: Omit<DateParts, "year" | "month" | "day"> = { hour: 0, minute: 0, second: 0 };
  if (grain === "year") return zonedToUtc(tz, { year: index, month: 1, day: 1, ...midnight });
  if (grain === "month") return zonedToUtc(tz, { year: Math.floor(index / 12), month: (index % 12) + 1, day: 1, ...midnight });
  const day = new Date(index * DAY_MS);
  return zonedToUtc(tz, { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), ...midnight });
}

/** periodStart 与 periodEnd 共用一个实现：end 为真取结束后的第一天。 */
function periodEdge(end: boolean): FunctionDef {
  const name = end ? "periodEnd" : "periodStart";
  return {
    minArgs: 2,
    maxArgs: 4,
    apply(args, scope) {
      const grain = args[0];
      if (isNullish(grain) || isNullish(args[1])) return null;
      if (typeof grain !== "string" || !GRAINS.includes(grain as Grain)) {
        fail(`函数 ${name} 的第 1 个参数是粒度，只能是 day、month、year，实际是${typeof grain === "string" ? `字符串 "${grain}"` : String(grain)}`);
      }
      const last = intArg(args[1], name, 1);
      const offset = isNullish(args[2]) ? 0 : intArg(args[2], name, 2);
      if (last === null) return null;
      if (last < 0 || offset === null || offset < 0) fail(`函数 ${name} 的期数与偏移不能是负数`);
      const complete = isNullish(args[3]) ? true : args[3] === true;
      const tz = timezone(scope);
      // 窗口里的最后一期：默认不含还没走完的当前期，再按 offset 往前
      const latest = indexOf(grain as Grain, nowMs(scope), tz) - (complete ? 1 : 0) - offset;
      const first = latest - last + 1;
      return Decimal.from(startOf(grain as Grain, end ? first + last : first, tz));
    },
  };
}

const addMonths: FunctionDef = {
  minArgs: 2,
  maxArgs: 2,
  apply([value, months], scope) {
    const tz = timezone(scope);
    const ms = epochArg(value, "addMonths", 0, tz);
    const n = intArg(months, "addMonths", 1);
    if (ms === null || n === null) return null;
    const p = dateParts(tz, ms);
    const first = new Date(Date.UTC(p.year, p.month - 1 + n, 1));
    const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
    return Decimal.from(zonedToUtc(tz, { ...p, year: first.getUTCFullYear(), month: first.getUTCMonth() + 1, day: Math.min(p.day, lastDay) }));
  },
};

/** 登记到函数表里的期间函数。 */
export const periodFunctions: ReadonlyArray<readonly [string, FunctionDef]> = [
  ["addMonths", addMonths],
  ["periodStart", periodEdge(false)],
  ["periodEnd", periodEdge(true)],
];
