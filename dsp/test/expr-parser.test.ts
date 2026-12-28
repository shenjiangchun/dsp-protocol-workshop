// 表达式的词法与解析测试：字面量、每个运算符的优先级与结合性、每个拒绝项、位置、collectNames，
// 以及性质测试：随机生成 200 个语法树，序列化成源码再解析，三种方式求值的结果相同。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { childrenOf, collectNames, countNodes, depthOf, type ExprAst, type UnaryOp } from "../src/expr/ast.ts";
import { compileExpr, evaluateExpr } from "../src/expr/compile.ts";
import { Decimal, isDecimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";
import { tokenize } from "../src/expr/lexer.ts";
import { astToString, parseExpr } from "../src/expr/parser.ts";

/** 解析后序列化。括号只在必要时出现，所以输出反映语法树的结构。 */
const show = (src: string): string => astToString(parseExpr(src));
const names = (src: string): string[] => collectNames(parseExpr(src));
const run = (src: string): unknown => compileExpr(src)({});

/** 断言解析失败：ExprError、code EXPR、指定行列，消息与提示匹配。 */
function parseError(src: string, line: number, column: number, message: RegExp, hint?: RegExp): ExprError {
  let error: unknown;
  try {
    parseExpr(src);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
  assert.equal(error.code, "EXPR", src);
  assert.equal(error.line, line, `行：${src}`);
  assert.equal(error.column, column, `列：${src}`);
  assert.match(error.message, message, src);
  if (hint !== undefined) assert.match(error.hint ?? "", hint, src);
  return error;
}

/** 单行源码的拒绝项：col 是出错记号的列号（从 1 开始）。 */
function rejected(src: string, col: number, message: RegExp, hint?: RegExp): void {
  parseError(src, 1, col, message, hint);
}

describe("字面量", () => {
  test("数字按十进制文本原样解析", () => {
    assert.equal(show("1"), "1");
    assert.equal(show("0"), "0");
    assert.equal(show("1e3"), "1000");
    assert.equal(show("2.5E-4"), "0.00025");
    assert.equal(show("007"), "7");
    assert.equal(show(" 12 "), "12");
    assert.equal(String(run("1.5000")), "1.5");
    const literal = parseExpr("1.5000");
    assert.equal(literal.type, "number");
    assert.ok(isDecimal((literal as { value: unknown }).value));
  });

  test("负号是一元运算，不是字面量的一部分", () => {
    const ast = parseExpr("-1");
    assert.equal(ast.type, "unary");
    assert.equal((ast as { op: string }).op, "-");
    assert.equal(show("-1"), "-1");
    assert.equal(show("-1.5"), "-1.5");
    assert.equal(show("- -1"), "- -1");
  });

  test("字面量超过 18 位小数的部分半偶舍入", () => {
    assert.equal(String(run("0.1234567890123456789")), "0.123456789012345679");
    assert.equal(String(run("0.9999999999999999999")), "1");
  });

  test("不合法的数字", () => {
    rejected(".5", 1, /操作数/, /0\.5/);
    rejected("1.", 3, /小数点后面要有数字/);
    rejected("1e", 3, /指数部分缺少数字/);
    rejected("1e+", 4, /指数部分缺少数字/);
    rejected("1.2.3", 5, /后面只能是属性名/);
    rejected("0x10", 2, /十六进制/);
    rejected("0b101", 2, /十六进制/);
    rejected("0o17", 2, /十六进制/);
    rejected("1_000", 2, /下划线/);
    rejected("1n", 2, /BigInt/);
    rejected("12abc", 3, /数字后面不能直接跟字母/);
    rejected("1..toString", 3, /小数点后面要有数字/);
  });

  test("数字字面量超出 38 位有效数字：LIMIT，带位置", () => {
    for (const [src, column] of [["100000000000000000000", 1], ["1e20", 1], ["abc + 1e21", 7]] as const) {
      let error: unknown;
      try {
        parseExpr(src);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error instanceof ExprError, src);
      assert.equal(error.code, "LIMIT", src);
      assert.equal(error.line, 1, src);
      assert.equal(error.column, column, src);
      assert.match(error.hint ?? "", /拆|换算/);
    }
    // 刚好 20 位整数部分可以。
    assert.equal(show("99999999999999999999"), "99999999999999999999");
  });

  test("字符串：双引号、单引号与转义", () => {
    assert.equal(run(`"a\\"b\\\\c\\n\\t"`), 'a"b\\c\n\t');
    assert.equal(run(`'it\\'s'`), "it's");
    assert.equal(run(`"单引号 ' 不用转义"`), "单引号 ' 不用转义");
    assert.equal(run(`'双引号 " 不用转义'`), '双引号 " 不用转义');
    assert.equal(run(`""`), "");
    assert.equal(run(`"汉字"`), "汉字");
    assert.equal(show(`"a\\nb"`), `"a\\nb"`);
    assert.equal(show(`'it\\'s'`), `"it's"`);
    assert.equal(show("'single'"), `"single"`);
  });

  test("字符串：不合法的写法", () => {
    rejected('"abc', 1, /字符串没有结束/);
    rejected('"ab\ncd"', 4, /不能直接换行/, /\\n/);
    rejected('"ab\rcd"', 4, /不能直接换行/);
    rejected('"a\\rb"', 3, /不支持的转义序列 "\\r"/, /只支持/);
    rejected('"a\\u0041"', 3, /不支持的转义序列 "\\u"/);
    rejected('"a\\x41"', 3, /不支持的转义序列 "\\x"/);
    rejected('"a\\q"', 3, /不支持的转义序列 "\\q"/);
    rejected('"a\\', 1, /字符串没有结束/);
  });

  test("true、false、null", () => {
    assert.equal(show("true"), "true");
    assert.equal(show("false"), "false");
    assert.equal(show("null"), "null");
    assert.equal(run("null"), null);
    assert.equal(run("false"), false);
    assert.equal(parseExpr("true").type, "boolean");
    assert.equal(parseExpr("null").type, "null");
    assert.equal(show("a.true"), "a.true");
    assert.equal(show("x.null"), "x.null");
  });

  test("标识符：字母、数字、下划线、$、汉字与其他文字", () => {
    assert.equal(show("a"), "a");
    assert.equal(show("$a_1"), "$a_1");
    assert.equal(show("_"), "_");
    assert.equal(show("金额 * 2"), "金额 * 2");
    assert.equal(show("café + naïve"), "café + naïve");
    assert.equal(show("a1b2"), "a1b2");
    assert.equal(show("undefined"), "undefined");
    assert.deepEqual(names("订单.金额"), ["订单"]);
    // a-b 是 a 减 b，不是标识符。
    assert.equal(show("a-b"), "a - b");
    rejected("1abc", 2, /数字后面/);
    rejected("a#b", 2, /不允许的字符 "#"/);
  });
});

describe("数组与对象字面量", () => {
  test("数组", () => {
    assert.equal(show("[1, 2, 3]"), "[1, 2, 3]");
    assert.equal(show("[]"), "[]");
    assert.equal(show("[ ]"), "[]");
    assert.equal(show("[[1], [2, [3]]]"), "[[1], [2, [3]]]");
    assert.equal(show('[1 + 2, a, "x"]'), '[1 + 2, a, "x"]');
    assert.equal(show("[1, 2,]"), "[1, 2]");
    assert.equal(parseExpr("[1]").type, "array");
    assert.deepEqual((run('[1, "a", null, true]') as unknown[]).map(String), ["1", "a", "null", "true"]);
    assert.equal(JSON.stringify(run("[1 + 1]")), "[2]");
  });

  test("对象：键是标识符或字符串，值是表达式", () => {
    assert.equal(show('{ a: 1, "b-c": 2, d: { e: [x] } }'), '{ a: 1, "b-c": 2, d: { e: [x] } }');
    assert.equal(show("{ k: a + b, m: n ? 1 : 2 }"), "{ k: a + b, m: n ? 1 : 2 }");
    assert.equal(show("{ 金额: 1, new: 2, if: 3, true: 4 }"), "{ 金额: 1, new: 2, if: 3, true: 4 }");
    assert.equal(show('{ "x y": 1, "": 2, "a-b": 3 }'), '{ "x y": 1, "": 2, "a-b": 3 }');
    assert.equal(show("{ a: 1, }"), "{ a: 1 }");
    assert.equal(parseExpr("{ a: 1 }").type, "object");
    assert.equal(JSON.stringify(run("{ a: 1 + 1, b: 'x' }")), '{"a":2,"b":"x"}');
  });

  test("对象：不支持简写、计算键、数字键、方法与重复键", () => {
    rejected("{ a }", 5, /要写成 "a: 值".*不支持简写/);
    rejected("{ a, b }", 4, /要写成 "a: 值"/);
    rejected("{ a", 4, /要写成 "a: 值"/);
    rejected("{ [k]: 1 }", 3, /键必须是标识符或字符串/, /不支持简写与计算键/);
    rejected('{ 1: "x" }', 3, /键必须是标识符或字符串/);
    rejected("{ a() {} }", 4, /要写成 "a: 值"/);
    rejected("{ a: 1 b: 2 }", 8, /缺少右花括号/);
    rejected("{ a: 1, a: 2 }", 9, /键 "a" 重复/);
    rejected('{ a: 1, "a": 2 }', 9, /键 "a" 重复/);
    rejected("{ a: 1", 7, /缺少右花括号/);
  });

  test("对象字面量里不允许用通向原型的名字作键", () => {
    for (const key of ["constructor", "__proto__", "prototype"]) {
      parseError(`{ ${key}: 1 }`, 1, 3, new RegExp(`不允许用 "${key}" 作键`), /原型/);
      parseError(`{ "${key}": 1 }`, 1, 3, new RegExp(`不允许用 "${key}" 作键`));
      parseError(`{ x: 1, "${key}": 2 }`, 1, 9, new RegExp(`不允许用 "${key}" 作键`));
    }
  });

  test("数组的不合法写法", () => {
    rejected("[1 2]", 4, /缺少右括号/);
    rejected("[1", 3, /缺少右括号/);
    rejected("[,]", 2, /操作数/);
    rejected("[1, 2", 6, /缺少右括号/);
    rejected("[1,, 2]", 4, /操作数/);
  });
});

describe("成员访问与下标", () => {
  test("成员访问链与下标", () => {
    assert.equal(show("a.b.c"), "a.b.c");
    assert.equal(show("a.b.c[0].d"), "a.b.c[0].d");
    assert.equal(show("a[0]"), "a[0]");
    assert.equal(show("a['k']"), 'a["k"]');
    assert.equal(show('a["x-y"].z[1 + 1]'), 'a["x-y"].z[1 + 1]');
    assert.equal(show("a[b[c]]"), "a[b[c]]");
    assert.equal(show("(a + b).c"), "(a + b).c");
    assert.equal(show("(-a).b"), "(-a).b");
    assert.equal(show("[1, 2].length"), "[1, 2].length");
    assert.equal(show("{ k: 1 }.k"), "{ k: 1 }.k");
    assert.equal(show("a.new"), "a.new");
    assert.equal(parseExpr("a.b").type, "member");
    assert.equal(parseExpr("a[0]").type, "index");
  });

  test("可选链 ?. 与 ?.[]", () => {
    assert.equal(show("a?.b"), "a?.b");
    assert.equal(show("a?.b?.c"), "a?.b?.c");
    assert.equal(show("a?.[0]"), "a?.[0]");
    assert.equal(show("a?.b?.[c]"), "a?.b?.[c]");
    assert.equal(show("(a + b)?.c"), "(a + b)?.c");
    assert.equal((parseExpr("a?.b") as { optional: boolean }).optional, true);
    assert.equal((parseExpr("a.b") as { optional: boolean }).optional, false);
    assert.equal((parseExpr("a?.[0]") as { optional: boolean }).optional, true);
    assert.equal((parseExpr("a[0]") as { optional: boolean }).optional, false);
    assert.equal((parseExpr("a.b") as { property: string }).property, "b");
  });

  test("成员访问的不合法写法", () => {
    rejected("a.", 3, /后面只能是属性名/);
    rejected("a..b", 3, /后面只能是属性名/);
    rejected("a.1", 3, /后面只能是属性名/, /obj\["a-b"\]/);
    rejected("a.'b'", 3, /后面只能是属性名/);
    rejected("a?.(1)", 4, /`\?\.` 后面只能是属性名或 \[/);
    rejected("a?.5:b", 4, /`\?\.` 后面只能是属性名或 \[/);
    rejected("a?.", 4, /`\?\.` 后面只能是属性名或 \[/);
    rejected("a?.+b", 4, /`\?\.` 后面只能是属性名或 \[/);
  });

  test("只能调用已登记的函数：不能调用成员或表达式的结果", () => {
    rejected("a.b(1)", 4, /只能调用已登记的函数/, /a\.fn\(1\)/);
    rejected("f(1)(2)", 5, /只能调用已登记的函数/);
    rejected("[1, 2](0)", 7, /只能调用已登记的函数/);
    rejected("(a + b)(1)", 8, /只能调用已登记的函数/);
  });

  test("标识符 __proto__、constructor、prototype 一律拒绝", () => {
    const hint = /原型/;
    for (const bad of ["constructor", "__proto__", "prototype"]) {
      parseError(bad, 1, 1, new RegExp(`不允许使用标识符 "${bad}"`), hint);
      parseError(`a.${bad}`, 1, 3, new RegExp(`不允许访问 "${bad}"`), hint);
      parseError(`a?.${bad}`, 1, 4, new RegExp(`不允许访问 "${bad}"`));
      parseError(`a.b.${bad}`, 1, 5, new RegExp(`不允许访问 "${bad}"`));
      parseError(`a["${bad}"]`, 1, 2, new RegExp(`不允许用下标访问 "${bad}"`), hint);
      parseError(`{ k: ${bad} }`, 1, 6, new RegExp(`不允许使用标识符 "${bad}"`));
      parseError(`${bad}(1)`, 1, 1, new RegExp(`不允许使用标识符 "${bad}"`));
      parseError(`sum(${bad})`, 1, 5, new RegExp(`不允许使用标识符 "${bad}"`));
      parseError(`-${bad} + 1`, 1, 2, new RegExp(`不允许使用标识符 "${bad}"`));
      parseError(`[${bad}]`, 1, 2, new RegExp(`不允许使用标识符 "${bad}"`));
    }
    // 用字符串拼出来的键在编译期查不出来，运行期取值时拒绝，见求值测试。
    assert.equal(show('a[k]'), "a[k]");
  });
});

describe("函数调用", () => {
  test("参数是完整的表达式，可以有零个或多个", () => {
    assert.equal(show("f()"), "f()");
    assert.equal(show("f(1)"), "f(1)");
    assert.equal(show("f(1, 2, 3)"), "f(1, 2, 3)");
    assert.equal(show('sum(a, "x")'), 'sum(a, "x")');
    assert.equal(show("abs(round(x, -1) + len(y))"), "abs(round(x, -1) + len(y))");
    assert.equal(show("f(a ? b : c, d)"), "f(a ? b : c, d)");
    assert.equal(show('filterBy(items, "k", { a: 1 })'), 'filterBy(items, "k", { a: 1 })');
    assert.equal(show("f(1,)"), "f(1)");
    const call = parseExpr("f(1)");
    assert.equal(call.type, "call");
    assert.equal((call as { callee: string }).callee, "f");
    assert.equal((call as { args: unknown[] }).args.length, 1);
  });

  test("函数名是不允许的名字时报语法错误", () => {
    rejected("new(1)", 1, /不允许 new/);
    rejected("function(1)", 1, /不允许 function/);
    rejected("class(1)", 1, /不允许 class/);
    rejected("this(1)", 1, /不允许 this/);
    rejected("typeof(1)", 1, /不允许 typeof/);
  });

  test("调用的不合法写法", () => {
    rejected("f(1", 4, /缺少右括号/);
    rejected("f(1 2)", 5, /缺少右括号/);
    rejected("f(,)", 3, /操作数/);
    rejected("f(1,, 2)", 5, /操作数/);
    rejected("(a, b)", 3, /逗号表达式/, /\[a, b\]/);
    rejected("a[(b, c)]", 5, /逗号表达式/);
    rejected("f((a, b))", 5, /逗号表达式/);
  });
});

describe("一元运算符", () => {
  test("!、-、+ 可以连续与嵌套", () => {
    assert.equal(show("!a"), "!a");
    assert.equal(show("!!a"), "!!a");
    assert.equal(show("-a"), "-a");
    assert.equal(show("+a"), "+a");
    assert.equal(show("- -a"), "- -a");
    assert.equal(show("+ +a"), "+ +a");
    assert.equal(show("-+a"), "- +a");
    assert.equal(show("+-a"), "+ -a");
    assert.equal(show("a + -b"), "a + -b");
    assert.equal(show("a - -b"), "a - -b");
    assert.equal(show("a + +b"), "a + +b");
    assert.equal(show("!a?.b"), "!a?.b");
    assert.equal(show("!(a && b)"), "!(a && b)");
    assert.equal(show("!(a || b) ? -c : +d"), "!(a || b) ? -c : +d");
    assert.equal(show("!a.b[0]"), "!a.b[0]");
    const unary = parseExpr("-a");
    assert.equal(unary.type, "unary");
    assert.equal((unary as { op: UnaryOp }).op, "-");
  });

  test("不合法的一元写法", () => {
    rejected("--a", 1, /自增自减/);
    rejected("++a", 1, /自增自减/);
    rejected("a--", 2, /自增自减/);
    rejected("a++", 2, /自增自减/);
    rejected("a --> b", 3, /自增自减/);
    rejected("!a!", 3, /多余的内容 "!"/);
    rejected("* 2", 1, /操作数/);
    rejected("a + * 2", 5, /操作数/);
  });
});

describe("运算符的优先级与结合性", () => {
  // 解析后序列化时只加必要的括号：输出与输入相同，说明结合方式与输入一致。
  const cases: readonly (readonly [string, string])[] = [
    // 乘除比加减紧
    ["1 + 2 * 3", "1 + 2 * 3"],
    ["(1 + 2) * 3", "(1 + 2) * 3"],
    ["1 * 2 + 3", "1 * 2 + 3"],
    ["1 * (2 + 3)", "1 * (2 + 3)"],
    ["1 + 2 % 3", "1 + 2 % 3"],
    ["(1 + 2) % 3", "(1 + 2) % 3"],
    ["1 - 2 - 3", "1 - 2 - 3"],
    ["1 - (2 - 3)", "1 - (2 - 3)"],
    ["1 + 2 - 3 + 4", "1 + 2 - 3 + 4"],
    ["1 - (2 + 3)", "1 - (2 + 3)"],
    ["a / b * c / d", "a / b * c / d"],
    ["a / (b * c)", "a / (b * c)"],
    ["a * b % c", "a * b % c"],
    ["a * (b % c)", "a * (b % c)"],
    ["(a * b) % c", "a * b % c"],
    // 关系比相等紧
    ["1 < 2 == true", "1 < 2 == true"],
    ["(a == b) < c", "(a == b) < c"],
    ["a == b != c === d !== e", "a == b != c === d !== e"],
    ["a == (b != c)", "a == (b != c)"],
    ["a < b <= c > d >= e", "a < b <= c > d >= e"],
    ["a + b < c * d", "a + b < c * d"],
    ["a < (b == c)", "a < (b == c)"],
    ["(a < b) == c", "a < b == c"],
    // ?? 比相等松，比 && 紧（以设计的产生式为准）
    ["a ?? b == c", "a ?? b == c"],
    ["(a ?? b) == c", "(a ?? b) == c"],
    ["a ?? b ?? c", "a ?? b ?? c"],
    ["a ?? (b ?? c)", "a ?? (b ?? c)"],
    ["a && b ?? c", "a && b ?? c"],
    ["a && (b ?? c)", "a && b ?? c"],
    ["(a && b) ?? c", "(a && b) ?? c"],
    ["a ?? b && c", "a ?? b && c"],
    ["(a ?? b) && c", "a ?? b && c"],
    ["a ?? b < c", "a ?? b < c"],
    ["(a ?? b) < c", "(a ?? b) < c"],
    // && 比 || 紧
    ["a || b && c", "a || b && c"],
    ["(a || b) && c", "(a || b) && c"],
    ["a || b || c", "a || b || c"],
    ["a || (b || c)", "a || (b || c)"],
    ["a && b && c", "a && b && c"],
    ["a && (b && c)", "a && (b && c)"],
    ["a ?? b || c", "a ?? b || c"],
    ["a || (b ?? c)", "a || b ?? c"],
    ["a || b ?? c", "a || b ?? c"],
    // 三元最松，右结合
    ["a ? b : c", "a ? b : c"],
    ["a ? b : c ? d : e", "a ? b : c ? d : e"],
    ["a ? b : (c ? d : e)", "a ? b : c ? d : e"],
    ["(a ? b : c) ? d : e", "(a ? b : c) ? d : e"],
    ["a ? b ? c : d : e", "a ? b ? c : d : e"],
    ["a ? (b ? c : d) : e", "a ? b ? c : d : e"],
    ["a || b ? c : d", "a || b ? c : d"],
    ["a ?? b ? c : d", "a ?? b ? c : d"],
    ["a ? b : c && d", "a ? b : c && d"],
    ["a ? b : c ? d : e ? f : g", "a ? b : c ? d : e ? f : g"],
    ["a + b ? c * d : e - f", "a + b ? c * d : e - f"],
    ["a ? b || c : d", "a ? b || c : d"],
    // 一元比乘除紧
    ["-a * b", "-a * b"],
    ["-(a * b)", "-(a * b)"],
    ["(-a) * b", "-a * b"],
    ["!a == b", "!a == b"],
    ["!(a == b)", "!(a == b)"],
    ["!a && b", "!a && b"],
    ["a + !b", "a + !b"],
    ["-a + b", "-a + b"],
    ["-(a + b)", "-(a + b)"],
    ["!a.b == -c[0]", "!a.b == -c[0]"],
    // 成员与下标最紧
    ["a.b * c[0]", "a.b * c[0]"],
    ["(a * b).c", "(a * b).c"],
    ["(a + b)[0]", "(a + b)[0]"],
    ["a[0][1].b", "a[0][1].b"],
  ];

  test("序列化只加必要的括号：结构与书写的结合方式一致", () => {
    for (const [input, expected] of cases) assert.equal(show(input), expected, input);
  });

  test("多余或错误的括号不改变结构", () => {
    assert.equal(show("((a)) + (((b)))"), "a + b");
    assert.equal(show("((a + b)) * c"), "(a + b) * c");
    assert.equal(show("(((1)))"), "1");
    assert.equal(show("a[(0)]"), "a[0]");
    assert.equal(show("[[(1)]]"), "[[1]]");
    assert.equal(show("f((a), ((b)))"), "f(a, b)");
    assert.equal(show("-(a)"), "-a");
  });

  test("求值结果与优先级一致", () => {
    const value = (src: string): string => String(run(src));
    assert.equal(value("1 + 2 * 3"), "7");
    assert.equal(value("(1 + 2) * 3"), "9");
    assert.equal(value("10 - 4 - 3"), "3");
    assert.equal(value("10 - (4 - 3)"), "9");
    assert.equal(value("100 / 10 / 2"), "5");
    assert.equal(value("100 / (10 / 2)"), "20");
    assert.equal(value("2 + 7 % 3"), "3");
    assert.equal(value("(2 + 7) % 3"), "0");
    assert.equal(value("1 + 2 == 3"), "true");
    assert.equal(value("1 < 2 == true"), "true");
    assert.equal(value("-2 * 3"), "-6");
    assert.equal(value("-(2 * 3)"), "-6");
    assert.equal(value("false || true && false"), "false");
    assert.equal(value("(false || true) && false"), "false");
    assert.equal(value("true ? false ? 1 : 2 : 3"), "2");
    assert.equal(value("false ? 1 : true ? 2 : 3"), "2");
    assert.equal(value("!false == true"), "true");
    assert.equal(value("!(false == true)"), "true");
  });

  test("?? 比 &&、|| 结合得紧（与 JS 不同，按设计的产生式）", () => {
    const value = (src: string): string => String(run(src));
    // 数字 0 不是空值，所以 ?? 保留它；随后的 || 再把零当成假。
    assert.equal(value(`0 ?? "a" || "b"`), "b");
    assert.equal(value(`7 ?? "a" || "b"`), "7");
    assert.equal(value(`1 && null ?? "y"`), "y");
    assert.equal(value(`1 && 0 ?? "y"`), "0");
    // ?? 结合得紧：null && 1 ?? "z" 是 null && (1 ?? "z")，得 null。
    assert.equal(value(`null && 1 ?? "z"`), "null");
    assert.equal(value(`(null && 1) ?? "z"`), "z");
    // ?? 只看是否为空：false 不是空值，原样保留，再由 || 当成假。
    assert.equal(value(`false ?? true || "w"`), "w");
    assert.equal(value(`false ?? (true || "w")`), "false");
    assert.equal(value(`5 ?? 0 == 0`), "5");
    assert.equal(value(`(5 ?? 0) == 0`), "false");
  });

  test("相等运算的四种写法与比较的四种写法", () => {
    for (const op of ["==", "!=", "===", "!==", "<", "<=", ">", ">="]) {
      assert.equal(show(`a ${op} b`), `a ${op} b`);
      assert.equal(show(`x ${op} 1 + 2`), `x ${op} 1 + 2`);
      assert.equal(show(`!x ${op} -y`), `!x ${op} -y`);
      // 左结合：左侧多套一层括号结构不变，不加括号；右侧多套一层括号才改变结构。
      assert.equal(show(`(x ${op} y) ${op} z`), `x ${op} y ${op} z`);
      assert.equal(show(`x ${op} (y ${op} z)`), `x ${op} (y ${op} z)`);
    }
    assert.equal(show("a !== b !== c"), "a !== b !== c");
  });

  test("不合法的运算符写法", () => {
    rejected("a ???", 5, /操作数/);
    rejected("a ====", 6, /赋值/);
    rejected("a !==", 6, /意外结束/);
    rejected("a < < b", 5, /操作数/);
    rejected("a ! b", 3, /多余的内容 "!"/);
    rejected("a || | b", 6, /位运算/);
    rejected("a ** b", 3, /幂运算/);
    rejected("a += b", 3, /赋值运算符/);
    rejected("a >== b", 5, /赋值/);
  });
});

describe("三元的不合法写法", () => {
  test("缺少分支或冒号", () => {
    rejected("a ? b", 6, /缺少 ":".*条件 \? 真时的值 : 假时的值/);
    rejected("a ? b ?", 8, /意外结束/);
    rejected("a ? : b", 5, /操作数/);
    rejected("a ? b c", 7, /缺少 ":"/);
    rejected("a ? b : ", 9, /意外结束/);
    rejected("?", 1, /操作数/);
    rejected("a:", 2, /标签.*三元表达式/);
    rejected("a ? b : c : d", 11, /标签/);
  });
});

describe("拒绝项", () => {
  // [源码, 出错列, 消息, 提示]
  const forbidden: readonly (readonly [string, number, RegExp, RegExp?])[] = [
    // 箭头函数
    ["x => x + 1", 3, /箭头函数/, /不能定义函数/],
    ["(a, b) => a + b", 8, /箭头函数/],
    ["() => 1", 4, /箭头函数/],
    // 赋值
    ["a = 1", 3, /不允许赋值/, /只用来取值/],
    ["a += 1", 3, /赋值运算符 \+=/],
    ["a -= 1", 3, /赋值运算符/],
    ["a *= 2", 3, /赋值运算符/],
    ["a /= 2", 3, /赋值运算符/],
    ["a %= 2", 3, /赋值运算符/],
    ["a **= 2", 3, /赋值运算符/],
    ["a <<= 1", 3, /赋值运算符/],
    ["a ||= b", 5, /不允许赋值/],
    ["a &&= b", 5, /不允许赋值/],
    ["a ??= b", 5, /不允许赋值/],
    ["a == 1 = 2", 8, /不允许赋值/],
    // new、this、class、function
    ["new Date()", 1, /不允许 new/, /字面量 \{ a: 1 \}/],
    ["new", 1, /不允许 new/],
    ["1 + new X()", 5, /不允许 new/],
    ["this.a", 1, /不允许 this/],
    ["this", 1, /不允许 this/, /直接写作用域里的名字/],
    ["class A {}", 1, /不允许 class/],
    ["class", 1, /不允许 class/, /只有表达式/],
    ["function () {}", 1, /不允许 function/, /不能定义函数/],
    ["function f() {}", 1, /不允许 function/],
    // 模板字符串、正则
    ["`abc`", 1, /模板字符串/, /双引号或单引号/],
    ["`a${b}c`", 1, /模板字符串/],
    ["/ab+c/.test(s)", 1, /正则字面量/, /includes/],
    ['x.replace(/a/, "b")', 11, /正则字面量/],
    ["a + /b/", 5, /正则字面量/],
    // typeof、in、instanceof、delete、void、await、yield
    ["typeof a", 1, /不允许 typeof/, /== null/],
    ["typeof(a)", 1, /不允许 typeof/],
    ["'a' in obj", 5, /不允许 in/, /includes/],
    ["a in b", 3, /不允许 in/, /includes/],
    ["a instanceof B", 3, /不允许 instanceof/],
    ["x instanceof 1", 3, /不允许 instanceof/],
    ["delete a.b", 1, /不允许 delete/],
    ["void 0", 1, /不允许 void/, /null/],
    ["await x", 1, /不允许 await/],
    ["yield x", 1, /不允许 yield/],
    // 逗号表达式
    ["a, b", 2, /逗号表达式/, /\[a, b\]/],
    ["(a, b)", 3, /逗号表达式/],
    ["1, 2, 3", 2, /逗号表达式/],
    // 位运算
    ["a & b", 3, /位运算 &/, /没有位运算/],
    ["a | b", 3, /位运算 \|/],
    ["a ^ b", 3, /位运算 \^/],
    ["~a", 1, /位运算 ~/],
    ["a << 2", 3, /位运算 <</],
    ["a >> 2", 3, /位运算 >>/],
    ["a >>> 2", 3, /位运算 >>>/],
    ["a & b | c", 3, /位运算 &/],
    ["a << b >> c", 3, /位运算 <</],
    // 标签
    ["loop: a", 5, /标签.*三元表达式/],
    ["a: 1", 2, /标签.*三元表达式/],
    // 语句与关键字
    ["if (a) b", 1, /不允许 if/, /三元表达式/],
    ["while (a)", 1, /不允许 while/, /没有语句/],
    // 词法错误先于语法错误出现：for (;;) 里的分号会先被拒绝，所以这里用不含分号的写法。
    ["for (a)", 1, /不允许 for/],
    ["for (;;)", 6, /分号/, /拆成多个/],
    ["return a", 1, /不允许 return/],
    ["var a", 1, /不允许 var/],
    ["let a", 1, /不允许 let/],
    ["const a", 1, /不允许 const/],
    ["const a = 1", 9, /不允许赋值/],
    ["throw a", 1, /不允许 throw/],
    ["do a", 1, /不允许 do/],
    ["switch (a)", 1, /不允许 switch/],
    ["try { }", 1, /不允许 try/],
    ["import x", 1, /不允许 import/],
    ["export", 1, /不允许 export/],
    ["super.x", 1, /不允许 super/],
    ["with (a)", 1, /不允许 with/],
    ["debugger", 1, /不允许 debugger/],
    ["a if b", 3, /不允许 if/],
    ["a while", 3, /不允许 while/],
    ["a return", 3, /不允许 return/],
    ["a typeof", 3, /不允许 typeof/],
    // 注释、分号与其他字符
    ["a // b", 3, /注释/, /协议的注释/],
    ["a /* b */", 3, /注释/],
    ["a;", 2, /分号/, /拆成多个/],
    [";a", 1, /分号/],
    ["#", 1, /不允许的字符 "#"/],
    ["@", 1, /不允许的字符 "@"/],
    ["a @", 3, /不允许的字符/],
    ["a \\ b", 3, /不允许的字符/],
    ["a \u0001", 3, /控制字符/],
    ["a\u200b", 2, /不允许的字符/],
    ["a b", 3, /多了一个名字 "b"/, /运算符/],
    ["1 2", 3, /多余的内容 "2"/],
  ];

  test("每个拒绝项都报 ExprError，带行列与中文提示", () => {
    for (const [src, col, message, hint] of forbidden) rejected(src, col, message, hint);
  });

  test("表达式意外结束或为空", () => {
    rejected("", 1, /空表达式/, /操作数可以是/);
    rejected("   ", 4, /空表达式/);
    parseError("\n", 2, 1, /空表达式/);
    rejected("a +", 4, /意外结束/, /操作数可以是/);
    rejected("a &&", 5, /意外结束/);
    rejected("(a", 3, /括号没有闭合/);
    rejected("f(1", 4, /缺少右括号/);
    rejected("-", 2, /意外结束/);
    rejected("!", 2, /意外结束/);
    rejected("a ?", 4, /意外结束/);
  });

  test("多余的闭括号", () => {
    rejected("a)", 2, /多余的 "\)"/);
    rejected("a ]", 3, /多余的 "\]"/);
    rejected("a }", 3, /多余的 "\}"/);
    rejected("(a))", 4, /多余的/);
    rejected("}", 1, /不应该出现/);
    rejected("]", 1, /不应该出现/);
    rejected(")", 1, /不应该出现/);
  });

  test("解析器自身有嵌套保险，深括号不会把调用栈撑爆", () => {
    const parens = (n: number): string => "(".repeat(n) + "1" + ")".repeat(n);
    assert.equal(show(parens(199)), "1");
    let error: unknown;
    try {
      parseExpr(parens(200));
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof ExprError);
    assert.equal(error.code, "LIMIT");
    assert.match(error.message, /嵌套过深/);
    assert.match(error.hint ?? "", /拆成多个步骤/);
    assert.equal(show("- ".repeat(150) + "1"), "- ".repeat(149) + "-1");
    assert.throws(() => parseExpr("- ".repeat(200) + "1"), ExprError);
  });

  test("一长串同级运算：解析不递归，语法树工具不递归，编译与直接求值按深度上限报错", () => {
    // 40000 个 1、39999 个加号：语法树是一条深 40000 的左链，共 79999 个节点。
    const flat = Array.from({ length: 20000 }, () => "1 + 1").join(" + ");
    const ast = parseExpr(flat);
    assert.deepEqual(collectNames(ast), []);
    assert.equal(depthOf(ast), 40000);
    assert.equal(countNodes(ast), 79999);
    // 序列化是递归的，只用于诊断；这里只验证短一些的链。
    const short = Array.from({ length: 800 }, () => "1 + 1").join(" + ");
    assert.equal(astToString(parseExpr(short)), short);
    let compiled: unknown;
    try {
      compileExpr(flat);
    } catch (caught) {
      compiled = caught;
    }
    assert.ok(compiled instanceof ExprError, "链式太长应在编译时报 LIMIT");
    assert.equal(compiled.code, "LIMIT");
    assert.match(compiled.message, /嵌套过深/);
    let evaluated: unknown;
    try {
      evaluateExpr(ast, {});
    } catch (caught) {
      evaluated = caught;
    }
    assert.ok(evaluated instanceof ExprError, `直接求值太深的语法树应报 ExprError，实际为 ${String(evaluated)}`);
    assert.equal(evaluated.code, "LIMIT");
  });
});

describe("位置", () => {
  test("多行源码的行列", () => {
    parseError("a +\n  ?", 2, 3, /操作数/);
    parseError("a &&\n\n  b ||", 3, 7, /意外结束/);
    parseError("sum(\n  1,\n  new X()\n)", 3, 3, /不允许 new/);
    parseError("{\n  a: 1,\n  a: 2\n}", 3, 3, /重复/);
    parseError("a +\n  b c", 2, 5, /多了一个名字/);
    parseError("a\r\nb = 1", 2, 3, /赋值/);
  });

  test("列按 Unicode 码点计：一个汉字算一列", () => {
    parseError("金额 + ? ", 1, 6, /操作数/);
    parseError("金额 +\n  数量 ?", 2, 7, /意外结束/);
    parseError("金额 +\n  数量 + ?", 2, 8, /操作数/);
    const emoji = parseError("a + 😀", 1, 5, /不允许的字符 "😀"（U\+1F600）/);
    assert.equal(emoji.message, '不允许的字符 "😀"（U+1F600）');
  });

  test("记号带起始位置", () => {
    assert.deepEqual(
      tokenize("a +\n  b * 3").map((t) => [t.kind, t.text, t.line, t.column]),
      [
        ["ident", "a", 1, 1],
        ["punct", "+", 1, 3],
        ["ident", "b", 2, 3],
        ["punct", "*", 2, 5],
        ["num", "3", 2, 7],
        ["eof", "", 2, 8],
      ],
    );
    assert.deepEqual(
      tokenize("金额 + 数量").map((t) => [t.kind, t.text, t.value, t.line, t.column]),
      [
        ["ident", "金额", undefined, 1, 1],
        ["punct", "+", undefined, 1, 4],
        ["ident", "数量", undefined, 1, 6],
        ["eof", "", undefined, 1, 8],
      ],
    );
    const text = tokenize('"a\\"b"')[0];
    assert.equal(text?.kind, "str");
    assert.equal(text?.value, 'a"b');
    assert.equal(text?.text, 'a\\"b');
  });

  test("节点位置指到子表达式的开头", () => {
    const sum = parseExpr("a + sum(b,\n   1 + 2)");
    assert.deepEqual([sum.line, sum.column], [1, 1]);
    const call = (sum as { right: ExprAst }).right;
    assert.deepEqual([call.line, call.column], [1, 5]);
    const second = (call as { args: ExprAst[] }).args[1];
    assert.ok(second !== undefined);
    assert.deepEqual([second.line, second.column], [2, 4]);
    const member = parseExpr("a +\n   b.c[0]");
    const right = (member as { right: ExprAst }).right;
    assert.deepEqual([right.line, right.column], [2, 4]);
    const object = parseExpr("  { k: 1 }");
    assert.deepEqual([object.line, object.column], [1, 3]);
    const unary = parseExpr("\n  -x");
    assert.deepEqual([unary.line, unary.column], [2, 3]);
    const array = parseExpr("[\n 1]");
    assert.deepEqual([array.line, array.column], [1, 1]);
  });
});

describe("collectNames", () => {
  test("只取成员访问链最左边的标识符", () => {
    assert.deepEqual(names("a"), ["a"]);
    assert.deepEqual(names("a.b"), ["a"]);
    assert.deepEqual(names("a.b.c"), ["a"]);
    assert.deepEqual(names("a.b.c + a.d.e"), ["a"]);
    assert.deepEqual(names("a.length"), ["a"]);
    assert.deepEqual(names("a?.b?.c"), ["a"]);
    assert.deepEqual(names("(a + b).c.d"), ["a", "b"]);
  });

  test("函数名不算，参数里的名字算", () => {
    assert.deepEqual(names('sum(orders, "amount")'), ["orders"]);
    assert.deepEqual(names("x + sum(y, max(z))"), ["x", "y", "z"]);
    assert.deepEqual(names("f(g(h))"), ["h"]);
    assert.deepEqual(names('dateFormat(d, "YYYY", tz)'), ["d", "tz"]);
    assert.deepEqual(names("sum + sum(a)"), ["sum", "a"]);
    assert.deepEqual(names("len(s) + upper(s)"), ["s"]);
    assert.deepEqual(names('sumBy(items, "amount") + pluck(items, "id").length'), ["items"]);
  });

  test("对象字面量的键不算，值里的名字算", () => {
    assert.deepEqual(names('{ k: a, "b-c": d.e }'), ["a", "d"]);
    assert.deepEqual(names('{ x: 1, y: "z" }'), []);
    assert.deepEqual(names("{ a: a }"), ["a"]);
    assert.deepEqual(names("{ k: sum(items) }"), ["items"]);
    assert.deepEqual(names("{ k: v, k2: { j: w.u } }"), ["v", "w"]);
  });

  test("下标里的表达式算", () => {
    assert.deepEqual(names("a[k]"), ["a", "k"]);
    assert.deepEqual(names("a[b.c]"), ["a", "b"]);
    assert.deepEqual(names("a[i + j]"), ["a", "i", "j"]);
    assert.deepEqual(names("a[0]"), ["a"]);
    assert.deepEqual(names('a["k"]'), ["a"]);
    assert.deepEqual(names("a?.[k]"), ["a", "k"]);
  });

  test("去重，按首次出现的顺序", () => {
    assert.deepEqual(names("b + a + b + c"), ["b", "a", "c"]);
    assert.deepEqual(names("c ? a : b"), ["c", "a", "b"]);
    assert.deepEqual(names("[a, { k: b }, a.c, d[b]]"), ["a", "b", "d"]);
    assert.deepEqual(names("!x && -y || +z"), ["x", "y", "z"]);
    assert.deepEqual(names("1 + 2"), []);
    assert.deepEqual(names("true && null"), []);
    assert.deepEqual(names('"text"'), []);
    assert.deepEqual(names("[1, [2, [3]]]"), []);
    assert.deepEqual(names("{ a: 1, b: { c: 2 } }"), []);
  });
});

// ---- 性质测试 ----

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

const BINARY_OPS = ["+", "-", "*", "/", "%", "<", "<=", ">", ">=", "==", "!=", "===", "!=="] as const;
const LOGICAL_OPS = ["&&", "||", "??"] as const;
const UNARY_OPS = ["!", "-", "+"] as const;
const IDENTIFIERS = ["a", "b", "c", "d", "e"] as const;
const PROPERTIES = ["x", "y", "name", "amount", "k"] as const;
const KEYS = ["k", "key_1", "a-b", "金额", "new", "x y", "true"] as const;
const CALLS: readonly (readonly [string, number])[] = [
  ["abs", 1], ["len", 1], ["sum", 1], ["coalesce", 2], ["round", 2], ["upper", 1], ["startsWith", 2], ["addDays", 2], ["diffDays", 2],
  ["year", 1], ["pluck", 2], ["first", 1], ["groupBy", 2], ["filterBy", 3], ["substr", 3], ["replace", 3], ["max", 2], ["concat", 3],
  ["sortBy", 2], ["flatten", 1],
];
const TEXT_ALPHABET = [..."abcXYZ汉字_- "];

/** 随机生成一个语法树。 */
function generate(random: () => number, depth: number): ExprAst {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const count = (max: number): number => Math.floor(random() * (max + 1));
  const at = { line: 1, column: 1 };
  if (depth <= 0 || random() < 0.25) {
    const leaf = count(4);
    if (leaf === 0) return { type: "number", value: Decimal.from(`${count(99999)}.${String(count(999)).padStart(3, "0")}`), ...at };
    if (leaf === 1) return { type: "string", value: Array.from({ length: count(6) }, () => pick(TEXT_ALPHABET)).join(""), ...at };
    if (leaf === 2) return { type: "boolean", value: random() < 0.5, ...at };
    if (leaf === 3) return { type: "null", ...at };
    return { type: "ident", name: pick(IDENTIFIERS), ...at };
  }
  const child = (): ExprAst => generate(random, depth - 1);
  switch (count(8)) {
    case 0:
      return { type: "unary", op: pick(UNARY_OPS), argument: child(), ...at };
    case 1:
      return { type: "binary", op: pick(BINARY_OPS), left: child(), right: child(), ...at };
    case 2:
      return { type: "logical", op: pick(LOGICAL_OPS), left: child(), right: child(), ...at };
    case 3:
      return { type: "cond", test: child(), consequent: child(), alternate: child(), ...at };
    case 4:
      return { type: "array", elements: Array.from({ length: count(3) }, child), ...at };
    case 5: {
      // 键不能重复，否则序列化后重新解析会被拒绝。
      const keys = [...KEYS].sort(() => random() - 0.5).slice(0, 1 + count(2));
      return { type: "object", properties: keys.map((key) => ({ key, value: child() })), ...at };
    }
    case 6:
      return { type: "member", object: child(), property: pick(PROPERTIES), optional: random() < 0.3, ...at };
    case 7:
      return { type: "index", object: child(), index: child(), optional: random() < 0.3, ...at };
    default: {
      const [callee, arity] = pick(CALLS);
      return { type: "call", callee, args: Array.from({ length: arity }, child), ...at };
    }
  }
}

/** 随机作用域：各种类型的值混在一起，包括会溢出的大数。 */
function randomScope(random: () => number): Record<string, unknown> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const value = (): unknown => {
    switch (Math.floor(random() * 11)) {
      case 0:
        return null;
      case 1:
        return undefined;
      case 2:
        return random() < 0.5;
      case 3:
        return Math.floor(random() * 1000) - 500;
      case 4:
        return random() < 0.5 ? 0.1 : 2.5;
      case 5:
        return pick(["12", "3.5", "-7", "0", "1e3"]);
      case 6:
        return pick(["abc", "name", "", "10", "x y", "汉字"]);
      case 7:
        return [1, "2", null, { x: 1 }];
      case 8:
        return { x: random() < 0.5 ? 1 : null, y: "2", name: "n", amount: "5", k: 3, length: 9 };
      case 9:
        return new Date(Math.floor(random() * 2e12));
      default:
        return pick([Decimal.from("99999999999999999999"), Decimal.from("0.000000000000000001"), 1n]);
    }
  };
  return Object.fromEntries(IDENTIFIERS.map((name) => [name, value()]));
}

/** 一次求值的结果：正常返回的值，或抛出的错误。 */
type Outcome = { ok: true; value: unknown } | { ok: false; name: string; message: string };

function outcome(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    const err = error as Error;
    return { ok: false, name: err.name, message: err.message };
  }
}

/** 按值比较：Decimal 比大小，数组与对象递归，Date 比时刻。 */
function same(a: unknown, b: unknown): boolean {
  if (a instanceof Decimal && b instanceof Decimal) return a.cmp(b) === 0;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]));
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return Object.is(a, b);
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  const keys = Object.keys(x);
  return keys.length === Object.keys(y).length && keys.every((key) => Object.hasOwn(y, key) && same(x[key], y[key]));
}

function sameOutcome(a: Outcome, b: Outcome): boolean {
  if (a.ok !== b.ok) return false;
  if (a.ok && b.ok) return same(a.value, b.value);
  return !a.ok && !b.ok && a.name === b.name && a.message === b.message;
}

describe("性质测试：随机语法树序列化后再解析", () => {
  test("200 个随机表达式：结构、引用的名字与三种方式的求值结果都相同", () => {
    const random = prng(20260326);
    const describe = (value: unknown): string =>
      JSON.stringify(value, (_, v) => (v instanceof Decimal ? v.toString() : v instanceof Date ? v.toISOString() : typeof v === "bigint" ? `${v}n` : v));
    let evaluated = 0;
    for (let i = 0; i < 200; i += 1) {
      const ast = generate(random, 4);
      const source = astToString(ast);
      const reparsed = parseExpr(source);
      // 再序列化是稳定的，说明括号与空格是规范形式；去掉位置后结构相同。
      assert.equal(astToString(reparsed), source, `序列化不稳定：${source}`);
      assert.deepEqual(collectNames(reparsed), collectNames(ast), source);
      for (let s = 0; s < 3; s += 1) {
        const scope = randomScope(random);
        const direct = outcome(() => evaluateExpr(ast, scope));
        const reread = outcome(() => evaluateExpr(reparsed, scope));
        const compiled = outcome(() => compileExpr(source)(scope));
        const label = `${source}  // ${describe(scope)}`;
        assert.ok(sameOutcome(direct, reread), `直接求值与重新解析后求值不一致：${label}\n${describe(direct)} vs ${describe(reread)}`);
        assert.ok(sameOutcome(direct, compiled), `直接求值与编译后求值不一致：${label}\n${describe(direct)} vs ${describe(compiled)}`);
        evaluated += 3;
      }
    }
    assert.equal(evaluated, 1800);
  });

  test("随机表达式确实覆盖了每一种节点、运算符与可选链", () => {
    const random = prng(7);
    const types = new Set<string>();
    const ops = new Set<string>();
    let optional = 0;
    const walk = (node: ExprAst): void => {
      types.add(node.type);
      if ("op" in node) ops.add(String(node.op));
      if ("optional" in node && node.optional) optional += 1;
      for (const child of childrenOf(node)) walk(child);
    };
    for (let i = 0; i < 200; i += 1) walk(generate(random, 4));
    assert.deepEqual(
      [...types].sort(),
      ["array", "binary", "boolean", "call", "cond", "ident", "index", "logical", "member", "null", "number", "object", "string", "unary"],
    );
    // 一元的 +、- 与二进制的同名，所以集合里是 17 个而不是 19 个。
    assert.equal(ops.size, new Set([...BINARY_OPS, ...LOGICAL_OPS, ...UNARY_OPS]).size);
    assert.equal(ops.size, 17);
    assert.ok(optional > 10);
  });
});
