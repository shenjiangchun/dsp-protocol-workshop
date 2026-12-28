// 测试共用的夹具：手写的表达式求值器替身、样例数据与断言辅助。
//
// 求值器替身支持：字段名、字段名 >|<|>=|<= 数字、字段名 + 数字、字段名 === 值、字段名 != null。
// 数值不分来源：表格里的数进入算子后是 Decimal，替身把 number 与 Decimal 都转成 Decimal 再算。
// 非数值参与的算术与比较一律返回 null / false，模拟真实求值器对空值的处理。

import assert from "node:assert/strict";
import type { Table } from "../src/core/table.ts";
import { tableFromRows } from "../src/core/table.ts";
import { Decimal, decimalToJs, isDecimal, toDecimal } from "../src/expr/decimal.ts";
import { FormulaError } from "../src/formula/errors.ts";
import type { EvalExpr } from "../src/formula/types.ts";

const FIELD = "[A-Za-z_][A-Za-z0-9_.]*";
const NUMBER = String.raw`-?\d+(?:\.\d+)?`;
const FIELD_ONLY = new RegExp(`^${FIELD}$`);
const NUMBER_ONLY = new RegExp(`^${NUMBER}$`);
const STRING_LITERAL = /^(?:"[^"]*"|'[^']*')$/;
const COMPARISONS = ["===", "!=", ">=", "<=", ">", "<"] as const;

function parseLiteral(text: string): unknown {
  const literal = text.trim();
  if (NUMBER_ONLY.test(literal)) return Decimal.from(literal);
  if (STRING_LITERAL.test(literal)) return literal.slice(1, -1);
  if (literal === "true") return true;
  if (literal === "false") return false;
  if (literal === "null") return null;
  throw new Error(`测试求值器不支持的值：${text}`);
}

/** 数值（number 或 Decimal）转成 Decimal；其余类型得 null。 */
function numeric(value: unknown): Decimal | null {
  if (isDecimal(value)) return value;
  return typeof value === "number" ? toDecimal(value) : null;
}

function compare(left: unknown, operator: string, right: unknown): unknown {
  // 数与数按大小比较，不分 number 与 Decimal；其余类型严格比较。
  const a = numeric(left);
  const b = numeric(right);
  if (operator === "===") return a !== null && b !== null ? a.cmp(b) === 0 : left === right;
  // 约定 "字段名 != null" 表示字段有值（null 与 undefined 都算没有值）。
  if (operator === "!=") {
    if (right === null) return left !== null && left !== undefined;
    return a !== null && b !== null ? a.cmp(b) !== 0 : left !== right;
  }
  if (a === null || b === null) return false;
  const order = a.cmp(b);
  switch (operator) {
    case ">":
      return order > 0;
    case "<":
      return order < 0;
    case ">=":
      return order >= 0;
    case "<=":
      return order <= 0;
    default:
      return false;
  }
}

/** 创建求值器替身。每次调用返回一个新函数，便于在测试里统计调用次数。 */
export function createEvalExpr(): EvalExpr {
  return (expr, scope) => {
    const source = expr.trim();
    if (FIELD_ONLY.test(source)) return scope[source];

    for (const operator of COMPARISONS) {
      const at = source.indexOf(operator);
      if (at < 0) continue;
      const field = source.slice(0, at).trim();
      if (!FIELD_ONLY.test(field)) continue;
      return compare(scope[field], operator, parseLiteral(source.slice(at + operator.length)));
    }

    const plus = source.indexOf("+");
    if (plus > 0) {
      const field = source.slice(0, plus).trim();
      const rest = source.slice(plus + 1).trim();
      if (FIELD_ONLY.test(field) && NUMBER_ONLY.test(rest)) {
        const left = numeric(scope[field]);
        return left === null ? null : left.add(rest);
      }
    }

    throw new Error(`测试求值器不支持的表达式：${expr}`);
  };
}

export const evalExpr: EvalExpr = createEvalExpr();
export const noBase: Record<string, unknown> = {};

/** 执行 fn 并返回它抛出的错误；没有抛出时让测试失败。 */
export function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("期望抛出错误，但代码正常返回了");
}

/** 断言 fn 抛出带指定 op、信息匹配 pattern 的 FormulaError，并返回该错误。 */
export function expectFormulaError(fn: () => unknown, op: string, pattern: RegExp): FormulaError {
  const error = catchError(fn);
  assert.ok(error instanceof FormulaError, `应抛出 FormulaError，实际为：${String(error)}`);
  assert.equal(error.op, op);
  assert.match(error.message, pattern);
  return error;
}

/** 表格的 JSON 快照，用于断言算子没有修改输入。 */
export function snapshot(table: Table): string {
  return JSON.stringify(table);
}

/**
 * 把表格、行、数组或取值里的 Decimal 换成输出时的 JS 值（能无损转成 number 的转 number，否则是字符串），
 * 便于与字面量比较。沿着数组与普通对象一路走下去；Date 等其它对象原样保留。
 */
export function plain<T>(value: T): T {
  if (isDecimal(value)) return decimalToJs(value) as T;
  if (Array.isArray(value)) return value.map((item) => plain(item)) as T;
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)])) as T;
  }
  return value;
}

/** 断言实际值（表格、行、行数组或取值数组）与字面量相等：里面的 Decimal 先换成输出时的 JS 值再比较。 */
export function deepEqual(actual: unknown, expected: unknown): void {
  assert.deepEqual(plain(actual), expected);
}

/** 取出某一列的全部取值（按行序），Decimal 已换成输出时的 JS 值。 */
export function column(table: Table, name: string): unknown[] {
  return plain(table.rows.map((row) => row[name]));
}

export const people = [
  { id: 1, name: "张三", dept: "研发", salary: 12000 },
  { id: 2, name: "李四", dept: "研发", salary: 9000 },
  { id: 3, name: "王五", dept: "市场", salary: 8000 },
  { id: 4, name: "赵六", dept: "市场", salary: null },
  { id: 5, name: "孙七", dept: "人事", salary: 7000 },
];

export const peopleTable: Table = tableFromRows(people);

export const departments: Table = tableFromRows([
  { dept: "研发", code: "RD", budget: 50000 },
  { dept: "市场", code: "MKT", budget: 30000 },
]);
