// 输出格式化：数字格式、普通文本、JSON 值。
//
// 数字格式是简化了的样式串，由 0、#、逗号、小数点和百分号组成：
//   #,##0      千分位，不留小数          0.00      固定两位小数
//   #,##0.00   千分位，两位小数          0.0%      百分比，一位小数
// 舍入与表达式一致：半偶舍入。

import { Decimal, decimalToJs, isDecimal, toDecimal } from "../expr/decimal.ts";
import { ExprError } from "../expr/errors.ts";
import { builtinFunctions } from "../expr/functions.ts";
import { isNullish } from "../expr/values.ts";
import { isSafe } from "./escape.ts";

export interface NumberPattern {
  /** 整数部分至少几位：样式里 0 的个数。 */
  minInt: number;
  /** 千分位分组大小；0 表示不分组。 */
  group: number;
  /** 小数部分至少几位。 */
  minFrac: number;
  /** 小数部分最多位数。 */
  maxFrac: number;
  /** 百分比：先把数值乘 100。 */
  percent: boolean;
}

/** 解析数字样式。不认识时返回 null。 */
export function parseNumberPattern(pattern: string): NumberPattern | null {
  let text = pattern.trim();
  let percent = false;
  if (text.endsWith("%")) {
    percent = true;
    text = text.slice(0, -1).trimEnd();
  }
  const dot = text.indexOf(".");
  if (dot !== text.lastIndexOf(".")) return null;
  const intPart = dot < 0 ? text : text.slice(0, dot);
  const fracPart = dot < 0 ? "" : text.slice(dot + 1);
  if (/[^#,0]/.test(intPart) || /[^#0]/.test(fracPart)) return null;
  if (intPart === "" && fracPart === "") return null;
  // 0 后面不能再出现 #。
  const firstZero = intPart.indexOf("0");
  if (firstZero >= 0 && intPart.slice(firstZero).includes("#")) return null;
  if (fracPart.length > 18) return null;
  const lastComma = intPart.lastIndexOf(",");
  return {
    minInt: (intPart.match(/0/g) ?? []).length,
    group: lastComma < 0 ? 0 : intPart.length - lastComma - 1,
    minFrac: (fracPart.match(/0/g) ?? []).length,
    maxFrac: fracPart.length,
    percent,
  };
}

function groupDigits(text: string, size: number): string {
  const parts: string[] = [];
  for (let end = text.length; end > 0; end -= size) parts.unshift(text.slice(Math.max(0, end - size), end));
  return parts.join(",");
}

/** 按样式格式化一个十进制数。 */
export function formatDecimal(value: Decimal, pattern: NumberPattern): string {
  const scaled = pattern.percent ? value.abs().mul(100) : value.abs();
  const rounded = scaled.round(pattern.maxFrac);
  const [rawInt = "0", rawFrac = ""] = rounded.toString().split(".");
  let intText = rawInt.padStart(pattern.minInt, "0");
  if (pattern.group > 0) intText = groupDigits(intText, pattern.group);
  const fracText = rawFrac.padEnd(pattern.minFrac, "0");
  const sign = value.cmp(Decimal.ZERO) < 0 && !rounded.isZero() ? "-" : "";
  return `${sign}${intText}${fracText === "" ? "" : `.${fracText}`}${pattern.percent ? "%" : ""}`;
}

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return "数组";
  if (typeof value === "object" && value !== null) return "对象";
  return typeof value === "string" ? `字符串 "${value}"` : typeof value;
}

/**
 * 把数值按样式格式化成文本。空值得空串。
 * 样式不认识、或要格式化的不是数值时抛 ExprError（EXPR）。
 */
export function formatNumber(value: unknown, pattern: string): string {
  if (isNullish(value)) return "";
  const spec = parseNumberPattern(pattern);
  if (spec === null) {
    throw new ExprError("EXPR", `数字样式 "${pattern}" 不认识`, { hint: "样式只用 0、#、逗号、小数点和百分号，例如 #,##0、#,##0.00、0.0%" });
  }
  const decimal = toDecimal(value);
  if (decimal === null) {
    throw new ExprError("EXPR", `要格式化成数字的值不是数值，是${kindOf(value)}`, {
      hint: "先在上游把它转成数值（CAST 或 derive），或不要对这一列用数字格式",
    });
  }
  return formatDecimal(decimal, spec);
}

/** 把数值按“保留 n 位小数”格式化：千分位，n 位小数。 */
export function formatFixed(value: unknown, digits: number): string {
  return formatNumber(value, `#,##0${digits > 0 ? `.${"0".repeat(digits)}` : ""}`);
}

/** 默认的文件下载地址：按产物库里的句柄。装配时可以换成网关的真实地址。 */
export function defaultFileUrl(ref: { handle: string }): string {
  return `/dsp/files/${encodeURIComponent(ref.handle)}`;
}

const DATE_TEXT = "YYYY-MM-DD HH:mm:ss";

/** 日期按协议时区格式化。接受与表达式函数 dateFormat 相同的输入。空值得空串。 */
export function dateText(value: unknown, pattern: string, tz: string): string {
  const formatter = builtinFunctions.get("dateFormat");
  if (isNullish(value) || formatter === undefined) return "";
  const out = formatter.apply([value, pattern], { ctx: { tz } });
  return isNullish(out) ? "" : String(out);
}

/** 协议时区：作用域里 ctx.tz 给了就用它。 */
export function timezoneOf(scope: unknown): string {
  const ctx = scope !== null && typeof scope === "object" ? (scope as { ctx?: { tz?: unknown } }).ctx : undefined;
  return typeof ctx?.tz === "string" && ctx.tz !== "" ? ctx.tz : "Asia/Shanghai";
}

/**
 * 数据值的普通文本：空值为空串，数值按十进制文本，日期按时区的“年-月-日 时:分:秒”，
 * 其余（数组、对象）是紧凑的 JSON。转义由调用方按目标决定。
 */
export function plainText(value: unknown, tz = "Asia/Shanghai"): string {
  if (isNullish(value)) return "";
  if (isSafe(value)) return value.value;
  if (isDecimal(value)) return value.toString();
  if (value instanceof Date) return dateText(value, DATE_TEXT, tz);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return JSON.stringify(toJsonPlain(value)) ?? "";
}

/**
 * 输出 JSON 前的整理：十进制数在有效数字不超过 15 位时转成 number、否则转成字符串；日期转成 ISO 文本；
 * 不转义的文本转成字符串；bigint 转成字符串；undefined 与函数规范成 null。有环时，重复出现的对象写作 "[循环引用]"。
 */
export function toJsonPlain(value: unknown, seen: Set<object> = new Set()): unknown {
  if (isNullish(value)) return null;
  if (isSafe(value)) return value.value;
  if (isDecimal(value)) return decimalToJs(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof value !== "object") return typeof value === "function" ? null : value;
  if (value === null) return null;
  if (seen.has(value)) return "[循环引用]";
  seen.add(value);
  const out: unknown = Array.isArray(value)
    ? value.map((item) => toJsonPlain(item, seen))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJsonPlain(item, seen)]));
  seen.delete(value);
  return out;
}
