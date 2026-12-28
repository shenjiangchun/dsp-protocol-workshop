// Decimal 的测试：十进制定点、半偶舍入、38 位上限、输出规则，以及与 BigInt 手算的对照。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DECIMAL_PLACES, DECIMAL_PRECISION, Decimal, decimalToJs, isDecimal, toDecimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";

const D = Decimal.from;
const MAX = "99999999999999999999.999999999999999999";

/** 执行 fn，返回它抛出的错误。 */
function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("期望抛出错误，但代码正常返回了");
}

function expectLimit(fn: () => unknown): ExprError {
  const error = caught(fn);
  assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
  assert.equal(error.code, "LIMIT");
  return error;
}

describe("Decimal 构造", () => {
  test("字符串按十进制文本原样解析，不经过双精度", () => {
    assert.equal(D("0.1").toString(), "0.1");
    assert.equal(D("123.4500").toString(), "123.45");
    assert.equal(D("1e3").toString(), "1000");
    assert.equal(D("-2.5").toString(), "-2.5");
    assert.equal(D("007").toString(), "7");
    assert.equal(D("1.5e-7").toString(), "0.00000015");
    assert.equal(D("2.5E+2").toString(), "250");
    assert.equal(D(" 12 ").toString(), "12");
    assert.equal(D(".5").toString(), "0.5");
    assert.equal(D("5.").toString(), "5");
  });

  test("number 先转成文本再解析", () => {
    assert.equal(D(0.1).toString(), "0.1");
    assert.equal(D(1e19).toString(), "10000000000000000000");
    assert.equal(D(-0).toString(), "0");
    // 双精度自己的误差原样保留：不替调用方掩盖，也不悄悄修正。
    assert.equal(D(0.1 + 0.2).toString(), "0.30000000000000004");
    assert.equal(D(1.5e-7).toString(), "0.00000015");
  });

  test("bigint 与 Decimal", () => {
    assert.equal(D(123n).toString(), "123");
    assert.equal(D(-5n).toString(), "-5");
    const d = D(1);
    assert.equal(D(d), d);
  });

  test("非法输入抛 TypeError", () => {
    for (const bad of ["", "abc", "1,000", "0x10", "1_000", "12px", "1e", "--1", "1.2.3"]) {
      assert.throws(() => D(bad), TypeError, bad);
    }
    assert.throws(() => D(NaN), TypeError);
    assert.throws(() => D(Infinity), TypeError);
    assert.throws(() => D(-Infinity), TypeError);
    assert.throws(() => D(true as unknown as number), TypeError);
  });

  test("超过 18 位小数的部分半偶舍入", () => {
    assert.equal(D("0.1234567890123456789").toString(), "0.123456789012345679");
    assert.equal(D("1.0000000000000000005").toString(), "1");
    assert.equal(D("1.0000000000000000015").toString(), "1.000000000000000002");
    assert.equal(D("1e-19").toString(), "0");
    assert.equal(D("5e-19").toString(), "0");
    assert.equal(D("6e-19").toString(), "0.000000000000000001");
    assert.equal(D("15e-19").toString(), "0.000000000000000002");
    assert.equal(D(`1.${"0".repeat(100)}1`).toString(), "1");
    // 有效数字很长时整数部分与小数位都要算对。
    assert.equal(D(`1.${"0".repeat(18)}5${"0".repeat(100)}`).toString(), "1");
    assert.equal(D(`1.${"0".repeat(18)}5${"0".repeat(100)}1`).toString(), "1.000000000000000001");
    assert.equal(D(`9.${"9".repeat(200)}`).toString(), "10");
    assert.equal(D(`0.${"0".repeat(17)}111${"0".repeat(200)}1`).toString(), "0.000000000000000001");
    assert.equal(D(`12345678901234567890.${"0".repeat(17)}51${"0".repeat(100)}`).toString(), "12345678901234567890.000000000000000005");
  });

  test("超大或超小的指数不会卡死：直接报 LIMIT 或得 0", () => {
    expectLimit(() => D("1e99999999"));
    expectLimit(() => D("1e+" + "9".repeat(50)));
    assert.equal(D("1e-99999999").toString(), "0");
    assert.equal(D(`5${"0".repeat(200)}e-220`).toString(), "0");
    expectLimit(() => D(`9${"0".repeat(300)}`));
  });
});

describe("38 位有效数字上限", () => {
  test("常量：18 位小数、38 位有效数字", () => {
    assert.equal(DECIMAL_PLACES, 18);
    assert.equal(DECIMAL_PRECISION, 38);
  });

  test("整数部分最多 20 位：刚好 38 位有效数字可以", () => {
    assert.equal(D(MAX).toString(), MAX);
    assert.equal(D("12345678901234567890.123456789012345678").toString(), "12345678901234567890.123456789012345678");
    assert.equal(D("-99999999999999999999.999999999999999999").toString(), `-${MAX}`);
  });

  test("字面量超出上限抛 LIMIT", () => {
    expectLimit(() => D("100000000000000000000"));
    expectLimit(() => D("1e20"));
    expectLimit(() => D("123456789012345678901"));
    expectLimit(() => D("-1e20"));
    expectLimit(() => D("99999999999999999999.9999999999999999995"));
    expectLimit(() => D(10n ** 20n));
    expectLimit(() => D(1e21));
  });

  test("运算结果超出上限抛 ExprError（LIMIT），并带修复提示", () => {
    const error = expectLimit(() => D(MAX).add("0.000000000000000001"));
    assert.match(error.message, /38 位有效数字/);
    assert.match(error.hint ?? "", /拆|换算/);
    expectLimit(() => D("1e19").mul(10));
    expectLimit(() => D("1e19").div("0.1"));
    expectLimit(() => D("-1e19").mul(10));
    expectLimit(() => D("99999999999999999999.99").round(0));
    expectLimit(() => D("1e10").mul(D("1e10")));
  });

  test("没超上限的运算正常", () => {
    assert.equal(D("1e19").add("1e19").toString(), "20000000000000000000");
    assert.equal(D("1e18").mul("-10").toString(), "-10000000000000000000");
    assert.equal(D("1e10").mul(D("1e9")).toString(), "10000000000000000000");
  });
});

describe("四则运算", () => {
  test("0.1 + 0.2 等于 0.3", () => {
    assert.equal(D("0.1").add(D("0.2")).toString(), "0.3");
    assert.equal(D(0.1).add(D(0.2)).toString(), "0.3");
    assert.equal(D("0.3").sub(D("0.1")).sub(D("0.2")).toString(), "0");
    assert.ok(D("0.1").add(D("0.2")).equals("0.3"));
  });

  test("1 / 3 * 3 与 1 的差小于 1e-17", () => {
    const product = D(1).div(3).mul(3);
    assert.equal(product.toString(), "0.999999999999999999");
    const diff = D(1).sub(product).toNumber();
    assert.ok(diff !== null && diff > 0 && diff < 1e-17, `差应为 1e-18，实际为 ${diff}`);
  });

  test("2.5 / 1 保留小数", () => {
    assert.equal(D("2.5").div(1).toString(), "2.5");
    assert.equal(D("2.50").div("1.0").toString(), "2.5");
  });

  test("减法与乘法精确", () => {
    assert.equal(D("1.5").sub("0.25").toString(), "1.25");
    assert.equal(D("0.25").sub("1.5").toString(), "-1.25");
    assert.equal(D("1.5").mul("2.25").toString(), "3.375");
    assert.equal(D("0.1").mul("0.2").toString(), "0.02");
    assert.equal(D("-3").mul("4").toString(), "-12");
    assert.equal(D("-3").mul("-4").toString(), "12");
    assert.equal(D("1e-9").mul("1000000000").toString(), "1");
  });

  test("乘法半偶舍入到 18 位小数", () => {
    assert.equal(D("0.000000000000000001").mul("0.5").toString(), "0");
    assert.equal(D("0.000000000000000001").mul("0.6").toString(), "0.000000000000000001");
    assert.equal(D("1.000000000000000001").mul(D("1.000000000000000001")).toString(), "1.000000000000000002");
    assert.equal(D("3.000000000000000001").mul("2").toString(), "6.000000000000000002");
  });

  test("除法半偶舍入到 18 位小数", () => {
    assert.equal(D(1).div(4).toString(), "0.25");
    assert.equal(D(1).div(8).toString(), "0.125");
    assert.equal(D(10).div(4).toString(), "2.5");
    assert.equal(D(2).div(3).toString(), "0.666666666666666667");
    assert.equal(D(1).div(7).toString(), "0.142857142857142857");
    assert.equal(D(355).div(113).toString(), "3.141592920353982301");
    assert.equal(D(1).div(6).toString(), "0.166666666666666667");
  });

  test("除法恰好一半时取偶数", () => {
    assert.equal(D("1e-18").div(2).toString(), "0");
    assert.equal(D("3e-18").div(2).toString(), "0.000000000000000002");
    assert.equal(D("5e-18").div(2).toString(), "0.000000000000000002");
    assert.equal(D("7e-18").div(2).toString(), "0.000000000000000004");
    assert.equal(D("-3e-18").div(2).toString(), "-0.000000000000000002");
    assert.equal(D("-5e-18").div(2).toString(), "-0.000000000000000002");
  });

  test("除以零、模零抛普通 Error，不是 ExprError", () => {
    for (const op of [() => D(1).div(0), () => D(1).div("0.00"), () => D(0).div(0), () => D(1).mod(0)]) {
      const error = caught(op);
      assert.ok(error instanceof Error, "应抛出 Error");
      assert.ok(!(error instanceof ExprError), "不应是 ExprError：求值层靠普通 Error 把它变成 null");
    }
  });

  test("余数的符号跟被除数相同", () => {
    assert.equal(D(7).mod(3).toString(), "1");
    assert.equal(D("-7").mod(3).toString(), "-1");
    assert.equal(D(7).mod("-3").toString(), "1");
    assert.equal(D("-7").mod("-3").toString(), "-1");
    assert.equal(D("7.5").mod(2).toString(), "1.5");
    assert.equal(D("0.5").mod("0.3").toString(), "0.2");
    assert.equal(D(1).mod("0.3").toString(), "0.1");
    assert.equal(D("1e-17").mod("3e-18").toString(), "0.000000000000000001");
  });

  test("cmp 返回 -1、0、1，跨类型也能比", () => {
    assert.equal(D(1).cmp(2), -1);
    assert.equal(D(2).cmp(1), 1);
    assert.equal(D("2.50").cmp("2.5"), 0);
    assert.equal(D(1).cmp(1n), 0);
    assert.equal(D(1).cmp("0.999999999999999999"), 1);
    assert.equal(D("-1").cmp("-2"), 1);
    assert.equal(D(0).cmp("-0"), 0);
  });

  test("neg 与 abs：没有负零", () => {
    assert.equal(D(5).neg().toString(), "-5");
    assert.equal(D("-5").neg().toString(), "5");
    assert.equal(D(0).neg().toString(), "0");
    assert.equal(D("-0").toString(), "0");
    assert.equal(D("-0").isZero(), true);
    assert.equal(D("-12.5").abs().toString(), "12.5");
    assert.equal(D("12.5").abs().toString(), "12.5");
    assert.equal(D(0).abs().toString(), "0");
  });

  test("静态方法与实例方法结果一致，参数可以是字符串、number、bigint", () => {
    assert.equal(Decimal.add("0.1", "0.2").toString(), "0.3");
    assert.equal(Decimal.sub(1, 0.25).toString(), "0.75");
    assert.equal(Decimal.mul("1.5", 2n).toString(), "3");
    assert.equal(Decimal.div(10, 4).toString(), "2.5");
    assert.equal(Decimal.mod(-7, 3).toString(), "-1");
    assert.equal(Decimal.cmp(1, 2), -1);
    assert.equal(Decimal.neg(5).toString(), "-5");
    assert.equal(Decimal.abs("-5").toString(), "5");
    assert.equal(Decimal.round("2.345", 2).toString(), "2.34");
    assert.equal(D(1).add(2n).toString(), "3");
  });

  test("ZERO 与 ONE", () => {
    assert.equal(Decimal.ZERO.toString(), "0");
    assert.equal(Decimal.ONE.toString(), "1");
    assert.equal(Decimal.ONE.mul(Decimal.ZERO).toString(), "0");
    assert.equal(Decimal.ONE.add(Decimal.ONE).toString(), "2");
    assert.equal(Decimal.ZERO.isZero(), true);
  });
});

describe("round 半偶舍入", () => {
  test("2.345.round(2) 得 2.34：正好一半，2.34 的末位 4 是偶数，保持不变", () => {
    assert.equal(D("2.345").round(2).toString(), "2.34");
  });

  test("2.355.round(2) 得 2.36：2.355 在 18 位小数下精确可表示，正好一半，取末位为偶数的一侧", () => {
    // 2.35 在定点表示里就是 2.355000000000000000，不带任何二进制误差，所以是真正的“五”。
    // 两个候选 2.35（末位 5，奇数）与 2.36（末位 6，偶数）里取 2.36。
    // JS 里 (2.355).toFixed(2) 得 "2.35"，是因为双精度的 2.355 实际是 2.35499999…，不到一半；定点数没有这个问题。
    assert.equal(D("2.355").round(2).toString(), "2.36");
    assert.equal(D(2.355).round(2).toString(), "2.36");
    assert.equal(D("-2.355").round(2).toString(), "-2.36");
  });

  test("其余恰好一半的用例", () => {
    assert.equal(D("2.365").round(2).toString(), "2.36");
    assert.equal(D("2.375").round(2).toString(), "2.38");
    assert.equal(D("2.5").round().toString(), "2");
    assert.equal(D("3.5").round(0).toString(), "4");
    assert.equal(D("-2.5").round(0).toString(), "-2");
    assert.equal(D("-3.5").round(0).toString(), "-4");
    assert.equal(D("0.5").round(0).toString(), "0");
    assert.equal(D("1.5").round(0).toString(), "2");
    assert.equal(D("0.125").round(2).toString(), "0.12");
    assert.equal(D("0.135").round(2).toString(), "0.14");
  });

  test("不是一半时按远近", () => {
    assert.equal(D("2.3451").round(2).toString(), "2.35");
    assert.equal(D("2.3449").round(2).toString(), "2.34");
    assert.equal(D("1.4").round(0).toString(), "1");
    assert.equal(D("1.6").round(0).toString(), "2");
    assert.equal(D("-1.5").round(0).toString(), "-2");
    assert.equal(D("999.995").round(2).toString(), "1000");
  });

  test("负位数舍入到十位、百位", () => {
    assert.equal(D("1234").round(-2).toString(), "1200");
    assert.equal(D("1250").round(-2).toString(), "1200");
    assert.equal(D("1350").round(-2).toString(), "1400");
    assert.equal(D("1234.56").round(-1).toString(), "1230");
    assert.equal(D("-1250").round(-2).toString(), "-1200");
    assert.equal(D("-1350").round(-2).toString(), "-1400");
  });

  test("位数不小于 18 时原样返回；位数不是整数抛 RangeError", () => {
    assert.equal(D("1.5").round(18).toString(), "1.5");
    assert.equal(D("1.5").round(30).toString(), "1.5");
    assert.equal(D("1.000000000000000001").round(18).toString(), "1.000000000000000001");
    assert.throws(() => D(1).round(1.5), RangeError);
    assert.throws(() => D(1).round(NaN), RangeError);
  });
});

describe("输出", () => {
  test("toString 不带多余的后导零，不输出科学计数法", () => {
    assert.equal(D("1000").toString(), "1000");
    assert.equal(D("1e-7").toString(), "0.0000001");
    assert.equal(D("1.2300").toString(), "1.23");
    assert.equal(D("100.00").toString(), "100");
    assert.equal(D("-0.5").toString(), "-0.5");
    assert.equal(D("1e-18").toString(), "0.000000000000000001");
    assert.equal(D("1e19").toString(), "10000000000000000000");
    assert.equal(String(D("1e19")), "10000000000000000000");
  });

  test("toNumber：有效数字不超过 15 位转 number，否则 null", () => {
    assert.equal(D("0.1").toNumber(), 0.1);
    assert.equal(D("123456789012345").toNumber(), 123456789012345);
    assert.equal(D("10000000000000000000").toNumber(), 1e19);
    assert.equal(D("1234567890123456").toNumber(), null);
    assert.equal(D("12345678901234.56").toNumber(), null);
    assert.equal(D("0.123456789012345678").toNumber(), null);
    assert.equal(D("-1234567890123456").toNumber(), null);
  });

  test("toJSON 与 decimalToJs：能转就转数字，否则字符串", () => {
    assert.equal(JSON.stringify({ a: D("0.1"), b: D("12345678901234567"), c: D("1.5"), d: D("-0.5") }), '{"a":0.1,"b":"12345678901234567","c":1.5,"d":-0.5}');
    assert.equal(decimalToJs(D("12.5")), 12.5);
    assert.equal(decimalToJs(D("0.123456789012345678")), "0.123456789012345678");
    assert.equal(decimalToJs(D("1000")), 1000);
    assert.equal(D("1e-7").toJSON(), 1e-7);
  });

  test("significantDigits：去掉后导零后的位数", () => {
    assert.equal(D("1000").significantDigits(), 1);
    assert.equal(D("0.001").significantDigits(), 1);
    assert.equal(D("12.30").significantDigits(), 3);
    assert.equal(D(0).significantDigits(), 0);
    assert.equal(D("123456789012345678").significantDigits(), 18);
    assert.equal(D(MAX).significantDigits(), 38);
  });

  test("isZero、isInteger、equals", () => {
    assert.equal(D("0.00").isZero(), true);
    assert.equal(D("0.000000000000000001").isZero(), false);
    assert.equal(D("3.0").isInteger(), true);
    assert.equal(D("-3").isInteger(), true);
    assert.equal(D("3.000000000000000001").isInteger(), false);
    assert.equal(D("2.5").isInteger(), false);
    assert.equal(D("1.0").equals(1), true);
    assert.equal(D(1).equals("1.00"), true);
    assert.equal(D(1).equals("1.000000000000000001"), false);
  });
});

describe("toDecimal 与 isDecimal", () => {
  test("number 转字符串再解析；Infinity、NaN 得 null", () => {
    assert.equal(toDecimal(0.1)?.toString(), "0.1");
    assert.equal(toDecimal(12)?.toString(), "12");
    assert.equal(toDecimal(-0)?.toString(), "0");
    assert.equal(toDecimal(Infinity), null);
    assert.equal(toDecimal(-Infinity), null);
    assert.equal(toDecimal(NaN), null);
  });

  test("数值字符串得 Decimal，其他字符串得 null", () => {
    assert.equal(toDecimal("12.5")?.toString(), "12.5");
    assert.equal(toDecimal(" 7 ")?.toString(), "7");
    assert.equal(toDecimal("1e3")?.toString(), "1000");
    for (const text of ["abc", "", "  ", "12px", "1,000", "0x10"]) assert.equal(toDecimal(text), null, text);
  });

  test("布尔、null、undefined、数组、对象得 null", () => {
    assert.equal(toDecimal(true), null);
    assert.equal(toDecimal(false), null);
    assert.equal(toDecimal(null), null);
    assert.equal(toDecimal(undefined), null);
    assert.equal(toDecimal([1]), null);
    assert.equal(toDecimal({}), null);
    assert.equal(toDecimal(() => 1), null);
  });

  test("Decimal 原样返回；bigint 与 Date 也转", () => {
    const d = D("9.99");
    assert.equal(toDecimal(d), d);
    assert.equal(toDecimal(42n)?.toString(), "42");
    assert.equal(toDecimal(new Date(1500))?.toString(), "1500");
    assert.equal(toDecimal(new Date(NaN)), null);
    assert.equal(toDecimal(Symbol("x")), null);
  });

  test("数值超出 38 位有效数字时抛 LIMIT", () => {
    expectLimit(() => toDecimal(1e21));
    expectLimit(() => toDecimal("1e22"));
  });

  test("isDecimal", () => {
    assert.equal(isDecimal(D(1)), true);
    assert.equal(isDecimal(1), false);
    assert.equal(isDecimal("1"), false);
    assert.equal(isDecimal(null), false);
  });
});

// ---- 与 BigInt 手算对照 ----

/** 把十进制字符串放大 10^18 倍成 BigInt（只用于准备测试数据）。 */
function scaled(text: string): bigint {
  const negative = text.startsWith("-");
  const [integer, fraction = ""] = text.replace("-", "").split(".");
  const value = BigInt(integer + fraction.padEnd(18, "0"));
  return negative ? -value : value;
}

/**
 * 独立的参考实现：用逐位长除法算出 numerator / denominator 的十进制展开，
 * 保留 18 位小数，第 19 位起按半偶舍入。与被测的 BigInt 定点实现走的是不同的路。
 */
function reference(numerator: bigint, denominator: bigint): string {
  const negative = (numerator < 0n) !== (denominator < 0n);
  const a = numerator < 0n ? -numerator : numerator;
  const b = denominator < 0n ? -denominator : denominator;
  const integer = (a / b).toString();
  let rest = a % b;
  let digits = "";
  for (let i = 0; i < 19; i += 1) {
    rest *= 10n;
    digits += (rest / b).toString();
    rest %= b;
  }
  // 前 18 位保留，第 19 位决定进位；rest 不为 0 说明后面还有非零数字。
  const kept = BigInt(digits.slice(0, 18));
  const rounding = Number(digits[18]);
  const up = rounding > 5 || (rounding === 5 && (rest !== 0n || kept % 2n === 1n));
  const fraction = (kept + (up ? 1n : 0n)).toString().padStart(18, "0");
  const carry = fraction.length > 18 ? "1" : "";
  const text = `${carry}${integer}.${fraction.slice(0, 18)}`.replace(/\.?0+$/, "");
  return negative && text !== "0" ? `-${text}` : text;
}

const MULTIPLICATION_CASES: readonly (readonly [string, string])[] = [
  ["0.1", "0.2"],
  ["1.5", "2.25"],
  ["12.345", "0.000678"],
  ["3.141592653589793", "2.718281828459045"],
  ["123456789.123456789", "987654321.987654321"],
  ["0.000000000000000001", "0.5"],
  ["0.000000000000000001", "0.6"],
  ["0.333333333333333333", "3"],
  ["-7.5", "4.2"],
  ["0.29", "0.11"],
  ["999999999999999.99999", "9.99999"],
  ["1.000000000000000001", "1.000000000000000001"],
  ["2.5", "4"],
  ["0.000000001", "1000000000"],
  ["0.07", "0.03"],
  ["1234.5678", "-0.00009"],
  ["1", "1"],
  ["0", "123.456"],
  ["99999999999999999999", "0.5"],
  ["70.7", "0.1414"],
];

const DIVISION_CASES: readonly (readonly [string, string])[] = [
  ["1", "3"],
  ["2", "3"],
  ["1", "7"],
  ["10", "4"],
  ["1", "8"],
  ["0.000000000000000001", "2"],
  ["0.000000000000000003", "2"],
  ["0.000000000000000005", "2"],
  ["0.000000000000000007", "2"],
  ["-1", "3"],
  ["22", "7"],
  ["355", "113"],
  ["1", "-3"],
  ["-10", "-4"],
  ["-22", "7"],
  ["355", "-113"],
  ["-0.000000000000000003", "-2"],
  ["1", "6"],
  ["0.1", "0.3"],
  ["123456.789", "0.001234"],
  ["99999999999999999999", "3"],
  ["0", "7"],
  ["-100", "0.01"],
  ["5", "0.000000000000000001"],
  ["1", "0.000000000000000003"],
];

describe("与 BigInt 手算对照", () => {
  const handPicked: readonly (readonly [string, string])[] = [
    ["0.1 * 0.2", "0.02"],
    ["1.5 * 2.25", "3.375"],
    ["1 / 8", "0.125"],
    ["10 / 4", "2.5"],
    ["2 / 3", "0.666666666666666667"],
    ["1 / 7", "0.142857142857142857"],
    ["1 / 3 * 3", "0.999999999999999999"],
    ["22 / 7", "3.142857142857142857"],
    ["-1 / 3", "-0.333333333333333333"],
    ["1 / 6", "0.166666666666666667"],
  ];

  test("手算的已知结果", () => {
    const actual: Record<string, string> = {
      "0.1 * 0.2": D("0.1").mul("0.2").toString(),
      "1.5 * 2.25": D("1.5").mul("2.25").toString(),
      "1 / 8": D(1).div(8).toString(),
      "10 / 4": D(10).div(4).toString(),
      "2 / 3": D(2).div(3).toString(),
      "1 / 7": D(1).div(7).toString(),
      "1 / 3 * 3": D(1).div(3).mul(3).toString(),
      "22 / 7": D(22).div(7).toString(),
      "-1 / 3": D(-1).div(3).toString(),
      "1 / 6": D(1).div(6).toString(),
    };
    for (const [label, expected] of handPicked) assert.equal(actual[label], expected, label);
  });

  test("乘法 20 组：与逐位长除法的参考实现一致", () => {
    // (a × 10^-18) × (b × 10^-18) = a × b × 10^-36。
    for (const [a, b] of MULTIPLICATION_CASES) {
      const expected = reference(scaled(a) * scaled(b), 10n ** 36n);
      assert.equal(D(a).mul(D(b)).toString(), expected, `${a} * ${b}`);
    }
  });

  test("除法 20 组：与逐位长除法的参考实现一致", () => {
    for (const [a, b] of DIVISION_CASES) {
      const expected = reference(scaled(a), scaled(b));
      assert.equal(D(a).div(D(b)).toString(), expected, `${a} / ${b}`);
    }
  });

  test("随机 100 组乘除：与参考实现一致", () => {
    const random = prng(20260326);
    const digits = (n: number): string => Array.from({ length: n }, () => Math.floor(random() * 10)).join("");
    const pick = (): string => {
      const integer = String(1 + Math.floor(random() * 9)) + digits(Math.floor(random() * 6));
      const fraction = random() < 0.5 ? "" : `.${digits(1 + Math.floor(random() * 18))}`;
      return (random() < 0.3 ? "-" : "") + integer + fraction;
    };
    for (let i = 0; i < 100; i += 1) {
      const a = pick();
      const b = pick();
      assert.equal(D(a).mul(b).toString(), reference(scaled(a) * scaled(b), 10n ** 36n), `${a} * ${b}`);
      assert.equal(D(a).div(b).toString(), reference(scaled(a), scaled(b)), `${a} / ${b}`);
    }
  });
});

/** 确定性的伪随机数（mulberry32），让随机测试可以复现。 */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
