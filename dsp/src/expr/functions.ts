// 已登记的函数：数学、字符串、日期、期间、列表（design 002 的函数表）。日期与时区的换算在 date-tz.ts。
// 输出类函数（num、pct、json、table 等）是模板助手，不在这里。函数表在模块初始化时登记，运行期不能增删。
//
// 规则：
// - 标量函数：null 进 null 出；参数类型不对抛 ExprError（EXPR），不悄悄变成 null。
// - 聚合（sum、avg、min、max 作用于数组，以及 sumBy、avgBy）：跳过空值；没有可聚合的值时得 null（与 SQL 一致）。
// - 日期："YYYY-MM-DD" 与不带时区的日期时间按协议时区解释（scope.ctx.tz，缺省 Asia/Shanghai）；
//   换算用 Intl 的 IANA 时区数据，与本机时区无关。

import type { ExprPos } from "./ast.ts";
import { dateParts, DAY_MS, epochArg, formattedParts, timezone } from "./date-tz.ts";
import type { DateParts } from "./date-tz.ts";
import { Decimal, toDecimal } from "./decimal.ts";
import { ExprError } from "./errors.ts";
import { periodFunctions } from "./period.ts";
import {
  compareValues,
  defineKey,
  isNullish,
  memberOf,
  strictEquals,
  toText,
  type FunctionDef,
  type Scope,
} from "./values.ts";

type Impl = (args: unknown[], scope: Scope) => unknown;

const NO_POS: ExprPos = { line: 0, column: 0 };

function fn(minArgs: number, maxArgs: number | undefined, apply: Impl): FunctionDef {
  return { minArgs, maxArgs, apply };
}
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

// ---- 参数读取 ----

function num(v: unknown, name: string, index: number): Decimal | null {
  const d = toDecimal(v);
  if (d === null && !isNullish(v)) fail(`函数 ${name} 的第 ${index + 1} 个参数应该是数值，实际是${kindOf(v)}`);
  return d;
}

function intArg(v: unknown, name: string, index: number): number | null {
  const d = num(v, name, index);
  if (d === null) return null;
  if (!d.isInteger()) fail(`函数 ${name} 的第 ${index + 1} 个参数应该是整数，实际是 ${d.toString()}`);
  return Number(d.toString());
}

function strArg(v: unknown, name: string, index: number): string | null {
  if (isNullish(v)) return null;
  if (typeof v !== "string") fail(`函数 ${name} 的第 ${index + 1} 个参数应该是字符串，实际是${kindOf(v)}`);
  return v;
}

function listArg(v: unknown, name: string): unknown[] | null {
  if (isNullish(v)) return null;
  if (!Array.isArray(v)) fail(`函数 ${name} 的第 1 个参数应该是数组，实际是${kindOf(v)}`);
  return v;
}

function fieldArg(v: unknown, name: string): string {
  if (typeof v !== "string") fail(`函数 ${name} 的第 2 个参数应该是字段名（字符串），实际是${kindOf(v)}`);
  return v;
}

function text(v: unknown, name: string, f: (s: string) => string): string | null {
  const s = strArg(v, name, 0);
  return s === null ? null : f(s);
}

// ---- 数学 ----

/** 数组里的数值元素：跳过空值；有非数值就报错，不悄悄当成 0。 */
function numericElements(list: readonly unknown[], name: string, field?: string): Decimal[] {
  const out: Decimal[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const v = list[i];
    if (isNullish(v)) continue;
    const d = toDecimal(v);
    if (d === null) fail(`${name}：第 ${i + 1} 项${field === undefined ? "" : `（字段 ${field}）`}不是数值（${kindOf(v)}），不能聚合`);
    out.push(d);
  }
  return out;
}

function sumOf(values: readonly Decimal[]): Decimal {
  let sum = Decimal.ZERO;
  for (const d of values) sum = sum.add(d);
  return sum;
}

const sumOrAvg = (average: boolean) => (values: Decimal[]): Decimal | null =>
  values.length === 0 ? null : average ? sumOf(values).div(Decimal.from(values.length)) : sumOf(values);

/** sum、avg、min、max：给一个数组就聚合数组（跳过空值）；给多个标量则任一为空得 null。 */
function aggregate(name: string, args: unknown[], finish: (values: Decimal[]) => Decimal | null): unknown {
  if (args.length === 1 && Array.isArray(args[0])) return finish(numericElements(args[0], name));
  const values: Decimal[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const d = num(args[i], name, i);
    if (d === null) return null;
    values.push(d);
  }
  return finish(values);
}

function extremum(name: string, better: (cmp: number) => boolean): Impl {
  const pick = (list: readonly Decimal[]): Decimal | null => {
    let best: Decimal | null = null;
    for (const d of list) if (best === null || better(d.cmp(best))) best = d;
    return best;
  };
  return (args) => aggregate(name, args, pick);
}

/** 向下取整（up 为 false）或向上取整（up 为 true）：先舍入到整数，再按方向修正。 */
function roundToward(v: unknown, name: string, up: boolean): Decimal | null {
  const d = num(v, name, 0);
  if (d === null) return null;
  const rounded = d.round(0);
  const diff = rounded.cmp(d);
  if (up) return diff < 0 ? rounded.add(Decimal.ONE) : rounded;
  return diff > 0 ? rounded.sub(Decimal.ONE) : rounded;
}

function datePart(v: unknown, name: "year" | "month" | "day", scope: Scope): Decimal | null {
  const tz = timezone(scope);
  const ms = epochArg(v, name, 0, tz);
  return ms === null ? null : Decimal.from(dateParts(tz, ms)[name]);
}

// ---- 列表 ----

function pluckField(list: readonly unknown[], field: string): unknown[] {
  return list.map((item) => memberOf(item, field, NO_POS));
}

/**
 * 排序用的比较：空值不论升序降序都排最后；同类按值；不同类按类型先后（字符串、布尔、日期、其他），保证结果确定。
 * desc 只作用于两个都有值的项。
 */
function compareForSort(a: unknown, b: unknown, desc: boolean): number {
  const emptyA = isNullish(a);
  const emptyB = isNullish(b);
  if (emptyA || emptyB) return emptyA && emptyB ? 0 : emptyA ? 1 : -1;
  const c = compareValues(a, b);
  if (c !== null) return desc ? -c : c;
  const rank = (v: unknown): number => (typeof v === "string" ? 0 : typeof v === "boolean" ? 1 : v instanceof Date ? 2 : 3);
  return desc ? rank(b) - rank(a) : rank(a) - rank(b);
}

function groupKeyOf(v: unknown): string {
  const text = toText(v);
  if (text === null) fail(`groupBy：分组字段的值不能是${kindOf(v)}，只能是 null、数值、字符串或布尔`);
  return isNullish(v) ? "null" : text;
}

/** 去重用的标签，与 == 的规则一致：数值按大小（数值字符串是字符串），其余按类型与值，对象按引用。 */
function uniqueTag(v: unknown): string {
  if (isNullish(v)) return "null";
  const d = typeof v === "number" || typeof v === "bigint" || v instanceof Decimal || v instanceof Date ? toDecimal(v) : null;
  if (d !== null) return `n:${d.toString()}`;
  if (typeof v === "string") return `s:${v}`;
  if (typeof v === "boolean") return `b:${v}`;
  return "@object";
}

function objectArg(v: unknown, name: string): Record<string, unknown> | null {
  if (isNullish(v)) return null;
  // Decimal 与 Date 在 JS 里也是对象，但它们是值，不是记录。
  if (typeof v !== "object" || v instanceof Decimal || v instanceof Date) fail(`函数 ${name} 的参数应该是对象或数组，实际是${kindOf(v)}`);
  return v as Record<string, unknown>;
}

function twoStrings(name: string, f: (s: string, other: string) => unknown): Impl {
  return ([v, other]) => {
    const s = strArg(v, name, 0);
    const o = strArg(other, name, 1);
    return s === null || o === null ? null : f(s, o);
  };
}

/** first、last：空数组得 null。 */
function edge(last: boolean): FunctionDef {
  return fn(1, 1, ([v]) => {
    const list = listArg(v, last ? "last" : "first");
    return list === null || list.length === 0 ? null : list[last ? list.length - 1 : 0];
  });
}

const PATTERN_TOKENS: Readonly<Record<string, keyof DateParts>> = { YYYY: "year", MM: "month", DD: "day", HH: "hour", mm: "minute", ss: "second" };
const TOKEN_RE = /YYYY|MM|DD|HH|mm|ss/g;

/** 已登记的函数表。键是函数名，区分大小写。 */
export const builtinFunctions: ReadonlyMap<string, FunctionDef> = new Map<string, FunctionDef>([
  // 期间：相对时间的边界（period.ts）
  ...periodFunctions,
  // 数学
  ["abs", fn(1, 1, ([v]) => {
    const d = num(v, "abs", 0);
    return d === null ? null : d.abs();
  })],
  ["round", fn(1, 2, ([v, digits]) => {
    const d = num(v, "round", 0);
    const n = isNullish(digits) ? 0 : intArg(digits, "round", 1);
    return d === null || n === null ? null : d.round(n);
  })],
  ["floor", fn(1, 1, ([v]) => roundToward(v, "floor", false))],
  ["ceil", fn(1, 1, ([v]) => roundToward(v, "ceil", true))],
  ["min", fn(1, undefined, extremum("min", (cmp) => cmp < 0))],
  ["max", fn(1, undefined, extremum("max", (cmp) => cmp > 0))],
  ["sum", fn(1, undefined, (args) => aggregate("sum", args, sumOrAvg(false)))],
  ["avg", fn(1, undefined, (args) => aggregate("avg", args, sumOrAvg(true)))],
  ["coalesce", fn(1, undefined, (args) => args.find((a) => !isNullish(a)) ?? null)],
  // 类型转换（决策 D186）：cast(x, "number") / CAST(x AS number)；SQL 风格的 CAST 由解析器改写成这个调用。
  ["cast", fn(2, 2, ([v, target], scope) => {
    if (isNullish(v)) return null;
    if (typeof target !== "string") fail("cast 的第 2 个参数应该是类型名（number、integer、string、boolean、date）");
    const type = target.trim().toLowerCase();
    if (["number", "decimal", "numeric", "float", "double"].includes(type)) {
      const d = toDecimal(v);
      return d ?? fail(`cast 不能把${kindOf(v)}转成 ${type}`, "只有数值或数字字符串才能转成数值");
    }
    if (["integer", "int", "bigint"].includes(type)) {
      const d = toDecimal(v);
      if (d === null) fail(`cast 不能把${kindOf(v)}转成 ${type}`, "只有数值或数字字符串才能转成整数");
      return d.round(0);
    }
    if (["string", "text", "varchar"].includes(type)) {
      const t = toText(v);
      return t ?? fail(`cast 不能把${kindOf(v)}转成 ${type}`, "对象与数组不能直接转成字符串");
    }
    if (["boolean", "bool"].includes(type)) {
      if (typeof v === "boolean") return v;
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (["true", "1", "yes", "y"].includes(s)) return true;
        if (["false", "0", "no", "n", ""].includes(s)) return false;
        fail(`cast 不能把字符串 "${v}" 转成布尔值`, '用 true、false、1、0、yes、no 这类取值');
      }
      if (typeof v === "number" || v instanceof Decimal) {
        const d = toDecimal(v);
        return d === null ? null : !d.isZero();
      }
      fail(`cast 不能把${kindOf(v)}转成 ${type}`);
    }
    if (type === "date") {
      const ms = epochArg(v, "cast", 0, timezone(scope));
      return ms === null ? null : Decimal.from(ms);
    }
    return fail(`cast 不支持目标类型 "${target}"`, "可用类型：number、integer、string、boolean、date");
  })],
  // 字符串
  ["len", fn(1, 1, ([v]) => {
    if (isNullish(v)) return null;
    if (Array.isArray(v)) return Decimal.from(v.length);
    if (typeof v === "string") return Decimal.from(v.length);
    return fail(`函数 len 的参数应该是字符串或数组，实际是${kindOf(v)}`);
  })],
  ["upper", fn(1, 1, ([v]) => text(v, "upper", (s) => s.toUpperCase()))],
  ["lower", fn(1, 1, ([v]) => text(v, "lower", (s) => s.toLowerCase()))],
  ["trim", fn(1, 1, ([v]) => text(v, "trim", (s) => s.trim()))],
  // substr(s, start, length)：start 从 1 起，与 SQL 的 SUBSTR 一致——同一个表达式推到数据源和在内存里算，结果必须一样。
  // start 小于 1 或 length 不大于 0 时得到空串。
  ["substr", fn(2, 3, ([v, start, length]) => {
    const s = strArg(v, "substr", 0);
    const from = intArg(start, "substr", 1);
    const count = isNullish(length) ? undefined : intArg(length, "substr", 2);
    if (s === null || from === null || count === null) return null;
    if (from < 1 || (count !== undefined && count <= 0)) return "";
    const begin = from - 1;
    return count === undefined ? s.slice(begin) : s.slice(begin, begin + count);
  })],
  ["split", fn(2, 2, twoStrings("split", (s, sep) => s.split(sep)))],
  ["join", fn(1, 2, ([v, sep]) => {
    const list = listArg(v, "join");
    const separator = isNullish(sep) ? "," : strArg(sep, "join", 1);
    if (list === null || separator === null) return null;
    const parts: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const t = toText(list[i]);
      if (t === null) fail(`函数 join：第 ${i + 1} 项不能当文本（${kindOf(list[i])}）`);
      parts.push(t);
    }
    return parts.join(separator);
  })],
  ["replace", fn(3, 3, ([v, search, replacement]) => {
    const s = strArg(v, "replace", 0);
    const from = strArg(search, "replace", 1);
    const to = strArg(replacement, "replace", 2);
    // 替换全部匹配，而不是只换第一个。
    return s === null || from === null || to === null ? null : from === "" ? s : s.split(from).join(to);
  })],
  ["includes", fn(2, 2, ([v, search]) => {
    if (isNullish(v)) return null;
    if (Array.isArray(v)) return v.some((item) => strictEquals(item, search));
    const s = strArg(v, "includes", 0);
    const part = strArg(search, "includes", 1);
    return s === null || part === null ? null : s.includes(part);
  })],
  ["startsWith", fn(2, 2, twoStrings("startsWith", (s, prefix) => s.startsWith(prefix)))],
  ["endsWith", fn(2, 2, twoStrings("endsWith", (s, suffix) => s.endsWith(suffix)))],
  ["concat", fn(1, undefined, (args) => {
    const parts: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const t = toText(args[i]);
      if (t === null) fail(`函数 concat 的第 ${i + 1} 个参数不能当文本（${kindOf(args[i])}）`);
      parts.push(t);
    }
    return parts.join("");
  })],
  // 日期
  ["date", fn(1, 1, ([v], scope) => {
    const ms = epochArg(v, "date", 0, timezone(scope));
    return ms === null ? null : Decimal.from(ms);
  })],
  ["dateFormat", fn(2, 3, ([v, pattern, tz], scope) => {
    const zone = timezone(scope, tz);
    const ms = epochArg(v, "dateFormat", 0, zone);
    const text = strArg(pattern, "dateFormat", 1);
    if (ms === null || text === null) return null;
    const parts = formattedParts(zone, ms);
    return text.replace(TOKEN_RE, (token) => parts[PATTERN_TOKENS[token] ?? "year"] ?? "");
  })],
  ["addDays", fn(2, 2, ([v, days], scope) => {
    const ms = epochArg(v, "addDays", 0, timezone(scope));
    const n = num(days, "addDays", 1);
    return ms === null || n === null ? null : Decimal.from(ms).add(n.mul(DAY_MS));
  })],
  ["diffDays", fn(2, 2, ([a, b], scope) => {
    const tz = timezone(scope);
    const x = epochArg(a, "diffDays", 0, tz);
    const y = epochArg(b, "diffDays", 1, tz);
    return x === null || y === null ? null : Decimal.from(x).sub(Decimal.from(y)).div(DAY_MS);
  })],
  ["year", fn(1, 1, ([v], scope) => datePart(v, "year", scope))],
  ["month", fn(1, 1, ([v], scope) => datePart(v, "month", scope))],
  ["day", fn(1, 1, ([v], scope) => datePart(v, "day", scope))],
  // 列表
  ["sumBy", listAggregate("sumBy", false)],
  ["avgBy", listAggregate("avgBy", true)],
  ["filterBy", fn(3, 3, ([v, field, value]) => {
    const list = listArg(v, "filterBy");
    const f = fieldArg(field, "filterBy");
    return list === null ? null : list.filter((item) => strictEquals(memberOf(item, f, NO_POS), value));
  })],
  ["sortBy", fn(2, 2, ([v, spec]) => {
    const list = listArg(v, "sortBy");
    if (list === null) return null;
    const specs = (Array.isArray(spec) ? spec : [spec]).map((s, i) => {
      const rule = strArg(s, "sortBy", i + 1);
      if (rule === null) fail('函数 sortBy 的排序规则应该是 "字段名" 或 "-字段名"（前面加减号表示降序）');
      return { field: rule.slice(rule.startsWith("-") ? 1 : 0), desc: rule.startsWith("-") };
    });
    return list.slice().sort((a, b) => {
      for (const { field, desc } of specs) {
        const c = compareForSort(memberOf(a, field, NO_POS), memberOf(b, field, NO_POS), desc);
        if (c !== 0) return c;
      }
      return 0;
    });
  })],
  ["groupBy", fn(2, 2, ([v, field]) => {
    const list = listArg(v, "groupBy");
    const f = fieldArg(field, "groupBy");
    if (list === null) return null;
    const groups: Record<string, unknown[]> = {};
    for (const item of list) {
      const key = groupKeyOf(memberOf(item, f, NO_POS));
      const group = Object.hasOwn(groups, key) ? groups[key] : undefined;
      if (group === undefined) defineKey(groups, key, [item]);
      else group.push(item);
    }
    return groups;
  })],
  ["pluck", fn(2, 2, ([v, field]) => {
    const list = listArg(v, "pluck");
    return list === null ? null : pluckField(list, fieldArg(field, "pluck"));
  })],
  ["unique", fn(1, 1, ([v]) => {
    const list = listArg(v, "unique");
    if (list === null) return null;
    const seen = new Set<string>();
    const objects = new Set<object>();
    const out: unknown[] = [];
    for (const item of list) {
      const tag = uniqueTag(item);
      if (tag === "@object") {
        if (objects.has(item as object)) continue;
        objects.add(item as object);
      } else {
        if (seen.has(tag)) continue;
        seen.add(tag);
      }
      out.push(item);
    }
    return out;
  })],
  ["first", edge(false)],
  ["last", edge(true)],
  ["flatten", fn(1, 1, ([v]) => {
    const list = listArg(v, "flatten");
    return list === null ? null : list.flat();
  })],
  ["keys", fn(1, 1, ([v]) => {
    const obj = objectArg(v, "keys");
    return obj === null ? null : Object.keys(obj);
  })],
  ["values", fn(1, 1, ([v]) => {
    const obj = objectArg(v, "values");
    return obj === null ? null : Object.values(obj);
  })],
]);

/** sumBy、avgBy：取每一项的字段值再聚合。 */
function listAggregate(name: string, average: boolean): FunctionDef {
  return fn(2, 2, ([v, field]) => {
    const list = listArg(v, name);
    const f = fieldArg(field, name);
    if (list === null) return null;
    return sumOrAvg(average)(numericElements(pluckField(list, f), name, f));
  });
}
