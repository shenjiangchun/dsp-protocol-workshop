// 十进制定点数。
//
// 内部是放大 10^18 倍的 BigInt（18 位小数），最多 38 位有效数字——也就是整数部分最多 20 位，
// |x| < 10^20；超出就抛 ExprError（LIMIT），不做静默截断。乘法与除法按半偶舍入（四舍六入五成双）。
// 这里没有“空值”：空值由调用方用 null 表示，见 toDecimal。

import { ExprError } from "./errors.ts";

export type DecimalInput = string | number | bigint | Decimal;

/** 小数位数。 */
export const DECIMAL_PLACES = 18;
/** 最多有效数字位数。 */
export const DECIMAL_PRECISION = 38;
/** 转成 number 时允许的最大有效数字位数：15 位以内的十进制数与双精度数互转不丢精度。 */
export const SAFE_NUMBER_DIGITS = 15;

const PLACES = 18n;
const SCALE = 10n ** PLACES;
// |x| ≥ 10^20 等价于 |unscaled| ≥ 10^38。
const LIMIT = 10n ** 38n;
const MAX_INTEGER_DIGITS = DECIMAL_PRECISION - DECIMAL_PLACES;

const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function overflow(): ExprError {
  return new ExprError(
    "LIMIT",
    `数值超出 ${DECIMAL_PRECISION} 位有效数字（保留 ${DECIMAL_PLACES} 位小数时整数部分最多 ${MAX_INTEGER_DIGITS} 位）`,
    { hint: "把数值换算成万元、亿元等较小的单位，或拆成多个步骤计算" },
  );
}

/** 带符号除法的半偶舍入：n / d 四舍六入五成双，商的符号跟 n。除数 d 必须为正。 */
function roundDiv(n: bigint, d: bigint): bigint {
  if (n === 0n) return 0n;
  const negative = n < 0n;
  const a = negative ? -n : n;
  const q = a / d;
  const twice = (a % d) << 1n;
  const up = twice > d || (twice === d && (q & 1n) === 1n);
  const result = up ? q + 1n : q;
  return negative ? -result : result;
}

/** 指数文本（如 "+12"、"-05"）换成整数；过长的指数只可能溢出或舍入成零，用 ±10^9 代表即可。 */
function parseExponent(text: string): number {
  const negative = text.charCodeAt(0) === 45;
  const digits = negative || text.charCodeAt(0) === 43 ? text.slice(1) : text;
  if (digits.length > 9) return negative ? -1e9 : 1e9;
  const value = Number(digits);
  return negative ? -value : value;
}

/** 把十进制数字文本换算成放大 10^18 倍的整数；超过 18 位小数的部分半偶舍入。 */
function parseUnscaled(text: string): bigint {
  const s = text.trim();
  if (!NUMBER_RE.test(s)) throw new TypeError(`Decimal.from："${s.length > 40 ? `${s.slice(0, 40)}…` : s}" 不是十进制数字`);
  const negative = s.charCodeAt(0) === 45;
  const body = negative || s.charCodeAt(0) === 43 ? s.slice(1) : s;
  const e = body.search(/[eE]/);
  const mantissa = e < 0 ? body : body.slice(0, e);
  const dot = mantissa.indexOf(".");
  const digits = (dot < 0 ? mantissa : mantissa.slice(0, dot) + mantissa.slice(dot + 1)).replace(/^0+/, "");
  const fractionLength = dot < 0 ? 0 : mantissa.length - dot - 1;
  const exp10 = (e < 0 ? 0 : parseExponent(body.slice(e + 1))) - fractionLength;
  return fromDigits(digits, exp10, negative);
}

/** 值是 ±digits × 10^exp10，digits 没有前导零。 */
function fromDigits(digits: string, exp10: number, negative: boolean): bigint {
  if (digits === "") return 0n;
  // 有效数字超过 64 位时只保留前 64 位，后面还有非零数字就在末尾补一位 1：
  // 舍入到 18 位小数只看得到前 19 位小数对应的数字与其后是否非零，这样足够，也免得把上百万位转成 BigInt。
  if (digits.length > 64) {
    const rest = digits.slice(64);
    const sticky = /[1-9]/.test(rest);
    exp10 += rest.length - (sticky ? 1 : 0);
    digits = digits.slice(0, 64) + (sticky ? "1" : "");
  }
  const length = digits.length;
  // 整数部分的位数超过 20 位就超出 38 位有效数字。先判断再计算，免得为 1e999999999 构造巨大的 BigInt。
  if (length + exp10 > MAX_INTEGER_DIGITS) throw overflow();
  const shift = exp10 + DECIMAL_PLACES;
  // 值小于 0.01，舍入后必为 0，不必真去算 10^99999999。
  if (shift < -1 - length) return 0n;
  const value = BigInt(digits);
  const unscaled = shift >= 0 ? value * 10n ** BigInt(shift) : roundDiv(value, 10n ** BigInt(-shift));
  return negative ? -unscaled : unscaled;
}

function coerce(value: DecimalInput): Decimal {
  return value instanceof Decimal ? value : Decimal.from(value);
}

export class Decimal {
  /** 值 = unscaled / 10^18。 */
  private readonly unscaled: bigint;

  /** 内部构造：参数是放大 10^18 倍的整数，不做范围检查。外部请用 Decimal.from。 */
  private constructor(unscaled: bigint) {
    // 运行期也挡一下：绕过类型检查传进字符串或 number，后面的运算会悄悄变成字符串拼接。
    if (typeof unscaled !== "bigint") throw new TypeError("Decimal 不能直接构造，请用 Decimal.from(值)");
    this.unscaled = unscaled;
  }

  static readonly ZERO: Decimal = new Decimal(0n);
  static readonly ONE: Decimal = new Decimal(SCALE);

  /** 0 到 256 的整数，.length、len、year 这类小整数不用每次都走字符串解析。 */
  private static readonly SMALL: readonly Decimal[] = Decimal.buildSmall();

  private static buildSmall(): Decimal[] {
    const out: Decimal[] = [];
    for (let i = 0; i <= 256; i += 1) out.push(Decimal.fit(BigInt(i) * SCALE));
    return out;
  }

  private static fit(unscaled: bigint): Decimal {
    if (unscaled >= LIMIT || unscaled <= -LIMIT) throw overflow();
    return new Decimal(unscaled);
  }

  /**
   * 从字符串、number、bigint 或 Decimal 得到 Decimal。
   * 字符串与 number 用它们的十进制文本原样解析（0.1 就是 0.1，不经过双精度）。
   * Infinity、NaN 与非数值文本抛 TypeError（求值时请用 toDecimal，它返回 null）；超出 38 位有效数字抛 ExprError（LIMIT）。
   */
  static from(value: DecimalInput): Decimal {
    if (value instanceof Decimal) return value;
    if (typeof value === "bigint") return Decimal.fit(value * SCALE);
    if (typeof value === "string") return Decimal.fit(parseUnscaled(value));
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new TypeError("Decimal.from：Infinity 与 NaN 不是十进制数，请先用 toDecimal 判断");
      const small = Number.isInteger(value) && value >= 0 && value <= 256 ? Decimal.SMALL[value] : undefined;
      return small ?? Decimal.fit(parseUnscaled(String(value)));
    }
    throw new TypeError(`Decimal.from：不支持的类型 ${typeof value}`);
  }

  static add(a: DecimalInput, b: DecimalInput): Decimal {
    return Decimal.from(a).add(b);
  }

  static sub(a: DecimalInput, b: DecimalInput): Decimal {
    return Decimal.from(a).sub(b);
  }

  static mul(a: DecimalInput, b: DecimalInput): Decimal {
    return Decimal.from(a).mul(b);
  }

  static div(a: DecimalInput, b: DecimalInput): Decimal {
    return Decimal.from(a).div(b);
  }

  static mod(a: DecimalInput, b: DecimalInput): Decimal {
    return Decimal.from(a).mod(b);
  }

  static cmp(a: DecimalInput, b: DecimalInput): -1 | 0 | 1 {
    return Decimal.from(a).cmp(b);
  }

  static neg(a: DecimalInput): Decimal {
    return Decimal.from(a).neg();
  }

  static abs(a: DecimalInput): Decimal {
    return Decimal.from(a).abs();
  }

  static round(a: DecimalInput, digits = 0): Decimal {
    return Decimal.from(a).round(digits);
  }

  add(other: DecimalInput): Decimal {
    return Decimal.fit(this.unscaled + coerce(other).unscaled);
  }

  sub(other: DecimalInput): Decimal {
    return Decimal.fit(this.unscaled - coerce(other).unscaled);
  }

  /** 乘积有 36 位小数，半偶舍入到 18 位。 */
  mul(other: DecimalInput): Decimal {
    return Decimal.fit(roundDiv(this.unscaled * coerce(other).unscaled, SCALE));
  }

  /** 半偶舍入到 18 位小数。除以零抛普通 Error；表达式里由求值层返回 null。 */
  div(other: DecimalInput): Decimal {
    const divisor = coerce(other).unscaled;
    if (divisor === 0n) throw new Error("Decimal.div：除以零");
    // roundDiv 要求除数为正：除数为负时分子跟着变号，商的符号不变。
    const negative = divisor < 0n;
    return Decimal.fit(roundDiv(this.unscaled * SCALE * (negative ? -1n : 1n), negative ? -divisor : divisor));
  }

  /** 余数的符号跟被除数相同（与 JS 的 % 一致）。模零抛普通 Error。 */
  mod(other: DecimalInput): Decimal {
    const divisor = coerce(other).unscaled;
    if (divisor === 0n) throw new Error("Decimal.mod：模零");
    return Decimal.fit(this.unscaled % divisor);
  }

  cmp(other: DecimalInput): -1 | 0 | 1 {
    const a = this.unscaled;
    const b = coerce(other).unscaled;
    return a < b ? -1 : a > b ? 1 : 0;
  }

  neg(): Decimal {
    return Decimal.fit(-this.unscaled);
  }

  abs(): Decimal {
    return this.unscaled < 0n ? Decimal.fit(-this.unscaled) : this;
  }

  /** 半偶舍入到 digits 位小数；digits 为负时舍入到十位、百位…… */
  round(digits = 0): Decimal {
    if (typeof digits !== "number" || !Number.isInteger(digits)) throw new RangeError("Decimal.round：位数必须是整数");
    if (digits >= DECIMAL_PLACES) return this;
    // |x| < 10^20，舍到 40 位以上只剩 0 或溢出两种结果，不必真去算 10^1000000。
    const factor = 10n ** BigInt(DECIMAL_PLACES - Math.max(digits, -40));
    return Decimal.fit(roundDiv(this.unscaled, factor) * factor);
  }

  /** 有效数字不超过 15 位时转成 number，否则 null。 */
  toNumber(): number | null {
    return this.significantDigits() > SAFE_NUMBER_DIGITS ? null : Number(this.toString());
  }

  /** 不带多余的后导零，不输出科学计数法；零写作 "0"，没有负零。 */
  toString(): string {
    const u = this.unscaled;
    if (u === 0n) return "0";
    const negative = u < 0n;
    let digits = (negative ? -u : u).toString();
    if (digits.length <= DECIMAL_PLACES) digits = "0".repeat(DECIMAL_PLACES + 1 - digits.length) + digits;
    const integer = digits.slice(0, -DECIMAL_PLACES);
    const fraction = digits.slice(-DECIMAL_PLACES).replace(/0+$/, "");
    return (negative ? "-" : "") + integer + (fraction === "" ? "" : `.${fraction}`);
  }

  /** JSON 序列化：能无损转成 number 就转，否则输出字符串。 */
  toJSON(): number | string {
    return this.toNumber() ?? this.toString();
  }

  isZero(): boolean {
    return this.unscaled === 0n;
  }

  isInteger(): boolean {
    return this.unscaled % SCALE === 0n;
  }

  /** 有效数字位数：去掉后导零后的位数，零为 0。 */
  significantDigits(): number {
    const u = this.unscaled < 0n ? -this.unscaled : this.unscaled;
    if (u === 0n) return 0;
    return u.toString().replace(/0+$/, "").length;
  }

  equals(other: DecimalInput): boolean {
    return this.cmp(other) === 0;
  }
}

/**
 * 把任意值转成 Decimal：number 按它的文本解析（String(v)）；数值字符串、bigint、Decimal、Date（epoch 毫秒）也转。
 * null、undefined、Infinity、NaN、非数值字符串、布尔值、数组与普通对象得 null。
 * 数值超出 38 位有效数字时抛 ExprError（LIMIT）。
 */
export function toDecimal(v: unknown): Decimal | null {
  if (typeof v === "number") return Number.isFinite(v) ? Decimal.from(String(v)) : null;
  if (typeof v === "string") return NUMBER_RE.test(v.trim()) ? Decimal.from(v) : null;
  if (typeof v === "bigint") return Decimal.from(v);
  if (v instanceof Decimal) return v;
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isFinite(ms) ? Decimal.from(ms) : null;
  }
  return null;
}

export function isDecimal(v: unknown): v is Decimal {
  return v instanceof Decimal;
}

/** 输出用：有效数字不超过 15 位转 number，否则转字符串。 */
export function decimalToJs(d: Decimal): number | string {
  return d.toNumber() ?? d.toString();
}
