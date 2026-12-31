// 内置函数的测试：函数表完整性与参数个数、数学、字符串、日期与时区、列表。
// 每个函数至少两个用例，含参数个数错误与类型错误。

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileExpr } from "../src/expr/compile.ts";
import { Decimal, isDecimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";
import { builtinFunctions } from "../src/expr/functions.ts";

type Scope = Record<string, unknown>;

const run = (src: string, scope: Scope = {}): unknown => compileExpr(src)(scope);
/** 数字结果给出十进制文本，其余给出 JSON 文本。 */
const json = (src: string, scope: Scope = {}): string => {
  const value = run(src, scope);
  return value instanceof Decimal ? value.toString() : (JSON.stringify(value) ?? "undefined");
};

/** 执行 fn，断言它抛出 ExprError 并返回。 */
function errorOf(fn: () => unknown): ExprError {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
  assert.equal(error.code, "EXPR");
  return error;
}

const orders = [
  { id: 1, region: "A", amount: 100, qty: 1, name: "x" },
  { id: 2, region: "B", amount: 250, qty: 2, name: "y" },
  { id: 3, region: "A", amount: null, qty: 3, name: "z" },
  { id: 4, region: null, amount: 50, qty: null, name: "w" },
];
const withOrders: Scope = { orders };
const ids = (src: string, scope: Scope = withOrders): string => json(`pluck(${src}, "id")`, scope);

describe("函数表", () => {
  const expected: Readonly<Record<string, readonly [number, number | undefined]>> = {
    abs: [1, 1], round: [1, 2], floor: [1, 1], ceil: [1, 1], min: [1, undefined], max: [1, undefined], sum: [1, undefined],
    avg: [1, undefined], coalesce: [1, undefined], cast: [2, 2],
    len: [1, 1], upper: [1, 1], lower: [1, 1], trim: [1, 1], substr: [2, 3], split: [2, 2], join: [1, 2], replace: [3, 3],
    includes: [2, 2], startsWith: [2, 2], endsWith: [2, 2], concat: [1, undefined],
    date: [1, 1], dateFormat: [2, 3], addDays: [2, 2], diffDays: [2, 2], year: [1, 1], month: [1, 1], day: [1, 1],
    addMonths: [2, 2], periodStart: [2, 4], periodEnd: [2, 4],
    sumBy: [2, 2], avgBy: [2, 2], filterBy: [3, 3], sortBy: [2, 2], groupBy: [2, 2], pluck: [2, 2], unique: [1, 1],
    first: [1, 1], last: [1, 1], flatten: [1, 1], keys: [1, 1], values: [1, 1],
  };

  test("数学、字符串、日期、期间、列表五类共 44 个函数，没有输出类函数", () => {
    assert.deepEqual([...builtinFunctions.keys()].sort(), Object.keys(expected).sort());
    assert.equal(builtinFunctions.size, 44);
    for (const name of ["num", "pct", "json", "table", "column", "seriesBy", "md", "image", "SUM", "Length"]) {
      assert.equal(builtinFunctions.has(name), false, name);
    }
    for (const [name, [minArgs, maxArgs]] of Object.entries(expected)) {
      const def = builtinFunctions.get(name);
      assert.ok(def !== undefined, name);
      assert.equal(def.minArgs, minArgs, name);
      assert.equal(def.maxArgs, maxArgs, name);
      assert.equal(typeof def.apply, "function", name);
    }
  });

  test("参数个数不对抛 ExprError（EXPR），编译期就能发现", () => {
    const args = (n: number): string => Array.from({ length: n }, () => "null").join(", ");
    for (const [name, [minArgs, maxArgs]] of Object.entries(expected)) {
      const tooFew = errorOf(() => compileExpr(`${name}(${args(minArgs - 1)})`));
      assert.match(tooFew.message, new RegExp(`函数 ${name} 需要.*实际传入 ${minArgs - 1} 个`), name);
      if (maxArgs === undefined) {
        assert.doesNotThrow(() => compileExpr(`${name}(${args(30)})`), name);
        continue;
      }
      const tooMany = errorOf(() => compileExpr(`${name}(${args(maxArgs + 1)})`));
      assert.match(tooMany.message, new RegExp(`函数 ${name} 需要.*实际传入 ${maxArgs + 1} 个`), name);
    }
    assert.match(errorOf(() => compileExpr("coalesce()")).message, /需要至少 1 个参数，实际传入 0 个/);
    assert.match(errorOf(() => compileExpr("split('a')")).message, /需要 2 个参数，实际传入 1 个/);
    assert.match(errorOf(() => compileExpr("substr('a', 1, 2, 3)")).message, /需要 2 到 3 个参数，实际传入 4 个/);
  });

  test("内置函数的 apply 可以直接调用，作用域经第二个参数传入", () => {
    const dateFormat = builtinFunctions.get("dateFormat");
    assert.ok(dateFormat !== undefined);
    assert.equal(dateFormat.apply([0, "YYYY-MM-DD HH:mm"], { ctx: { tz: "UTC" } }), "1970-01-01 00:00");
    assert.equal(dateFormat.apply([0, "YYYY-MM-DD HH:mm"], { ctx: { tz: "Asia/Shanghai" } }), "1970-01-01 08:00");
    assert.equal(dateFormat.apply([0, "YYYY-MM-DD HH:mm"], {}), "1970-01-01 08:00");
  });
});

describe("数学函数", () => {
  test("abs", () => {
    assert.equal(json("abs(-3.5)"), "3.5");
    assert.equal(json("abs(4)"), "4");
    assert.equal(json('abs("-2.5")'), "2.5");
    assert.equal(json("abs(a)", { a: -0.1 }), "0.1");
    assert.equal(json("abs(a)", { a: 0 }), "0");
    assert.equal(json("abs(null)"), "null");
    assert.match(errorOf(() => run('abs("abc")')).message, /函数 abs 的第 1 个参数应该是数值，实际是字符串 "abc"/);
    assert.match(errorOf(() => run("abs(true)")).message, /函数 abs 的第 1 个参数应该是数值/);
  });

  test("round：半偶舍入", () => {
    assert.equal(json("round(2.345, 2)"), "2.34");
    // 2.355 在定点表示下正好一半，取末位为偶数的一侧。
    assert.equal(json("round(2.355, 2)"), "2.36");
    assert.equal(json("round(-2.355, 2)"), "-2.36");
    assert.equal(json("round(2.5)"), "2");
    assert.equal(json("round(3.5)"), "4");
    assert.equal(json("round(-2.5)"), "-2");
    assert.equal(json("round(1.5)"), "2");
    assert.equal(json("round(1234.567, -2)"), "1200");
    assert.equal(json("round(1.23456, 4)"), "1.2346");
    assert.equal(json('round(3.14159, "2")'), "3.14");
    assert.equal(json("round(a, 2)", { a: 0.1 + 0.2 }), "0.3");
    assert.equal(json("round(null, 1)"), "null");
    assert.equal(json("round(1.5, null)"), "2");
    assert.match(errorOf(() => run("round(1.2345, 1.5)")).message, /round 的第 2 个参数应该是整数/);
  });

  test("floor 与 ceil", () => {
    for (const [src, expected] of [
      ["floor(2.7)", "2"],
      ["floor(2)", "2"],
      ["floor(-2.1)", "-3"],
      ["floor(-2.5)", "-3"],
      ["floor('2.9')", "2"],
      ["ceil(2.1)", "3"],
      ["ceil(2.5)", "3"],
      ["ceil(3)", "3"],
      ["ceil(-2.7)", "-2"],
      ["ceil(-2.5)", "-2"],
      ["ceil('-0.1')", "0"],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json("floor(null)"), "null");
    assert.equal(json("ceil(null)"), "null");
    assert.match(errorOf(() => run("floor('abc')")).message, /floor 的第 1 个参数应该是数值/);
    assert.equal(json("floor(0.1 + 0.2)"), "0");
  });

  test("min 与 max：标量任一为空得 null；数组跳过空值", () => {
    assert.equal(json("min(3, 1, 2)"), "1");
    assert.equal(json("min(5)"), "5");
    assert.equal(json("min(5, 5)"), "5");
    assert.equal(json('min("2", 1)'), "1");
    assert.equal(json("min([3, null, 1])"), "1");
    assert.equal(json("min(1, null)"), "null");
    assert.equal(json("min([])"), "null");
    assert.equal(json("min([null])"), "null");
    assert.equal(json("max(3, 1, 2)"), "3");
    assert.equal(json('max([null, "2.5", 1])'), "2.5");
    assert.equal(json("max(1, null)"), "null");
    assert.equal(json("max([])"), "null");
    assert.equal(json("max(a, b, c)", { a: 0.1, b: 0.2, c: 0.3 }), "0.3");
    assert.match(errorOf(() => run('min([1, "x"])')).message, /min：第 2 项不是数值（字符串 "x"）/);
    assert.match(errorOf(() => run('max("abc", 1)')).message, /max 的第 1 个参数应该是数值/);
  });

  test("sum 与 avg：标量任一为空得 null；数组跳过空值，没有值得 null", () => {
    assert.equal(json("sum(1, 2, 3)"), "6");
    assert.equal(json("sum([0.1, 0.2])"), "0.3");
    assert.equal(json('sum(["1", "2"])'), "3");
    assert.equal(json("sum([1, null, 2])"), "3");
    assert.equal(json("sum([])"), "null");
    assert.equal(json("sum([null])"), "null");
    assert.equal(json("sum(1, null)"), "null");
    assert.equal(json("avg(1, 2, 3)"), "2");
    assert.equal(json("avg([1, null, 2])"), "1.5");
    assert.equal(json("avg([10, 3])"), "6.5");
    assert.equal(json("avg(1, 2, null)"), "null");
    assert.equal(json("avg([])"), "null");
    assert.equal(json("avg(1, 1, 0)"), "0.666666666666666667");
    assert.match(errorOf(() => run('sum([1, "abc"])')).message, /sum：第 2 项不是数值/);
    assert.match(errorOf(() => run("avg(true, 1)")).message, /avg 的第 1 个参数应该是数值/);
  });

  test("coalesce：第一个非空值", () => {
    assert.equal(json("coalesce(null, undefined, 0, 1)"), "0");
    assert.equal(json('coalesce(null, "a")'), '"a"');
    assert.equal(json("coalesce(null, null)"), "null");
    assert.equal(json("coalesce(false, 1)"), "false");
    assert.equal(json('coalesce("", "x")'), '""');
    assert.equal(json('coalesce(missing, "x")'), '"x"');
    assert.equal(json("coalesce(items[0], 9)", { items: [7] }), "7");
    assert.equal(json("coalesce(a.b.c, 9)", { a: {} }), "9");
  });
});

describe("字符串函数", () => {
  test("len：字符串按 UTF-16 码元，数组按元素个数", () => {
    assert.equal(json('len("hello")'), "5");
    assert.equal(json('len("")'), "0");
    assert.equal(json('len("汉字")'), "2");
    assert.equal(json('len("a😀b")'), "4");
    assert.equal(json("len([1, 2, 3])"), "3");
    assert.equal(json("len([])"), "0");
    assert.ok(isDecimal(run('len("ab")')));
    assert.equal(json("len(null)"), "null");
    assert.match(errorOf(() => run("len(12)")).message, /len 的参数应该是字符串或数组，实际是十进制数/);
  });

  test("upper 与 lower", () => {
    assert.equal(json('upper("aBc")'), '"ABC"');
    assert.equal(json('lower("AbC")'), '"abc"');
    assert.equal(json('upper("汉字abc")'), '"汉字ABC"');
    assert.equal(json('lower("ÉCOLE")'), '"école"');
    assert.equal(json('upper("")'), '""');
    assert.equal(json("upper(null)"), "null");
    assert.equal(json("lower(null)"), "null");
    assert.match(errorOf(() => run("upper(5)")).message, /upper 的第 1 个参数应该是字符串，实际是十进制数/);
    assert.match(errorOf(() => run("lower([1])")).message, /lower 的第 1 个参数应该是字符串，实际是数组/);
  });

  test("trim", () => {
    assert.equal(json('trim("  a b  ")'), '"a b"');
    assert.equal(json('trim("\\tx\\n")'), '"x"');
    assert.equal(json('trim("")'), '""');
    assert.equal(json("trim(null)"), "null");
    assert.equal(json("trim(a)", { a: " 中 " }), '"中"');
    assert.match(errorOf(() => run("trim(1)")).message, /trim 的第 1 个参数应该是字符串/);
  });

  test("substr：起点从 1 起（与 SQL 的 SUBSTR 一致），长度可省略；起点小于 1 或长度不大于 0 得到空串", () => {
    for (const [src, expected] of [
      ['substr("hello", 1, 3)', '"hel"'],
      ['substr("hello", -3)', '""'],
      ['substr("hello", 2)', '"ello"'],
      ['substr("hello", 0, 100)', '""'],
      ['substr("hello", 10)', '""'],
      ['substr("hello", -10, 2)', '""'],
      ['substr("hello", 1, -1)', '""'],
      ['substr("hello", 1, null)', '"hello"'],
      ['substr("汉字 OK", 1, 3)', '"汉字 "'],
      ['substr("2026-11", 1, 4)', '"2026"'],
      ['substr("2026-11", 6, 2)', '"11"'],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json("substr(null, 0)"), "null");
    assert.equal(json('substr("hello", null)'), "null");
    assert.match(errorOf(() => run("substr(5, 0)")).message, /substr 的第 1 个参数应该是字符串/);
    assert.match(errorOf(() => run('substr("hello", 1.5)')).message, /substr 的第 2 个参数应该是整数/);
  });

  test("split", () => {
    for (const [src, expected] of [
      ['split("a,b,c", ",")', '["a","b","c"]'],
      ['split("abc", "")', '["a","b","c"]'],
      ['split("a--b", "--")', '["a","b"]'],
      ['split("no sep", ",")', '["no sep"]'],
      ['split("", ",")', '[""]'],
      ['split("a,b,", ",")', '["a","b",""]'],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json('split(null, ",")'), "null");
    assert.equal(json('split("a", null)'), "null");
    assert.match(errorOf(() => run("split(1, ',')")).message, /split 的第 1 个参数应该是字符串/);
    assert.match(errorOf(() => run('split("a", 1)')).message, /split 的第 2 个参数应该是字符串/);
  });

  test("join：分隔符默认逗号，空元素当空串", () => {
    for (const [src, expected] of [
      ['join(["a", "b"], "-")', '"a-b"'],
      ["join([1, 2])", '"1,2"'],
      ['join([1, null, "x"], "")', '"1x"'],
      ["join([])", '""'],
      ['join([true], "|")', '"true"'],
      ['join([0.1 + 0.2], "!")', '"0.3"'],
      ['join(["a"])', '"a"'],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json("join(null)"), "null");
    assert.match(errorOf(() => run("join([{ a: 1 }])")).message, /join：第 1 项不能当文本（对象）/);
    assert.match(errorOf(() => run('join("abc")')).message, /join 的第 1 个参数应该是数组/);
  });

  test("replace：替换全部匹配", () => {
    for (const [src, expected] of [
      ['replace("aXbXc", "X", "-")', '"a-b-c"'],
      ['replace("hello", "l", "")', '"heo"'],
      ['replace("abc", "", "-")', '"abc"'],
      ['replace("abc", "z", "y")', '"abc"'],
      ['replace("aaa", "aa", "b")', '"ba"'],
      ['replace("a.b.c", ".", "/")', '"a/b/c"'],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json('replace(null, "a", "b")'), "null");
    assert.equal(json('replace("a", null, "b")'), "null");
    assert.match(errorOf(() => run('replace("a", "a", 1)')).message, /replace 的第 3 个参数应该是字符串/);
  });

  test("includes：字符串看子串，数组按严格相等", () => {
    assert.equal(json('includes("hello", "ell")'), "true");
    assert.equal(json('includes("hello", "xyz")'), "false");
    assert.equal(json('includes("", "")'), "true");
    assert.equal(json('includes("abc", "abc")'), "true");
    assert.equal(json("includes([1, 2, 3], 2)"), "true");
    assert.equal(json('includes(["a"], "a")'), "true");
    assert.equal(json('includes([1], "1")'), "false");
    assert.equal(json("includes([null], null)"), "true");
    assert.equal(json("includes([1], null)"), "false");
    assert.equal(json('includes(null, "a")'), "null");
    assert.equal(json("includes([true], 1)"), "false");
  });

  test("startsWith 与 endsWith", () => {
    assert.equal(json('startsWith("hello", "he")'), "true");
    assert.equal(json('startsWith("hello", "lo")'), "false");
    assert.equal(json('startsWith("hello", "hello")'), "true");
    assert.equal(json('startsWith("", "")'), "true");
    assert.equal(json('endsWith("a.txt", ".txt")'), "true");
    assert.equal(json('endsWith("a.txt", ".md")'), "false");
    assert.equal(json('endsWith("", "a")'), "false");
    assert.equal(json('startsWith(null, "a")'), "null");
    assert.equal(json('endsWith("a", null)'), "null");
    assert.match(errorOf(() => run("startsWith(1, 'a')")).message, /startsWith 的第 1 个参数应该是字符串/);
    assert.match(errorOf(() => run('endsWith("a", 1)')).message, /endsWith 的第 2 个参数应该是字符串/);
  });

  test("concat：与加号的拼接规则相同", () => {
    assert.equal(json('concat("a", 1, null, true)'), '"a1true"');
    assert.equal(json('concat("x")'), '"x"');
    assert.equal(json("concat(0.1 + 0.2, '!')"), '"0.3!"');
    assert.equal(json("concat(null, null)"), '""');
    assert.equal(json('concat(items[0], "z")', { items: ["y"] }), '"yz"');
    assert.match(errorOf(() => run("concat([1])")).message, /concat 的第 1 个参数不能当文本（数组）/);
    assert.match(errorOf(() => run("concat()")).message, /concat 需要至少 1 个参数/);
  });
});

describe("日期函数", () => {
  test("date：ISO 字符串或 YYYY-MM-DD 转成 epoch 毫秒", () => {
    for (const [src, expected] of [
      // 上海的 2024-01-15 零点，即 2024-01-14T16:00:00Z。
      ['date("2024-01-15")', "1705248000000"],
      ['date("2024-01-15T10:30:00Z")', "1705314600000"],
      ['date("2024-01-15T10:30:00+08:00")', "1705285800000"],
      ['date("2024-01-15T10:30:00")', "1705285800000"],
      ['date("2024-01-15 10:30:00")', "1705285800000"],
      ['date("2024-01-15T10:30:00.250Z")', "1705314600250"],
      ['date("2024-01-15T02:30:00Z")', "1705285800000"],
      ['date("2024-01-15T10:30-05:00")', "1705332600000"],
      ['date("2024-02-29")', "1709136000000"],
      ["date(1705248000000)", "1705248000000"],
      ["date(d)", "1705248000000"],
    ] as const) {
      assert.equal(json(src, { d: new Date(1705248000000) }), expected, src);
    }
    assert.ok(isDecimal(run('date("2024-01-15")')));
    assert.equal(new Date(Number(run('date("2024-01-15")'))).toISOString(), "2024-01-14T16:00:00.000Z");
  });

  test("date：不合法的日期得 null", () => {
    for (const src of [
      'date("2024-02-30")',
      'date("2023-02-29")',
      'date("2024-13-01")',
      'date("2024-00-10")',
      'date("2024-01-15T25:00:00")',
      'date("2024-01-15T10:60:00")',
      'date("abc")',
      'date("")',
      "date(null)",
      "date(d)",
      'date("2024/01/15")',
      'date("2024-01")',
    ]) {
      assert.equal(run(src, { d: new Date(NaN) }), null, src);
    }
    assert.match(errorOf(() => run("date(true)")).message, /date 的第 1 个参数应该是数值/);
  });

  test("date：没有时区的日期按协议时区解释", () => {
    assert.equal(json('date("2024-01-15")', { ctx: { tz: "UTC" } }), "1705276800000");
    // 纽约一月是 UTC-5：当地零点是 05:00Z。
    assert.equal(json('date("2024-01-15")', { ctx: { tz: "America/New_York" } }), "1705294800000");
    assert.equal(json('date("2024-01-15")', { ctx: { tz: "Asia/Tokyo" } }), "1705244400000");
    assert.equal(json('date("2024-01-15T00:30:00")', { ctx: { tz: "America/New_York" } }), "1705296600000");
    // 带时区的写法不受协议时区影响。
    assert.equal(json('date("2024-01-15T10:30:00Z")', { ctx: { tz: "UTC" } }), "1705314600000");
    // ctx.tz 无效时回退到上海，与 dateFormat 的显式无效时区不同。
    assert.equal(json('date("2024-01-15")', { ctx: { tz: 5 } }), "1705248000000");
    assert.equal(json('date("2024-01-15")', { ctx: { tz: "" } }), "1705248000000");
  });

  test("dateFormat：毫秒按格式与时区转字符串", () => {
    for (const [src, expected] of [
      ['dateFormat(date("2024-01-15"), "YYYY-MM-DD HH:mm:ss")', '"2024-01-15 00:00:00"'],
      ['dateFormat(0, "YYYY-MM-DD HH:mm:ss")', '"1970-01-01 08:00:00"'],
      ['dateFormat(0, "YYYY-MM-DD HH:mm:ss", "America/New_York")', '"1969-12-31 19:00:00"'],
      ['dateFormat(0, "YYYY-MM-DD HH:mm:ss", "UTC")', '"1970-01-01 00:00:00"'],
      ['dateFormat(date("2024-01-15"), "YYYY年MM月DD日")', '"2024年01月15日"'],
      ['dateFormat("2024-03-05", "YYYY/MM/DD")', '"2024/03/05"'],
      ['dateFormat("2024-06-01T20:05:09", "HH:mm:ss")', '"20:05:09"'],
      ['dateFormat("2024-06-02", "HH")', '"00"'],
      ['dateFormat("2024-12-31T23:59:59", "ss")', '"59"'],
      ['dateFormat(d, "YYYY")', '"2024"'],
      ['dateFormat(0, "hello")', '"hello"'],
      // 1969-12-31T00:00:00Z 在上海是 1969-12-31 08:00。
      ['dateFormat(-86400000, "YYYY-MM-DD")', '"1969-12-31"'],
    ] as const) {
      assert.equal(json(src, { d: new Date(1705248000000) }), expected, src);
    }
  });

  test("dateFormat：时区省略时取 scope.ctx.tz，再没有用 Asia/Shanghai", () => {
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")'), '"1970-01-01 08:00"');
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")', { ctx: { tz: "UTC" } }), '"1970-01-01 00:00"');
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")', { ctx: { tz: "America/New_York" } }), '"1969-12-31 19:00"');
    // 显式给的时区优先于 ctx.tz。
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm", "UTC")', { ctx: { tz: "Asia/Tokyo" } }), '"1970-01-01 00:00"');
    // ctx 不是对象或 tz 不是字符串时用默认值。
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")', { ctx: null }), '"1970-01-01 08:00"');
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")', { ctx: "UTC" }), '"1970-01-01 08:00"');
    assert.equal(json('dateFormat(0, "YYYY-MM-DD HH:mm")', { ctx: { tz: null } }), '"1970-01-01 08:00"');
  });

  test("dateFormat：空值得 null，无效时区与类型错误报 ExprError", () => {
    assert.equal(json('dateFormat(null, "YYYY")'), "null");
    assert.equal(json('dateFormat("abc", "YYYY")'), "null");
    assert.equal(json("dateFormat(0, null)"), "null");
    const tz = errorOf(() => run('dateFormat(0, "YYYY-MM-DD", "Mars/X")'));
    assert.match(tz.message, /时区 "Mars\/X" 无效/);
    assert.match(tz.hint ?? "", /IANA 时区名/);
    assert.match(errorOf(() => run('dateFormat(0, "YYYY")', { ctx: { tz: "Mars/X" } })).message, /时区 "Mars\/X" 无效/);
    assert.match(errorOf(() => run('dateFormat(0, "YYYY", 5)')).message, /dateFormat 的第 3 个参数应该是时区名/);
    assert.match(errorOf(() => run("dateFormat(0, 5)")).message, /dateFormat 的第 2 个参数应该是字符串/);
  });

  test("addDays", () => {
    assert.equal(json('dateFormat(addDays("2024-01-31", 1), "YYYY-MM-DD")'), '"2024-02-01"');
    assert.equal(json('dateFormat(addDays("2024-01-31", -1), "YYYY-MM-DD")'), '"2024-01-30"');
    // 2024 是闰年：1 月 31 日加 29 天是 2 月 29 日，加 30 天才是 3 月 1 日。
    assert.equal(json('dateFormat(addDays("2024-01-31", 29), "YYYY-MM-DD")'), '"2024-02-29"');
    assert.equal(json('dateFormat(addDays("2024-01-31", 30), "YYYY-MM-DD")'), '"2024-03-01"');
    assert.equal(json('dateFormat(addDays("2024-01-15", 1.5), "YYYY-MM-DD HH:mm")'), '"2024-01-16 12:00"');
    assert.equal(json("addDays(0, 1)"), "86400000");
    assert.equal(json('addDays(date("2024-01-15"), 17)'), "1706716800000");
    assert.equal(json('addDays("2024-01-15", "2")'), "1705420800000");
    assert.equal(json("addDays(null, 1)"), "null");
    assert.equal(json('addDays("2024-01-15", null)'), "null");
    assert.equal(json('addDays("abc", 1)'), "null");
    // 天数不是数值（也不是空值）时报错，不悄悄当成 0。
    assert.match(errorOf(() => run('addDays("2024-01-15", "abc")')).message, /addDays 的第 2 个参数应该是数值，实际是字符串 "abc"/);
    assert.match(errorOf(() => run('addDays("2024-01-15", [1])')).message, /addDays 的第 2 个参数应该是数值/);
  });

  test("diffDays", () => {
    for (const [src, expected] of [
      ['diffDays("2024-03-01", "2024-02-28")', "2"],
      ['diffDays("2024-01-15", "2024-01-15")', "0"],
      ['diffDays("2024-01-10", "2024-01-15")', "-5"],
      ['diffDays("2024-01-15", "2024-01-10")', "5"],
      ['diffDays("2024-01-15T12:00:00", "2024-01-15")', "0.5"],
      ['diffDays("2024-01-15T00:00:00+08:00", "2024-01-14T16:00:00Z")', "0"],
      ['diffDays(86400000, 0)', "1"],
      ['diffDays("2023-03-01", "2023-02-28")', "1"],
    ] as const) {
      assert.equal(json(src), expected, src);
    }
    assert.equal(json('diffDays(null, "2024-01-15")'), "null");
    assert.equal(json('diffDays("2024-01-15", "abc")'), "null");
  });

  test("year、month、day：按协议时区", () => {
    assert.equal(json('year("2024-01-15")'), "2024");
    assert.equal(json('month("2024-01-15")'), "1");
    assert.equal(json('day("2024-01-15")'), "15");
    assert.equal(json('month("2024-12-31")'), "12");
    assert.equal(json('day("2024-12-31")'), "31");
    assert.equal(json("day(0)"), "1");
    // 2024-12-31T16:30:00Z 在上海已是 2025 年元旦。
    assert.equal(json('year(date("2024-12-31T16:30:00Z"))'), "2025");
    assert.equal(json('month(date("2024-12-31T16:30:00Z"))'), "1");
    assert.equal(json('day(date("2024-12-31T16:30:00Z"))'), "1");
    assert.equal(json('year(date("2024-01-01T03:00:00Z"))', { ctx: { tz: "America/New_York" } }), "2023");
    assert.equal(json('day(date("2024-01-01T03:00:00Z"))', { ctx: { tz: "America/New_York" } }), "31");
    assert.ok(isDecimal(run('year("2024-01-15")')));
    assert.equal(json("year(null)"), "null");
    assert.equal(json('month("abc")'), "null");
    assert.equal(json("day(d)", { d: new Date(1705248000000) }), "15");
  });

  test("与本机时区无关：换掉机器时区，结果一样", () => {
    const cases: readonly string[] = [
      'date("2024-01-15")',
      'dateFormat(0, "YYYY-MM-DD HH:mm:ss")',
      'year(date("2024-12-31T16:30:00Z"))',
      'date("2024-01-15T10:30:00")',
      'diffDays("2024-03-01", "2024-02-28")',
    ];
    const moduleUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "expr", "index.ts")).href;
    const evaluateIn = (tz: string): string => {
      const code = `import { compileExpr } from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify([${cases
        .map((src) => `String(compileExpr(${JSON.stringify(src)})({}))`)
        .join(", ")}]));`;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
      assert.equal(child.status, 0, `${tz}：${child.stderr}`);
      return child.stdout.trim();
    };
    const expected = JSON.stringify(["1705248000000", "1970-01-01 08:00:00", "2025", "1705285800000", "2"]);
    assert.equal(evaluateIn("Asia/Shanghai"), expected);
    assert.equal(evaluateIn("Pacific/Honolulu"), expected);
    assert.equal(evaluateIn("America/New_York"), expected);
    assert.equal(evaluateIn("UTC"), expected);
  });
});

describe("列表函数", () => {
  test("sumBy 与 avgBy：按字段取值再聚合，空值跳过", () => {
    assert.equal(json('sumBy(orders, "amount")', withOrders), "400");
    assert.equal(json('sumBy(orders, "qty")', withOrders), "6");
    assert.equal(json('avgBy(orders, "amount")', withOrders), "133.333333333333333333");
    assert.equal(json('avgBy(orders, "qty")', withOrders), "2");
    assert.equal(json('sumBy(items, "amount")', { items: [{ amount: "12.5" }, { amount: 3 }, { amount: null }] }), "15.5");
    assert.equal(json('avgBy(items, "amount")', { items: [{ amount: 1 }, { amount: 2 }, { amount: 4 }] }), "2.333333333333333333");
    assert.equal(json('sumBy(items, "amount")', { items: [{ amount: 0.1 }, { amount: 0.2 }] }), "0.3");
    for (const src of ['sumBy([], "x")', 'avgBy([], "x")', 'sumBy(null, "x")', 'avgBy(null, "x")', 'sumBy(orders, "missing")', 'avgBy([{ amount: null }, { amount: null }], "amount")']) {
      assert.equal(json(src, withOrders), "null", src);
    }
    assert.match(errorOf(() => run('sumBy(items, "name")', { items: [{ name: "x" }] })).message, /sumBy：第 1 项（字段 name）不是数值（字符串 "x"）/);
    assert.match(errorOf(() => run('avgBy(orders, 5)', withOrders)).message, /avgBy 的第 2 个参数应该是字段名（字符串）/);
    assert.match(errorOf(() => run('sumBy("abc", "x")')).message, /sumBy 的第 1 个参数应该是数组/);
  });

  test("filterBy：字段值严格相等的留下，返回新数组", () => {
    assert.equal(ids('filterBy(orders, "region", "A")'), "[1,3]");
    assert.equal(ids('filterBy(orders, "region", null)'), "[4]");
    assert.equal(ids('filterBy(orders, "amount", 250)'), "[2]");
    assert.equal(json('filterBy(orders, "region", "Z")', withOrders), "[]");
    assert.equal(json('pluck(filterBy(items, "n", 2), "k")', { items: [{ k: 1, n: 2 }, { k: 2, n: "2" }, { k: 3, n: 2.0 }] }), "[1,3]");
    assert.equal(json('pluck(filterBy(items, "n", "2"), "k")', { items: [{ k: 1, n: 2 }, { k: 2, n: "2" }] }), "[2]");
    const kept = run('filterBy(orders, "region", "A")', withOrders) as unknown[];
    assert.equal(kept[0], orders[0]);
    assert.equal(kept.length, 2);
    assert.equal(json("orders.length", withOrders), "4");
    assert.equal(json("filterBy(null, \"a\", 1)"), "null");
    assert.equal(json("filterBy([], \"a\", 1)"), "[]");
  });

  test("sortBy：\"字段\" 升序、\"-字段\" 降序，空值一律排最后", () => {
    assert.equal(ids('sortBy(orders, "amount")'), "[4,1,2,3]");
    assert.equal(ids('sortBy(orders, "-amount")'), "[2,1,4,3]");
    assert.equal(ids('sortBy(orders, "region")'), "[1,3,2,4]");
    assert.equal(ids('sortBy(orders, "-region")'), "[2,1,3,4]");
    assert.equal(ids('sortBy(orders, "-id")'), "[4,3,2,1]");
    assert.equal(ids('sortBy(orders, "missing")'), "[1,2,3,4]");
    assert.equal(json("orders[0].id", withOrders), "1");
    const items: Scope = { items: [{ id: 1, a: 1, b: 2 }, { id: 2, a: 2, b: 1 }, { id: 3, a: 1, b: 1 }, { id: 4, a: 1, b: 1 }] };
    assert.equal(ids('sortBy(items, ["a", "b"])', items), "[3,4,1,2]");
    assert.equal(ids('sortBy(items, ["-a", "b"])', items), "[2,3,4,1]");
    assert.equal(ids('sortBy(items, ["a", "-b"])', items), "[1,3,4,2]");
    assert.equal(json('pluck(sortBy(words, "w"), "w")', { words: [{ w: "b" }, { w: "a" }, { w: null }, { w: "ab" }] }), '["a","ab","b",null]');
    assert.equal(json('pluck(sortBy(stuff, "v"), "k")', { stuff: [{ v: "s", k: 1 }, { v: true, k: 2 }, { v: false, k: 3 }, { v: new Date(5), k: 4 }, { v: null, k: 5 }, { v: [1], k: 6 }] }), "[1,3,2,4,6,5]");
    assert.equal(json("sortBy(null, \"a\")"), "null");
    assert.equal(json("sortBy([], \"a\")"), "[]");
    assert.match(errorOf(() => run("sortBy(items, 5)", items)).message, /sortBy 的第 2 个参数应该是字符串/);
    assert.match(errorOf(() => run("sortBy(items, null)", items)).message, /排序规则应该是 "字段名" 或 "-字段名"/);
  });

  test("groupBy：字段值 → 子数组", () => {
    const groups = run('groupBy(orders, "region")', withOrders) as Record<string, { id: number }[]>;
    assert.deepEqual(Object.keys(groups), ["A", "B", "null"]);
    assert.deepEqual(groups["A"]?.map((o) => o.id), [1, 3]);
    assert.deepEqual(groups["B"]?.map((o) => o.id), [2]);
    assert.deepEqual(groups["null"]?.map((o) => o.id), [4]);
    assert.equal(groups["A"]?.[0], orders[0]);
    assert.equal(Object.getPrototypeOf(groups), Object.prototype);
    assert.deepEqual(run('groupBy(items, "n")', { items: [{ n: 1, k: "a" }, { n: "1", k: "b" }, { n: true, k: "c" }, { n: null, k: "d" }, { n: 2.5, k: "e" }] }), {
      1: [
        { n: 1, k: "a" },
        { n: "1", k: "b" },
      ],
      true: [{ n: true, k: "c" }],
      null: [{ n: null, k: "d" }],
      "2.5": [{ n: 2.5, k: "e" }],
    });
    assert.equal(json('groupBy([], "r")'), "{}");
    assert.equal(json("groupBy(null, \"r\")"), "null");
    assert.match(errorOf(() => run('groupBy(items, "o")', { items: [{ o: {} }] })).message, /groupBy：分组字段的值不能是对象/);
  });

  test("pluck：取每一项的字段值，没有的字段得 null", () => {
    assert.equal(json('pluck(orders, "id")', withOrders), "[1,2,3,4]");
    assert.equal(json('pluck(orders, "missing")', withOrders), "[null,null,null,null]");
    assert.equal(json('pluck(items, "amount")', { items: [{ amount: "5" }, { amount: null }, {}] }), '["5",null,null]');
    assert.equal(json('pluck([], "a")'), "[]");
    assert.equal(json("pluck(null, \"a\")"), "null");
    // 字段名是通向原型的名字时，运行期取值会被拒绝。
    for (const field of ["constructor", "__proto__", "prototype"]) {
      assert.throws(() => run(`pluck(orders, "${field}")`, withOrders), ExprError, field);
      assert.throws(() => run(`sumBy(orders, "${field}")`, withOrders), ExprError, field);
    }
    assert.match(errorOf(() => run("pluck(orders, 1)", withOrders)).message, /pluck 的第 2 个参数应该是字段名（字符串）/);
  });

  test("unique：按值去重，保持首次出现的顺序", () => {
    assert.equal(json("unique([1, 2, 1, 3, 2])"), "[1,2,3]");
    assert.equal(json('unique(["a", "b", "a"])'), '["a","b"]');
    assert.equal(json('unique([1, "1"])'), '[1,"1"]');
    assert.equal(json("unique([true, 1, true])"), "[true,1]");
    assert.equal(json("unique([null, undefined, null])"), "[null]");
    assert.equal(json("unique([])"), "[]");
    assert.equal(json("unique([sum([1]), 1])"), "[1]");
    assert.equal(json("unique([0.1 + 0.2, 0.3])"), "[0.3]");
    const item = { id: 1 };
    const other = { id: 1 };
    const result = run("unique([o, o, p])", { o: item, p: other }) as unknown[];
    assert.equal(result.length, 2);
    assert.equal(result[0], item);
    assert.equal(result[1], other);
    assert.equal(json("unique(null)"), "null");
    assert.equal(json('unique(["a", null, "a", null])'), '["a",null]');
  });

  test("first 与 last", () => {
    assert.equal(json("first([1, 2, 3])"), "1");
    assert.equal(json("last([1, 2, 3])"), "3");
    assert.equal(json("first([])"), "null");
    assert.equal(json("last([])"), "null");
    assert.equal(json("first(null)"), "null");
    assert.equal(json("last(null)"), "null");
    assert.equal(run("first(items)", { items: [orders[2]] }), orders[2]);
    assert.equal(json("last(items)[0]", { items: [[9, 8]] }), "9");
    assert.match(errorOf(() => run('first("abc")')).message, /first 的第 1 个参数应该是数组/);
    assert.match(errorOf(() => run("last(5)")).message, /last 的第 1 个参数应该是数组/);
  });

  test("flatten：只拍平一层", () => {
    assert.equal(json("flatten([[1,2],[3],[]])"), "[1,2,3]");
    assert.equal(json("flatten([[1,[2]]])"), "[1,[2]]");
    assert.equal(json("flatten([1,2])"), "[1,2]");
    assert.equal(json("flatten([])"), "[]");
    assert.equal(json("flatten(null)"), "null");
    assert.equal(json('flatten(pluck(items, "tags"))', { items: [{ tags: ["a", "b"] }, { tags: [] }, { tags: ["c"] }] }), '["a","b","c"]');
    assert.match(errorOf(() => run("flatten(5)")).message, /flatten 的第 1 个参数应该是数组/);
  });

  test("keys 与 values：只看自有属性", () => {
    assert.equal(json('keys({ a: 1, b: 2 })'), '["a","b"]');
    assert.equal(json("keys([10, 20])"), '["0","1"]');
    assert.equal(json("keys({})"), "[]");
    assert.equal(json('values({ a: 1, b: "x" })'), '[1,"x"]');
    assert.equal(json("values({})"), "[]");
    assert.equal(json("values(items)", { items: [7, 8] }), "[7,8]");
    assert.equal(json("keys(o)", { o: Object.assign(Object.create(null), { x: 1 }) }), '["x"]');
    assert.equal(json("keys(o)", { o: Object.create({ inherited: 1 }) }), "[]");
    assert.equal(json("keys(null)"), "null");
    assert.equal(json("values(null)"), "null");
    assert.match(errorOf(() => run('keys("abc")')).message, /keys 的参数应该是对象或数组，实际是字符串 "abc"/);
    assert.match(errorOf(() => run("values(5)")).message, /values 的参数应该是对象或数组/);
  });

  test("组合使用", () => {
    assert.equal(json('{ total: sumBy(orders, "amount"), count: orders.length, top: first(sortBy(orders, "-amount")).id, ids: pluck(orders, "id") }', withOrders), '{"total":400,"count":4,"top":2,"ids":[1,2,3,4]}');
    assert.equal(ids('sortBy(filterBy(orders, "region", "A"), "-qty")'), "[3,1]");
    assert.equal(json('len(unique(pluck(orders, "region"))) == 3', withOrders), "true");
    assert.equal(json('sum(pluck(orders, "qty")) == sumBy(orders, "qty")', withOrders), "true");
    assert.equal(json('keys(groupBy(orders, "region")).length', withOrders), "3");
    assert.equal(json('round(avgBy(orders, "amount"), 2)', withOrders), "133.33");
  });
});

describe("空值与类型错误的总规则", () => {
  test("标量函数与列表函数：null 进 null 出", () => {
    const cases: readonly string[] = [
      "abs(null)", "round(null)", "floor(null)", "ceil(null)", "len(null)", "upper(null)", "lower(null)", "trim(null)",
      'substr(null, 0)', 'split(null, ",")', 'replace(null, "a", "b")', 'startsWith(null, "a")', "date(null)",
      'dateFormat(null, "YYYY")', "year(null)", "month(null)", "day(null)", 'addDays(null, 1)',
      'diffDays(null, "2024-01-01")', 'periodStart(null, 6)', 'periodStart("month", null)', 'periodEnd("day", null)',
      "addMonths(null, 1)", 'addMonths("2026-01-01", null)', "first(null)", "last(null)", "unique(null)", "flatten(null)", "keys(null)",
      "values(null)", 'sumBy(null, "x")', 'avgBy(null, "x")', 'filterBy(null, "x", 1)', 'sortBy(null, "x")',
      'groupBy(null, "x")', 'pluck(null, "x")',
    ];
    for (const src of cases) assert.equal(json(src), "null", src);
  });

  test("参数类型不对抛 ExprError，消息里写明函数、第几个参数、实际是什么", () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ["abs(true)", /函数 abs 的第 1 个参数应该是数值，实际是布尔值 true/],
      ["round(1, '2.5')", /round 的第 2 个参数应该是整数，实际是 2.5/],
      ["len({})", /len 的参数应该是字符串或数组，实际是对象/],
      ["substr(1, 0)", /substr 的第 1 个参数应该是字符串，实际是十进制数 1/],
      ["includes(1, 'a')", /includes 的第 1 个参数应该是字符串/],
      ["date([])", /date 的第 1 个参数应该是数值，实际是数组/],
      ["sumBy(orders, 'name')", /sumBy：第 1 项（字段 name）不是数值（字符串 "x"）/],
      ["join([d])", /join：第 1 项不能当文本（日期）/],
      ["groupBy(items, 'v')", /groupBy：分组字段的值不能是日期/],
      ["concat([1])", /concat 的第 1 个参数不能当文本（数组）/],
    ];
    const scope: Scope = { orders: [{ name: "x" }], d: new Date(0), items: [{ v: new Date(0) }] };
    for (const [src, message] of cases) assert.match(errorOf(() => run(src, scope)).message, message, src);
  });
});

describe("期间函数", () => {
  /** 固定的运行时钟：2026-12-26 上午八点（协议时区 Asia/Shanghai）。 */
  const clock: Scope = { ctx: { now: new Date("2026-12-26T08:00:00+08:00"), tz: "Asia/Shanghai" } };
  const day = (src: string): string => String(run(`dateFormat(${src}, "YYYY-MM-DD")`, clock));

  test("默认只算已经走完的期：近 6 个月是 2026-06 到 2026-11，结束边界是不含的", () => {
    assert.equal(day('periodStart("month", 6)'), "2026-06-01");
    assert.equal(day('periodEnd("month", 6)'), "2026-12-01");
    assert.equal(day('periodStart("day", 7)'), "2026-12-19");
    assert.equal(day('periodEnd("day", 7)'), "2026-12-26");
    assert.equal(day('periodStart("year", 1)'), "2025-01-01");
    assert.equal(day('periodEnd("year", 1)'), "2026-01-01");
  });

  test("运行时钟是 ISO 文本或 epoch 毫秒时同样生效（引擎给的 ctx.now 就是 ISO 文本），不能悄悄退回系统时钟", () => {
    const text: Scope = { ctx: { now: "2025-06-15T08:00:00.000Z", tz: "Asia/Shanghai" } };
    const ms: Scope = { ctx: { now: Date.parse("2025-06-15T08:00:00.000Z"), tz: "Asia/Shanghai" } };
    // 这一刻是当地的 16 点，当天还没走完：近 7 天是 06-08 到 06-14
    assert.equal(run('dateFormat(periodStart("day", 7), "YYYY-MM-DD")', text), "2025-06-08");
    assert.equal(run('dateFormat(periodEnd("day", 7), "YYYY-MM-DD")', text), "2025-06-15");
    assert.equal(run('dateFormat(periodStart("month", 6), "YYYY-MM")', ms), "2024-12");
    assert.equal(run('dateFormat(periodEnd("month", 6), "YYYY-MM")', ms), "2025-06");
    // 没有时钟、或时钟读不懂，才用系统时钟
    const today: Scope = { ctx: { now: new Date(), tz: "Asia/Shanghai" } };
    assert.equal(String(run('periodStart("day", 30)', {})), String(run('periodStart("day", 30)', today)));
    assert.equal(String(run('periodStart("day", 30)', { ctx: { now: "不是时间", tz: "Asia/Shanghai" } })), String(run('periodStart("day", 30)', today)));
  });

  test("complete 为假时把还没走完的当前期算进去；offset 是在完整期的基础上再往前挪", () => {
    assert.equal(day('periodStart("month", 6, 0, false)'), "2026-07-01");
    assert.equal(day('periodEnd("month", 6, 0, false)'), "2027-01-01");
    assert.equal(day('periodStart("month", 1, 0)'), "2026-11-01");
    assert.equal(day('periodEnd("month", 1, 0)'), "2026-12-01");
    assert.equal(day('periodStart("month", 1, 1)'), "2026-10-01");
    assert.equal(day('periodEnd("month", 1, 1)'), "2026-11-01");
    assert.equal(day('periodStart("day", 1, 1, false)'), "2026-12-25");
  });

  test("按月的格式：月粒度的窗口直接写成 yyyy-MM", () => {
    assert.equal(json('dateFormat(periodStart("month", 3), "YYYY-MM")', clock), '"2026-09"');
    assert.equal(json('dateFormat(periodEnd("month", 3), "YYYY-MM")', clock), '"2026-12"');
  });

  test("addMonths：日超出了目标月的天数时取月末", () => {
    assert.equal(json('dateFormat(addMonths("2026-01-31", 1), "YYYY-MM-DD")', clock), '"2026-02-28"');
    assert.equal(json('dateFormat(addMonths("2026-12-26", -6), "YYYY-MM-DD")', clock), '"2026-06-26"');
    assert.equal(json('dateFormat(addMonths("2024-02-29", 12), "YYYY-MM-DD")', clock), '"2025-02-28"');
  });

  test("粒度、负数、非整数都报错", () => {
    assert.match(errorOf(() => run('periodStart("week", 1)', clock)).message, /periodStart 的第 1 个参数是粒度，只能是 day、month、year/);
    assert.match(errorOf(() => run('periodStart("month", -1)', clock)).message, /期数与偏移不能是负数/);
    assert.match(errorOf(() => run('periodEnd("day", 2, -1)', clock)).message, /期数与偏移不能是负数/);
    assert.match(errorOf(() => run('addMonths("2026-01-31", 1.5)', clock)).message, /addMonths 的第 2 个参数应该是整数/);
  });
});

describe("cast 类型转换（决策 D186）", () => {
  test("cast(x, type) 与 SQL 风格 CAST(x AS type)", () => {
    assert.equal(json('cast("12.5", "number") * 2'), "25");
    assert.equal(json('CAST("12.5" AS number) * 2'), "25");
    assert.equal(json('cast("7", "integer") + 1'), "8");
    assert.equal(json('cast(12, "string") + "元"'), '"12元"');
    assert.equal(json('cast(true, "string")'), '"true"');
    assert.equal(json('cast(0, "boolean")'), "false");
    assert.equal(json('dateFormat(cast("2026-01-02", "date"), "YYYY-MM-DD", "Asia/Shanghai")'), '"2026-01-02"');
    assert.equal(json('cast(null, "number")'), "null");
  });
  test("解析不了的类型或值报 EXPR", () => {
    assert.match(errorOf(() => run('cast("abc", "number")')).message, /cast 不能把/);
    assert.match(errorOf(() => run('CAST("1" AS mystery)')).message, /cast 不支持目标类型/);
  });
});
