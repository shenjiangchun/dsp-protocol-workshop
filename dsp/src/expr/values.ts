// 取值规则（design 002 的表）：算术、比较、相等、逻辑、加号、成员访问、下标。
//
// 求值只用传入的 scope 与登记的函数，不碰任何全局对象；取值一律只看自有属性，不读原型链。
// 数值一律是 Decimal（见 decimal.ts），JS 的 number、数值字符串、bigint、Date 参与运算时转成 Decimal。

import { FORBIDDEN_IDENTIFIERS, type BinaryOp, type ExprPos, type UnaryOp } from "./ast.ts";
import { Decimal, toDecimal } from "./decimal.ts";
import { ExprError, rethrowAt } from "./errors.ts";

/** 求值作用域：名字 → 值。只读自有属性。 */
export type Scope = Record<string, unknown>;

/** 一个已登记的函数。 */
export interface FunctionDef {
  minArgs: number;
  /** 省略表示不限个数。 */
  maxArgs?: number;
  apply(args: unknown[], scope: Scope): unknown;
}

/** 是否为空：null 或 undefined。 */
export function isNullish(v: unknown): boolean {
  return v === null || v === undefined;
}

/**
 * 从作用域或对象里取出的值：undefined、函数、NaN、Infinity 一律当 null。
 * 本语言不能产生或传递函数；非有限的数不是十进制数，按空值处理（算术、比较、相等、?? 的规则因此一致）。
 */
export function normalize(v: unknown): unknown {
  if (v === undefined || typeof v === "function") return null;
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  return v;
}

/** “是否为空或假”：null、undefined、false、数值零、空串为假，其余为真。 */
export function isTruthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (v instanceof Decimal) return !v.isZero();
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v !== "";
  return true;
}

/** 类型上就是数值的值：number、bigint、Decimal、Date（epoch 毫秒）。数值字符串不算，相等比较里它与数值不等。 */
function isNumericType(v: unknown): boolean {
  return typeof v === "number" || typeof v === "bigint" || v instanceof Decimal || v instanceof Date;
}

/** 严格相等：== 与 === 相同。null 与 undefined 互相相等；数值按大小（Decimal 与 number 可比）；字符串、布尔按值；对象与数组按引用。 */
export function strictEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (isNumericType(a) && isNumericType(b)) {
    const x = toDecimal(a);
    const y = toDecimal(b);
    return x !== null && y !== null && x.cmp(y) === 0;
  }
  return false;
}

/**
 * 用于 <、<=、>、>= 的比较：返回 -1、0、1，不能比较时 null。
 * 两侧都能转成 Decimal 就按数值比（所以 "10" > "9"：数值字符串按数值比）；
 * 否则两侧都是字符串按字典序、都是布尔按 false < true；其余（类型不同、对象、数组）得 null。
 */
export function compareValues(a: unknown, b: unknown): number | null {
  if (isNullish(a) || isNullish(b)) return null;
  const x = toDecimal(a);
  const y = toDecimal(b);
  if (x !== null && y !== null) return x.cmp(y);
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  return null;
}

/** 拼接用的文本：null 当空串，数值按十进制文本，布尔是 true/false；Date、数组、对象不能当文本，得 null。 */
export function toText(v: unknown): string | null {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (v instanceof Decimal) return v.toString();
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "bigint") return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return null;
}

function addValues(a: unknown, b: unknown): unknown {
  // 任一侧是字符串就拼接（包括两侧都是数值字符串："1" + "2" 得 "12"）；否则两侧都是数值才相加；其余 null。
  if (typeof a !== "string" && typeof b !== "string") {
    const x = toDecimal(a);
    if (x === null) return null;
    const y = toDecimal(b);
    if (y === null) return null;
    return x.add(y);
  }
  const x = toText(a);
  const y = toText(b);
  return x === null || y === null ? null : x + y;
}

/** 算术（+ - * / %）与比较（< <= > >= == != === !==）。pos 用来给出错的位置。 */
export function binaryOp(op: BinaryOp, a: unknown, b: unknown, pos: ExprPos): unknown {
  try {
    switch (op) {
      case "+":
        return addValues(a, b);
      case "-":
      case "*": {
        const x = toDecimal(a);
        const y = toDecimal(b);
        if (x === null || y === null) return null;
        return op === "-" ? x.sub(y) : x.mul(y);
      }
      case "/":
      case "%": {
        const x = toDecimal(a);
        const y = toDecimal(b);
        if (x === null || y === null || y.isZero()) return null;
        return op === "/" ? x.div(y) : x.mod(y);
      }
      case "<":
      case "<=":
      case ">":
      case ">=": {
        const c = compareValues(a, b);
        if (c === null) return null;
        return op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : c >= 0;
      }
      case "==":
      case "===":
        return strictEquals(a, b);
      case "!=":
      case "!==":
        return !strictEquals(a, b);
    }
  } catch (error) {
    rethrowAt(error, pos);
  }
}

/** 一元运算：!x 取反；-x、+x 转成 Decimal，不是数值得 null。 */
export function unaryOp(op: UnaryOp, v: unknown, pos: ExprPos): unknown {
  if (op === "!") return !isTruthy(v);
  try {
    const d = toDecimal(v);
    return d === null ? null : op === "-" ? d.neg() : d;
  } catch (error) {
    rethrowAt(error, pos);
  }
}

function forbidden(name: string, pos: ExprPos): ExprError {
  return new ExprError("EXPR", `不允许访问 "${name}"：它通向对象原型`, {
    ...pos,
    hint: "数据里有同名字段时，请先在上游改名",
  });
}

/** 成员访问 a.b：对象为空得 null；数组只有 .length；只读自有属性，没有得 null；不读原型链。 */
export function memberOf(obj: unknown, key: string, pos: ExprPos): unknown {
  if (FORBIDDEN_IDENTIFIERS.has(key)) throw forbidden(key, pos);
  if (obj === null || obj === undefined) return null;
  if (Array.isArray(obj)) return key === "length" ? Decimal.from(obj.length) : null;
  if (typeof obj !== "object") return null;
  return Object.hasOwn(obj, key) ? normalize((obj as Record<string, unknown>)[key]) : null;
}

function toArrayIndex(key: unknown): number | null {
  const d = toDecimal(key);
  if (d === null || !d.isInteger()) return null;
  const i = Number(d.toString());
  return Number.isSafeInteger(i) ? i : null;
}

/** 对象的键：Decimal 按十进制文本，number、bigint、布尔、字符串按文本；null、Date、数组、对象不能作键。 */
function toObjectKey(key: unknown): string | null {
  if (key instanceof Decimal) return key.toString();
  if (isNullish(key) || typeof key === "object") return null;
  return toText(key);
}

/** 下标 a[k]：对象为空或越界得 null。数组按整数下标（负数与越界都是 null），对象按字符串键（只读自有属性）。 */
export function indexAt(obj: unknown, key: unknown, pos: ExprPos): unknown {
  if (obj === null || obj === undefined) return null;
  if (Array.isArray(obj)) {
    const i = toArrayIndex(key);
    if (i === null || i < 0 || i >= obj.length) return null;
    return normalize(obj[i]);
  }
  if (typeof obj !== "object") return null;
  const k = toObjectKey(key);
  if (k === null) return null;
  if (FORBIDDEN_IDENTIFIERS.has(k)) throw forbidden(k, pos);
  return Object.hasOwn(obj, k) ? normalize((obj as Record<string, unknown>)[k]) : null;
}

/** 引用作用域里的名字：没有的名字得 null；只读自有属性。 */
export function lookupName(scope: Scope, name: string, pos: ExprPos): unknown {
  if (FORBIDDEN_IDENTIFIERS.has(name)) throw forbidden(name, pos);
  if (scope === null || typeof scope !== "object") return null;
  return Object.hasOwn(scope, name) ? normalize(scope[name]) : null;
}

/** 往对象上写一个键：用 defineProperty，数据里哪怕有 "__proto__" 这样的键也不会改到原型。 */
export function defineKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** 参数个数不对抛 ExprError（EXPR）。编译时与运行期共用这一处判断。 */
export function checkArity(def: FunctionDef, name: string, count: number, pos: ExprPos): void {
  const atLeast = def.maxArgs === undefined;
  const expected = atLeast ? `至少 ${def.minArgs} 个` : def.maxArgs === def.minArgs ? `${def.minArgs} 个` : `${def.minArgs} 到 ${def.maxArgs} 个`;
  if (count < def.minArgs || (def.maxArgs !== undefined && count > def.maxArgs)) {
    throw new ExprError("EXPR", `函数 ${name} 需要${atLeast ? "" : " "}${expected}参数，实际传入 ${count} 个`, pos);
  }
}

/** 调用已登记的函数：先查参数个数，再把结果里的 undefined、函数规范成 null；函数自己抛的错补上位置。 */
export function callFunction(def: FunctionDef, name: string, args: unknown[], scope: Scope, pos: ExprPos): unknown {
  checkArity(def, name, args.length, pos);
  try {
    return normalize(def.apply(args, scope));
  } catch (error) {
    rethrowAt(error, pos);
  }
}
