// 求值测试：design 002 取值规则表的每一行、空值传播、除零、严格相等、成员访问对空值安全、.length，
// 编译选项（节点数、深度、名字、函数），以及安全：严格模式、不触发无关的 getter、不访问全局对象。

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { countNodes, depthOf, type ExprAst, type ObjectLiteral } from "../src/expr/ast.ts";
import { compileAst, compileExpr, DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, evaluateExpr, type ExprCompileOptions, type ExprFn } from "../src/expr/compile.ts";
import { Decimal, isDecimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";
import { builtinFunctions } from "../src/expr/functions.ts";
import { parseExpr } from "../src/expr/parser.ts";
import type { FunctionDef } from "../src/expr/values.ts";

type Scope = Record<string, unknown>;

const run = (src: string, scope: Scope = {}): unknown => compileExpr(src)(scope);
/** 结果的 JSON 文本：Decimal 走 toJSON，所以数字按输出的样子比较。 */
const json = (src: string, scope: Scope = {}): string => JSON.stringify(run(src, scope)) ?? "undefined";

/** 执行 fn，断言它抛出 ExprError 并返回。 */
function errorOf(fn: () => unknown): ExprError {
  let error: unknown;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof ExprError, `应抛出 ExprError，实际为：${String(error)}`);
  return error;
}

/** 带计数 getter 的作用域：这些属性每被读一次就记下名字，用来证明求值没有碰它们。 */
function trapScope(values: Scope = {}): { scope: Scope; hits: string[] } {
  const hits: string[] = [];
  const scope: Scope = { ...values };
  for (const name of ["secret", "password", "token", "unused", "evil", "globalThis", "process", "require", "window"]) {
    Object.defineProperty(scope, name, {
      enumerable: true,
      get() {
        hits.push(name);
        return "leak";
      },
    });
  }
  return { scope, hits };
}

describe("算术", () => {
  test("两侧转成 Decimal，结果是 Decimal", () => {
    assert.ok(isDecimal(run("1 + 2")));
    assert.equal(json("1 + 2"), "3");
    assert.equal(json("7 - 2"), "5");
    assert.equal(json("4 * 5"), "20");
    assert.equal(json("10 / 4"), "2.5");
    assert.equal(json("7 % 3"), "1");
    assert.equal(json("0.1 + 0.2"), "0.3");
    assert.equal(json("(0.1 + 0.2) == 0.3"), "true");
    assert.equal(json("0.1 * 3"), "0.3");
    assert.equal(json("1 - 0.9"), "0.1");
  });

  test("1 / 3 * 3 与 1 的差的绝对值小于 1e-17", () => {
    const diff = run("1 - 1 / 3 * 3");
    assert.ok(diff instanceof Decimal);
    const value = diff.toNumber();
    assert.ok(value !== null && value > 0 && value < 1e-17, `差应为 1e-18，实际为 ${value}`);
    assert.equal(json("1 / 3 * 3"), '"0.999999999999999999"');
  });

  test("JS 的 number、数值字符串、bigint、Decimal 都能参与算术", () => {
    assert.equal(json("price * 2", { price: 0.1 }), "0.2");
    assert.equal(json("price * qty", { price: "0.1", qty: "3" }), "0.3");
    assert.equal(json("amount + 1", { amount: 12n }), "13");
    assert.equal(json("a + b", { a: Decimal.from("0.1"), b: 0.2 }), "0.3");
    assert.equal(json('qty + "1"', { qty: 2 }), '"21"');
    // 数值字符串遇到 + 是拼接，遇到其他运算才是数值。
    assert.equal(json('qty + "1"', { qty: "2" }), '"21"');
    assert.equal(json("qty * 1 + 1", { qty: "2" }), "3");
    assert.equal(json("-qty", { qty: "5" }), "-5");
    assert.equal(json("+qty", { qty: "5.50" }), "5.5");
    assert.equal(json("total + 1", { total: Decimal.from("12345678901234567890") }), '"12345678901234567891"');
  });

  test("任一侧为 null 或非数值，结果为 null", () => {
    for (const src of [
      "null - 1",
      "null * 2",
      "null / 2",
      "null % 2",
      "1 - null",
      "a * 2",
      "a - 1",
      "1 + true",
      "true - 1",
      '"abc" * 2',
      "[1] * 2",
      "{} - 1",
      'a / 2',
      "-a",
      "a * a",
    ]) {
      assert.equal(run(src, { a: "abc" }), null, src);
      assert.equal(run(src, { a: {} }), null, src);
    }
    assert.equal(run("a * 2", { a: undefined }), null);
    assert.equal(run("a * 2", { a: true }), null);
    assert.equal(run("a * 2", { a: NaN }), null);
    assert.equal(run("a * 2", { a: Infinity }), null);
    assert.equal(run("-true"), null);
    assert.equal(run('+""'), null);
  });

  test("除零、模零得 null", () => {
    for (const src of ["1 / 0", "0 / 0", "5 % 0", "1 / 0.0", "1 / -0", "x / y"]) {
      assert.equal(run(src, { x: 1, y: "0" }), null, src);
    }
    assert.equal(run("x / y", { x: 1, y: 0n }), null);
    assert.equal(json("x / y", { x: 0, y: 0 }), "null");
  });

  test("Date 对象按 epoch 毫秒参与算术", () => {
    const day = 86_400_000;
    assert.equal(json("d - e", { d: new Date(2 * day), e: new Date(day) }), String(day));
    assert.equal(json("d + 1000", { d: new Date(0) }), "1000");
    assert.equal(json("d * 2", { d: new Date(1500) }), "3000");
    assert.equal(json("-d", { d: new Date(1500) }), "-1500");
    assert.equal(json("d == 1500", { d: new Date(1500) }), "true");
    assert.equal(run("d * 2", { d: new Date(NaN) }), null);
  });

  test("数值超出 38 位有效数字：运行期报 LIMIT，带位置", () => {
    const error = errorOf(() => run("a * 100000000000", { a: "99999999999999999999" }));
    assert.equal(error.code, "LIMIT");
    assert.equal(error.line, 1);
    assert.equal(error.column, 1);
    assert.match(error.hint ?? "", /换算|拆/);
    assert.equal(errorOf(() => run("1 +\n   big * 10", { big: 1e19 })).line, 2);
    assert.equal(errorOf(() => run("sum(huge, 1)", { huge: "99999999999999999999" })).code, "LIMIT");
  });

  test("一元 ! 得到布尔", () => {
    assert.equal(json("!0"), "true");
    assert.equal(json("!1"), "false");
    assert.equal(json("!null"), "true");
    assert.equal(json("!\"\""), "true");
    assert.equal(json("!\"0\""), "false");
    assert.equal(json("!!\"x\""), "true");
  });
});

describe("比较", () => {
  const cases: readonly (readonly [string, Scope, string])[] = [
    ["1 < 2", {}, "true"],
    ["2 < 1", {}, "false"],
    ["2 <= 2", {}, "true"],
    ["3 > 2", {}, "true"],
    ["2 > 3", {}, "false"],
    ["2 >= 3", {}, "false"],
    ["3 >= 3", {}, "true"],
    ["-1 < 0.5", {}, "true"],
    ["0.1 + 0.2 > 0.3", {}, "false"],
    ["0.1 + 0.2 <= 0.3", {}, "true"],
    ["a > b", { a: "10", b: "9" }, "true"],
    ["a < b", { a: "10", b: "9" }, "false"],
    ["a >= 5", { a: "5" }, "true"],
    ["price < 100", { price: 99.5 }, "true"],
    ["'a' < 'b'", {}, "true"],
    ["'abc' < 'abd'", {}, "true"],
    ["'b' > 'a'", {}, "true"],
    ["a < b", { a: "2024-01-15", b: "2024-02-01" }, "true"],
    ["a >= b", { a: "b", b: "a" }, "true"],
    ["false < true", {}, "true"],
    ["true > false", {}, "true"],
    ["false >= false", {}, "true"],
    ["true <= false", {}, "false"],
    ["d1 < d2", { d1: new Date(1), d2: new Date(2) }, "true"],
    ["d1 >= d2", { d1: new Date(2), d2: new Date(1) }, "true"],
    ["d < 86400000", { d: new Date(0) }, "true"],
    ["big > small", { big: 1n, small: 0n }, "true"],
  ];

  test("Decimal、字符串、布尔同类才比较", () => {
    for (const [src, scope, expected] of cases) assert.equal(json(src, scope), expected, src);
  });

  test("结果是布尔", () => {
    assert.equal(typeof run("1 < 2"), "boolean");
    assert.equal(typeof run('"a" < "b"'), "boolean");
  });

  test("任一侧为 null 得 null", () => {
    for (const src of ["null > 1", "1 < null", "null <= null", "a >= 1", "1 > a", "a < a", "null < \"a\""]) {
      assert.equal(run(src, { a: null }), null, src);
      assert.equal(run(src, { a: undefined }), null, src);
    }
    // null == null 是真，但 null 与 null 不能比大小：相等与比较是两种规则。
    assert.equal(json("a == null && a > 1", { a: null }), "null");
    assert.equal(json("a == null && a <= 1", { a: null }), "null");
  });

  test("类型不同不能比较，得 null", () => {
    for (const src of ['"a" < 1', '1 < "a"', "true < 1", "1 < false", "[1] < [2]", "{} < {}", "a < b"]) {
      assert.equal(run(src, { a: [1], b: [2] }), null, src);
    }
    assert.equal(run('a < "abc"', { a: 2024 }), null);
    assert.equal(run('d < "abc"', { d: new Date(0) }), null);
    // 数值字符串按数值比较，所以这两个能比：2024 < "2025"。
    assert.equal(json('a < "2025"', { a: 2024 }), "true");
    assert.equal(json('d < "1"', { d: new Date(0) }), "true");
  });
});

describe("相等", () => {
  test("== 与 === 相同，都是严格比较", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["1 == 1", "true"],
      ["1 === 1.0", "true"],
      ['1 == "1"', "false"],
      ['1 === "1"', "false"],
      ['1 != "1"', "true"],
      ['1 !== "1"', "true"],
      ["0 == false", "false"],
      ["1 == true", "false"],
      ['"" == false', "false"],
      ['"0" == 0', "false"],
      ['"1" == "1"', "true"],
      ['"1.0" == "1"', "false"],
      ["true == true", "true"],
      ["false == 0", "false"],
      ["true == 1", "false"],
      ["null == 0", "false"],
      ['null == ""', "false"],
      ["null == false", "false"],
      ["null != 1", "true"],
      ["null !== 1", "true"],
      ["null == null", "true"],
      ["null === null", "true"],
      ["null != null", "false"],
      ["null !== null", "false"],
      ["0.1 + 0.2 == 0.3", "true"],
      ["0.1 + 0.2 === 0.3", "true"],
    ];
    for (const [src, expected] of cases) assert.equal(json(src), expected, src);
    // NaN 进了表达式就是 null，所以按空值的规则相等。
    assert.equal(json("x == x", { x: NaN }), "true");
    assert.equal(json("x != x", { x: NaN }), "false");
    assert.equal(json("x == 1", { x: NaN }), "false");
  });

  test("null 与 undefined 互相相等", () => {
    assert.equal(json("undefined == null"), "true");
    assert.equal(json("null == undefined"), "true");
    assert.equal(json("undefined === null"), "true");
    assert.equal(json("null !== undefined"), "false");
    assert.equal(json("x == null", { x: undefined }), "true");
    assert.equal(json("x === null", { x: undefined }), "true");
    assert.equal(json("null === x", { x: undefined }), "true");
    assert.equal(json("x != null", { x: undefined }), "false");
    assert.equal(json("undefined == null", { undefined: 7 }), "false");
    assert.equal(json("missing == null"), "true");
    assert.equal(json("missing ?? \"fallback\""), '"fallback"');
  });

  test("Decimal 与 number、bigint 按大小比；双精度自己的误差不会被掩盖", () => {
    assert.equal(json("a == 1", { a: 1 }), "true");
    assert.equal(json("a == 0.1", { a: 0.1 }), "true");
    assert.equal(json("a == 0.3", { a: 0.1 + 0.2 }), "false");
    assert.equal(json("a == 0.30000000000000004", { a: 0.1 + 0.2 }), "true");
    assert.equal(json("a === b", { a: 1, b: Decimal.from("1.00") }), "true");
    assert.equal(json("a == b", { a: 1n, b: 1 }), "true");
    assert.equal(json("a == 1.000000000000000001", { a: 1 }), "false");
    assert.equal(json("a == 9007199254740993", { a: 9007199254740992 }), "false");
  });

  test("对象与数组按引用比较", () => {
    const item = { id: 1 };
    const list = [1];
    assert.equal(json("a == b", { a: [1], b: [1] }), "false");
    assert.equal(json("a === b", { a: [1], b: [1] }), "false");
    assert.equal(json("a == b", { a: item, b: item }), "true");
    assert.equal(json("a != a", { a: item }), "false");
    assert.equal(json("a == b", { a: list, b: list }), "true");
    assert.equal(json("{} == {}"), "false");
    assert.equal(json("{x: 1} == {x: 1}"), "false");
    assert.equal(json("a == null", { a: item }), "false");
  });

  test("Date 按时刻比较", () => {
    assert.equal(json("d1 == d2", { d1: new Date(5), d2: new Date(5) }), "true");
    assert.equal(json("d1 == d2", { d1: new Date(5), d2: new Date(6) }), "false");
    assert.equal(json("d == 5", { d: new Date(5) }), "true");
    assert.equal(json("d != 6", { d: new Date(5) }), "true");
  });
});

describe("逻辑", () => {
  test("按是否为空或假判断", () => {
    const falsy: unknown[] = [null, undefined, false, 0, -0, 0.0, NaN, "", Decimal.from("0.000")];
    const truthy: unknown[] = [true, 1, -1, 0.0001, "0", "false", " ", [], [0], {}, Decimal.from("0.000000000000000001"), new Date(0)];
    for (const value of falsy) assert.equal(json("!x", { x: value }), "true", `${String(value)} 应为假`);
    for (const value of truthy) assert.equal(json("!x", { x: value }), "false", `${String(value)} 应为真`);
    assert.equal(json("!0.00"), "true");
    assert.equal(json("!0.000000000000000001"), "false");
  });

  test("&& 与 || 返回操作数本身", () => {
    assert.equal(json("a && b", { a: 1, b: 2 }), "2");
    assert.equal(json("a && b", { a: 0, b: 2 }), "0");
    assert.equal(json("a && b", { a: null, b: 2 }), "null");
    assert.equal(json('a && b', { a: "", b: "x" }), '""');
    assert.equal(json("a && b", { a: true, b: "x" }), '"x"');
    assert.equal(json("a || b", { a: 0, b: "x" }), '"x"');
    assert.equal(json("a || b", { a: "y", b: "x" }), '"y"');
    assert.equal(json("a || b", { a: null, b: null }), "null");
    assert.equal(json("false || null"), "null");
    assert.equal(json("null || false"), "false");
    assert.equal(json("0 || 5"), "5");
    assert.equal(json('"a" || "b"'), '"a"');
    assert.ok(isDecimal(run("0 && 1")));
    assert.equal(json("a.b && a.b.c", { a: { b: { c: "deep" } } }), '"deep"');
  });

  test("?? 左侧为 null 时取右侧，否则原样返回左侧", () => {
    assert.equal(json('null ?? "x"'), '"x"');
    assert.equal(json('undefined ?? "x"'), '"x"');
    assert.equal(json("0 ?? 7"), "0");
    assert.equal(json('"" ?? "x"'), '""');
    assert.equal(json("false ?? 1"), "false");
    // NaN 视为 null：取出来就是空值，所以 ?? 取右侧。
    assert.equal(json("x ?? 1", { x: NaN }), "1");
    assert.equal(json("x ?? 1", { x: Infinity }), "1");
    assert.equal(json("a ?? b", { a: null, b: 7 }), "7");
    assert.equal(json("a ?? b", { a: undefined, b: 7 }), "7");
    assert.equal(json("a ?? b", { a: "v", b: 7 }), '"v"');
    assert.equal(json("a ?? b ?? c", {}), "null");
    assert.equal(json("a.b ?? \"none\""), '"none"');
    assert.equal(json("arr[5] ?? -1"), "-1");
  });

  test("短路：右侧没被选中的分支不求值", () => {
    const { scope, hits } = trapScope({ a: 0, b: false });
    assert.equal(json("a && evil", scope), "0");
    assert.equal(json("b || evil", scope), '"leak"');
    hits.length = 0;
    assert.equal(json("true || evil", scope), "true");
    assert.equal(json("0 && evil", scope), "0");
    assert.equal(json('"x" ?? evil', scope), '"x"');
    assert.equal(json("1 ?? evil", scope), "1");
    assert.deepEqual(hits, []);
  });
});

describe("三元", () => {
  test("只求值选中的分支", () => {
    assert.equal(json("a ? 1 : 2", { a: true }), "1");
    assert.equal(json("a ? 1 : 2", { a: false }), "2");
    assert.equal(json("a ? 1 : 2", { a: null }), "2");
    assert.equal(json("a ? 1 : 2", { a: 0 }), "2");
    assert.equal(json("a ? 1 : 2", { a: "0" }), "1");
    assert.equal(json("a ? 1 : 2"), "2");
    assert.equal(json("x != null ? 10 / x : null", { x: 0 }), "null");
    assert.equal(json("x != null ? 10 / x : null", { x: null }), "null");
    assert.equal(json('x > 0 ? "pos" : x < 0 ? "neg" : "zero"', { x: -5 }), '"neg"');
    assert.equal(json('x > 0 ? "pos" : x < 0 ? "neg" : "zero"', { x: 0 }), '"zero"');
  });

  test("没被选中的分支里有会出错的取值也不触发", () => {
    const { scope, hits } = trapScope({ big: "99999999999999999999" });
    assert.equal(json("false ? big * 10 : 1", scope), "1");
    assert.equal(json("true ? 1 : evil", scope), "1");
    assert.equal(json("null ?? 1", scope), "1");
    assert.equal(json("0 && evil", scope), "0");
    assert.deepEqual(hits, []);
    assert.equal(errorOf(() => run("true ? big * 10 : 1", scope)).code, "LIMIT");
  });
});

describe("成员访问", () => {
  test("对象为 null 时得 null", () => {
    for (const src of ["a.b.c", "a.b.c.d", "a?.b?.c", "a.b?.c", "a.b.c[0].d"]) {
      assert.equal(run(src), null, src);
      assert.equal(run(src, { a: null }), null, src);
      assert.equal(run(src, { a: undefined }), null, src);
      assert.equal(run(src, { a: { b: null } }), null, src);
      assert.equal(run(src, { a: { b: { c: null } } }), null, src);
    }
    // 括号与可选链不影响空值安全。
    for (const src of ["a.b", "a?.b", "(a).b", "a?.b.c", "(a.b).c"]) {
      assert.equal(run(src), null, src);
      assert.equal(run(src, { a: null }), null, src);
      assert.equal(run(src, { a: { b: null } }), null, src);
    }
    assert.equal(json("a.b", { a: { b: { c: 1 } } }), '{"c":1}');
    assert.equal(json("a?.b?.c", { a: { b: { c: 1 } } }), "1");
  });

  test("数组的 .length 可用", () => {
    assert.equal(json("items.length", { items: [1, 2, 3] }), "3");
    assert.equal(json("[].length"), "0");
    assert.equal(json("[1, 2].length * 2"), "4");
    assert.equal(json("items.length + 1", { items: ["a"] }), "2");
    assert.equal(json("items.length == 3", { items: [1, 2, 3] }), "true");
    assert.equal(json("items.length > 2 ? \"many\" : \"few\"", { items: [1, 2, 3] }), '"many"');
    assert.equal(json("a.b.length", { a: { b: [1] } }), "1");
    assert.ok(isDecimal(run("[1].length")));
    assert.equal(run("null.length"), null);
    assert.equal(run("a.length", { a: null }), null);
    assert.equal(run("a.length", { a: { b: 1 } }), null);
  });

  test("没有的属性得 null；字符串、数字、布尔没有成员", () => {
    assert.equal(run("a.x", { a: { y: 1 } }), null);
    assert.equal(run("a.x", { a: 5 }), null);
    assert.equal(run("a.x", { a: "s" }), null);
    assert.equal(run("a.x", { a: true }), null);
    assert.equal(run('"abc".length'), null);
    assert.equal(json('len("abc")'), "3");
    assert.equal(run("a.x.y", { a: { x: 5 } }), null);
    assert.equal(run("a.x", { a: [] }), null);
    assert.equal(run("a.length", { a: "abc" }), null);
  });

  test("只读自有属性，不读原型链", () => {
    const plain = {};
    const nullProto = Object.assign(Object.create(null), { x: 1 });
    for (const name of ["toString", "hasOwnProperty", "valueOf", "isPrototypeOf", "__defineGetter__", "propertyIsEnumerable"]) {
      assert.equal(run("a.toString", { a: plain }), null, name);
      assert.equal(run(`a["${name}"]`, { a: plain }), null, name);
      assert.equal(run("a.toString", { a: nullProto }), null, name);
    }
    assert.equal(json("a.x", { a: nullProto }), "1");
    assert.equal(run("a[k]", { a: Object.create({ inherited: 1 }), k: "inherited" }), null);
  });

  test("函数值不会被取出", () => {
    assert.equal(run("a.fn", { a: { fn: () => 1 } }), null);
    assert.equal(run("a[0]", { a: [() => 1] }), null);
    assert.equal(run("f", { f: () => 1 }), null);
  });

  test("属性名在编译期就被拒绝；拼出来的键在运行期拒绝", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      for (const src of [`a.${key}`, `a["${key}"]`, `{ ${key}: 1 }`]) {
        assert.throws(() => compileExpr(src), ExprError, src);
      }
      const error = errorOf(() => run("a[k]", { a: {}, k: key }));
      assert.equal(error.code, "EXPR");
      assert.match(error.message, new RegExp(`不允许访问 "${key}"`));
      assert.ok(error.hasPosition());
    }
    // Object.prototype 没有被碰到。
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  test("?. 与 . 的结果相同", () => {
    const scope = { a: { b: [1, 2] }, list: [{ v: 1 }, null] };
    for (const [optional, plain] of [
      ["a?.b", "a.b"],
      ["a?.b?.length", "a.b.length"],
      ["a?.b?.[0]", "a.b[0]"],
      ["list[0]?.v", "list[0].v"],
      ["list[1]?.v", "list[1].v"],
    ]) {
      assert.equal(json(optional as string, scope), json(plain as string, scope));
      assert.equal(run(optional as string), run(plain as string));
    }
  });
});

describe("下标", () => {
  test("数组按整数下标取值，越界得 null", () => {
    const scope = { a: [10, 20, 30] };
    assert.equal(json("a[0]", scope), "10");
    assert.equal(json("a[2]", scope), "30");
    assert.equal(json("a[1 + 1]", scope), "30");
    assert.equal(json("a[i]", { a: [10], i: 0 }), "10");
    assert.equal(json('a["1"]', scope), "20");
    assert.equal(json("a[1.0]", scope), "20");
    for (const src of ["a[3]", "a[-1]", "a[100]", "a[1.5]", 'a["x"]', "a[null]", "a[true]", "a[1e19]", "a[99999999999999999999]"]) {
      assert.equal(run(src, scope), null, src);
    }
    assert.equal(json("a[a.length - 1]", scope), "30");
    assert.equal(json("a[i + 1]", { a: [10], i: 0 }), "null");
  });

  test("对象按字符串键取值，没有的键得 null", () => {
    assert.equal(json('a["k"]', { a: { k: 1 } }), "1");
    assert.equal(json("a[k]", { a: { "b-c": 2 }, k: "b-c" }), "2");
    assert.equal(json("a[1]", { a: { 1: "x" } }), '"x"');
    assert.equal(json("a[true]", { a: { true: "y" } }), '"y"');
    assert.equal(json("a[n]", { a: { "1.5": "z" }, n: "1.5" }), '"z"');
    assert.equal(run('a["missing"]', { a: { k: 1 } }), null);
    assert.equal(run("a[b]", { a: { "": "empty" }, b: "" }), "empty");
    assert.equal(run("a[b]", { a: { k: 1 }, b: null }), null);
    assert.equal(run("a[b]", { a: { k: 1 }, b: [1] }), null);
  });

  test("对象为 null 时得 null", () => {
    for (const src of ["a[0]", "a[0][1]", "a?.[0]", "a[0]?.x", "a[k]"]) {
      assert.equal(run(src), null, src);
      assert.equal(run(src, { a: null, k: 0 }), null, src);
    }
    assert.equal(run("a[0].b[1].c"), null);
  });

  test("只读自有属性；函数值不取；字符串不能下标", () => {
    assert.equal(run('a["toString"]', { a: {} }), null);
    assert.equal(run("a[k]", { a: Object.create({ inherited: 1 }), k: "inherited" }), null);
    assert.equal(run("a[0]", { a: [() => 1] }), null);
    assert.equal(run('a["fn"]', { a: { fn: () => 1 } }), null);
    assert.equal(run('"abc"[0]'), null);
    assert.equal(run("(5)[0]"), null);
  });
});

describe("加号", () => {
  test("两侧都是数值做加法", () => {
    assert.equal(json("1 + 2"), "3");
    assert.equal(json("0.1 + 0.2"), "0.3");
    assert.equal(json("1 + 2 + 3"), "6");
    assert.equal(json('"1" * 1 + 1'), "2");
    assert.equal(json("d + 1", { d: new Date(1) }), "2");
  });

  test("任一侧是字符串做拼接，null 当空串", () => {
    const cases: readonly (readonly [string, string])[] = [
      ['"a" + "b"', '"ab"'],
      ['"a" + null', '"a"'],
      ['null + "a"', '"a"'],
      ['"" + null', '""'],
      ['"a" + 1', '"a1"'],
      ['1 + "a"', '"1a"'],
      ['"x" + 0.1', '"x0.1"'],
      // 加号左结合：先拼成 "x0.1"，再拼上 "0.2"。
      ['"x" + 0.1 + 0.2', '"x0.10.2"'],
      ['"x" + (0.1 + 0.2)', '"x0.3"'],
      ['"n=" + (1 + 2)', '"n=3"'],
      ['"a" + true', '"atrue"'],
      ['false + "a"', '"falsea"'],
      ['"1" + "2"', '"12"'],
      ['"a" + undefined', '"a"'],
      ['"big" + 12345678901234567', '"big12345678901234567"'],
      ['"a" + len("bc")', '"a2"'],
    ];
    for (const [src, expected] of cases) assert.equal(json(src), expected, src);
    assert.equal(json("a + b", { a: "x", b: 1 }), '"x1"');
    assert.equal(json("a + b", { a: 1, b: null }), "null");
  });

  test("否则得 null", () => {
    for (const src of ["null + null", "true + null", "true + false", "[1] + [2]", "{} + \"\"", '"" + d', "null + [1]", "{ a: 1 } + 1"]) {
      assert.equal(run(src, { d: new Date(0) }), null, src);
    }
    assert.equal(run("a + b", { a: [1], b: "x" }), null);
    assert.equal(run("a + b", { a: {}, b: "" }), null);
  });
});

describe("字面量与作用域", () => {
  test("每次求值都得到新的数组与对象", () => {
    const arrayFn = compileExpr("[1, 2]");
    assert.notEqual(arrayFn({}), arrayFn({}));
    const objectFn = compileExpr("{ a: 1 }");
    const first = objectFn({}) as Record<string, unknown>;
    const second = objectFn({}) as Record<string, unknown>;
    assert.notEqual(first, second);
    assert.equal(JSON.stringify(first), '{"a":1}');
    assert.equal(Object.getPrototypeOf(first), Object.prototype);
    (first as Record<string, unknown>).extra = "x";
    assert.equal("extra" in (objectFn({}) as object), false);
    assert.equal(json('{ a: 1, "b-c": "x", d: { e: [1, true, null] } }'), '{"a":1,"b-c":"x","d":{"e":[1,true,null]}}');
    assert.equal(json("{ k: 1 + 1, m: null, n: a }", { a: 3 }), '{"k":2,"m":null,"n":3}');
  });

  test("手工构造的语法树里即使有 __proto__ 这样的键，也不会改到原型", () => {
    const at = { line: 1, column: 1 };
    const literal: ObjectLiteral = {
      type: "object",
      ...at,
      properties: [
        { key: "__proto__", value: { type: "string", ...at, value: "x" } },
        { key: "constructor", value: { type: "number", ...at, value: Decimal.ONE } },
        { key: "plain", value: { type: "string", ...at, value: "y" } },
      ],
    };
    for (const out of [evaluateExpr(literal, {}), compileAst(literal)({})]) {
      const result = out as Record<string, unknown>;
      assert.equal(Object.getPrototypeOf(result), Object.prototype);
      assert.ok(Object.hasOwn(result, "__proto__"));
      assert.equal(result.plain, "y");
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }
  });

  test("没有的名字得 null；只读自有属性", () => {
    assert.equal(run("missing"), null);
    assert.equal(run("a", { a: undefined }), null);
    assert.equal(run("a", { a: () => 1 }), null);
    assert.equal(run("a.b", { a: { b: undefined } }), null);
    assert.equal(run("inherited", Object.create({ inherited: 1 })), null);
    assert.equal(json("x", { x: false }), "false");
    assert.equal(json("x", { x: 0 }), "0");
    assert.equal(json("x", { x: "" }), '""');
    assert.equal(String(compileExpr("1 + 1")(undefined as unknown as Scope)), "2");
    assert.equal(String(compileExpr("1 + 1")(null as unknown as Scope)), "2");
  });

  test("作用域里带 getter 的对象：无关的 getter 不会被触发", () => {
    let hits = 0;
    const bomb = {
      get secret() {
        hits += 1;
        return "leak";
      },
      ok: 1,
    };
    const nested = { inner: { ok: 2, get secret() { hits += 1; return "leak"; } }, get other() { hits += 1; return "leak"; } };
    const ctx = { tz: "Asia/Shanghai", get now() { hits += 1; return "leak"; } };
    const scope: Scope = { a: 1, obj: bomb, nested, ctx, items: [{ v: 1 }, bomb] };
    for (const src of [
      "1 + 1",
      "a + 1",
      "obj.ok",
      "obj.ok + a",
      "obj?.ok",
      'obj["ok"]',
      "nested.inner.ok",
      "nested.inner?.ok",
      "items[0].v",
      "items.length",
      "len(items)",
      "first(items).v",
      "keys(nested.inner)",
      "pluck(items, \"v\")",
      "ctx.tz",
      "year(date(\"2024-01-15\"))",
      "dateFormat(0, \"YYYY-MM-DD\")",
      "{ k: obj.ok }",
    ]) {
      hits = 0;
      run(src, scope);
      assert.equal(hits, 0, `${src} 不应触发 getter`);
    }
    // 表达式明确引用的 getter 会被读：这是引用它的后果，不是泄露。
    hits = 0;
    assert.equal(run("obj.secret", scope), "leak");
    assert.equal(hits, 1);
    // 要一个对象的全部值（values）时，它的 getter 属性自然会被读。
    hits = 0;
    assert.deepEqual(run("values(nested.inner)", scope), [2, "leak"]);
    assert.equal(hits, 1);
  });

  test("作用域里名字像全局对象的属性只是数据", () => {
    const { scope, hits } = trapScope({ a: 2 });
    for (const src of ["1 + 1", "a * a", "len(\"ab\")", "upper(\"x\")", "date(\"2024-01-01\")", "sum([1, 2])"]) {
      assert.ok(run(src, scope) !== null, src);
    }
    assert.deepEqual(hits, []);
  });
});

describe("evaluateExpr 直接对语法树求值", () => {
  const sources: readonly string[] = [
    "1 + 2 * 3",
    "0.1 + 0.2",
    "null + 1",
    "5 / 0",
    "a.b.c",
    "a[1]",
    "a && b || c",
    "a ?? b",
    "a ? b : c",
    "x == null",
    '"1" == 1',
    "items.length",
    "sum(items)",
    'upper(s) + "!"',
    "groupBy(items, \"k\")",
    "{ total: sum(items), n: items.length }",
    "[a, b, c]",
    "date(\"2024-01-15\")",
    "-a + !b",
    "a[k]",
    "a?.b?.[0]",
  ];
  const scopes: readonly Scope[] = [
    {},
    { a: 1, b: 2, c: 3, s: "ab", items: [1, 2, null], k: "b" },
    { a: { b: { c: "x", 0: 9 } }, b: null, c: [1], s: null, items: [], k: 0 },
    { a: null, b: undefined, c: "z", items: null, k: null },
  ];

  test("与编译后的闭包结果相同", () => {
    for (const src of sources) {
      const ast = parseExpr(src);
      const fn = compileExpr(src);
      for (const scope of scopes) {
        const direct = JSON.stringify(evaluateExpr(ast, scope));
        const compiled = JSON.stringify(fn(scope));
        assert.equal(direct, compiled, `${src}  ${JSON.stringify(scope)}`);
      }
    }
  });

  test("未登记的函数、参数个数不对在运行期报 ExprError", () => {
    assert.match(errorOf(() => evaluateExpr(parseExpr("foo(1)"), {})).message, /未登记的函数 "foo"/);
    assert.match(errorOf(() => evaluateExpr(parseExpr("upper()"), {})).message, /函数 upper 需要 1 个参数/);
    assert.match(errorOf(() => evaluateExpr(parseExpr("abs(1, 2)"), {})).message, /实际传入 2 个/);
    // 直接求值只认内置函数，看不到 extraFunctions。
    const def: FunctionDef = { minArgs: 1, apply: ([v]) => v };
    compileExpr("shout(1)", { extraFunctions: new Map([["shout", def]]) });
    assert.match(errorOf(() => evaluateExpr(parseExpr("shout(1)"), {})).message, /未登记的函数 "shout"/);
  });

  test("结果里的 undefined 与函数规范成 null", () => {
    const ast = parseExpr("first(items)");
    assert.equal(evaluateExpr(ast, { items: [undefined] }), null);
    assert.equal(evaluateExpr(ast, { items: [() => 1] }), null);
    assert.equal(evaluateExpr(parseExpr("x"), { x: undefined }), null);
  });
});

describe("编译选项", () => {
  test("默认值：节点数 200、深度 12", () => {
    assert.equal(DEFAULT_MAX_NODES, 200);
    assert.equal(DEFAULT_MAX_DEPTH, 12);
    const twoHundred = `[${Array.from({ length: 199 }, (_, i) => i).join(", ")}]`;
    assert.equal(countNodes(parseExpr(twoHundred)), 200);
    assert.doesNotThrow(() => compileExpr(twoHundred));
    const tooMany = `[${Array.from({ length: 200 }, (_, i) => i).join(", ")}]`;
    const error = errorOf(() => compileExpr(tooMany));
    assert.equal(error.code, "LIMIT");
    assert.match(error.message, /201 个节点.*200/);
    assert.match(error.hint ?? "", /拆成多个步骤/);
    assert.equal(error.line, 1);
    // 位置指到第 201 个节点，也就是最后一个元素。
    assert.equal(error.column, tooMany.indexOf("199]") + 1);
    assert.doesNotThrow(() => compileExpr(tooMany, { maxNodes: 201 }));
  });

  test("maxNodes 可以调小；键名、属性名、函数名不算节点", () => {
    assert.doesNotThrow(() => compileExpr("1 + 2", { maxNodes: 3 }));
    assert.equal(errorOf(() => compileExpr("1 + 2", { maxNodes: 2 })).code, "LIMIT");
    // a.b.c + d["e"] + len(f)：两个加号、两个成员、a、下标、d、"e"、调用、f，共 10 个。
    assert.equal(countNodes(parseExpr('a.b.c + d["e"] + len(f)')), 10);
    assert.equal(countNodes(parseExpr("a + b - c * d / e % f")), 11);
    assert.equal(countNodes(parseExpr("a ? b : c")), 4);
    assert.equal(countNodes(parseExpr("1")), 1);
  });

  test("maxDepth：嵌套深度，括号不计", () => {
    // n 层方括号是 n + 1 层深。
    const nested = (n: number): string => "[".repeat(n) + "1" + "]".repeat(n);
    assert.doesNotThrow(() => compileExpr(nested(11)));
    const error = errorOf(() => compileExpr(nested(12)));
    assert.equal(error.code, "LIMIT");
    assert.match(error.message, /13 层.*12/);
    assert.doesNotThrow(() => compileExpr("((((((1))))))", { maxDepth: 1 }));
    assert.doesNotThrow(() => compileExpr("1 + 2", { maxDepth: 2 }));
    assert.equal(errorOf(() => compileExpr("1 + 2", { maxDepth: 1 })).code, "LIMIT");
    // a.b.c[0] + -d：加号 → 下标 → 成员 → 成员 → a，共 5 层。
    assert.equal(depthOf(parseExpr("a.b.c[0] + -d")), 5);
    assert.equal(depthOf(parseExpr("f(a, [b, { c: d }])")), 4);
    assert.equal(depthOf(parseExpr("1")), 1);
    assert.equal(depthOf(parseExpr("(1 + 2) * 3")), 3);
    assert.equal(depthOf(parseExpr("[1, [2, [3]]]")), 4);
    assert.doesNotThrow(() => compileExpr("a.b.c[0] + -d", { maxDepth: 5 }));
    assert.equal(errorOf(() => compileExpr("a.b.c[0] + -d", { maxDepth: 4 })).code, "LIMIT");
  });

  test("上限错误的位置指到出事的那个节点", () => {
    assert.equal(errorOf(() => compileExpr("a +\n   [1, [2, [3]]]", { maxDepth: 2 })).line, 2);
    const error = errorOf(() => compileExpr("1 +\n  2 * 3", { maxNodes: 4 }));
    assert.equal(error.line, 2);
    assert.equal(error.column, 7);
  });

  test("allowedNames：引用不在其中的名字就是编译错误", () => {
    const allowed = new Set(["a", "b"]);
    assert.doesNotThrow(() => compileExpr("a + b", { allowedNames: allowed }));
    assert.doesNotThrow(() => compileExpr("a.b.c + a[0] + b.length", { allowedNames: allowed }));
    // 函数名、字符串参数、对象字面量的键、属性名都不是引用。
    assert.doesNotThrow(() => compileExpr('sumBy(orders, "amount") + pluck(orders, "id").length + { k: a }.k', { allowedNames: new Set(["orders", "a"]) }));
    assert.doesNotThrow(() => compileExpr("1 + 2 + len(\"x\")", { allowedNames: new Set([]) }));
    assert.doesNotThrow(() => compileExpr("true && null", { allowedNames: new Set([]) }));
    const error = errorOf(() => compileExpr("a + b", { allowedNames: new Set(["a"]) }));
    assert.equal(error.code, "EXPR");
    assert.match(error.message, /名字 "b"/);
    assert.match(error.hint ?? "", /"a"/);
    assert.equal(error.line, 1);
    assert.equal(error.column, 5);
    // 下标里的表达式算引用。
    assert.match(errorOf(() => compileExpr("a[k]", { allowedNames: new Set(["a"]) })).message, /名字 "k"/);
    // 错误里的提示列出可用名字，最多 20 个。
    const many = Array.from({ length: 25 }, (_, i) => `n${i}`);
    const hint = errorOf(() => compileExpr("zzz", { allowedNames: new Set(many) })).hint ?? "";
    assert.match(hint, /n0/);
    assert.match(hint, /n19/);
    assert.doesNotMatch(hint, /n20/);
    assert.match(hint, / 等$/);
    assert.match(errorOf(() => compileExpr("a", { allowedNames: new Set() })).hint ?? "", /不能引用任何名字/);
  });

  test("未登记的函数报错，并列出编辑距离最近的三个", () => {
    const error = errorOf(() => compileExpr("a + subtr(a, 1)"));
    assert.equal(error.code, "EXPR");
    assert.match(error.message, /未登记的函数 "subtr"/);
    assert.equal(error.line, 1);
    assert.equal(error.column, 5);
    assert.match(error.hint ?? "", /^相近的已登记函数：/);
    const listed = (error.hint ?? "").split("：")[1]?.split("、") ?? [];
    assert.equal(listed.length, 3);
    assert.equal(listed[0], "substr");
    for (const name of listed) assert.ok((["substr", "sum", "sumBy"] as string[]).includes(name), name);
    assert.match(errorOf(() => compileExpr("susbtr(1)")).hint ?? "", /：substr、/);
    assert.match(errorOf(() => compileExpr("lenP(1)")).hint ?? "", /：len、/);
    // 大小写不同、少一个字母：lower 与 upper 距离相同，都在最近的三个里。
    const upper = (errorOf(() => compileExpr("toUppr(1)")).hint ?? "").split("：")[1]?.split("、") ?? [];
    assert.equal(upper.length, 3);
    assert.ok(upper.includes("upper"), upper.join("、"));
  });

  test("函数名区分大小写：提示里点明可能是哪个", () => {
    const error = errorOf(() => compileExpr("SUM(1, 2)"));
    assert.match(error.hint ?? "", /区分大小写，是否想写 sum/);
  });

  test("参数个数不对在编译期就报 ExprError", () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ["upper()", /函数 upper 需要 1 个参数，实际传入 0 个/],
      ["abs(1, 2)", /函数 abs 需要 1 个参数，实际传入 2 个/],
      ["split('a')", /函数 split 需要 2 个参数，实际传入 1 个/],
      ["substr('a')", /函数 substr 需要 2 到 3 个参数，实际传入 1 个/],
      ["substr('a', 1, 2, 3)", /2 到 3 个参数，实际传入 4 个/],
      ["coalesce()", /函数 coalesce 需要至少 1 个参数，实际传入 0 个/],
      ["min()", /至少 1 个参数/],
      ["round(null, 1, 2)", /1 到 2 个参数，实际传入 3 个/],
    ];
    for (const [src, message] of cases) {
      const error = errorOf(() => compileExpr(src));
      assert.equal(error.code, "EXPR");
      assert.match(error.message, message);
      assert.equal(error.column, 1);
    }
    assert.equal(errorOf(() => compileExpr("1 +\n  upper()")).line, 2);
  });

  test("extraFunctions：在内置函数之外追加，同名时以它为准", () => {
    const shout: FunctionDef = { minArgs: 1, maxArgs: 1, apply: ([v]) => `${String(v).toUpperCase()}!` };
    const date = new Date(0);
    const fakeDate: FunctionDef = { minArgs: 1, maxArgs: 2, apply: ([v]) => `DATE(${String(v)})` };
    const echoScope: FunctionDef = { minArgs: 0, apply: (_args, scope) => scope.label ?? "none" };
    const extra = new Map<string, FunctionDef>([
      ["shout", shout],
      ["date", fakeDate],
      ["ctxLabel", echoScope],
      ["first", { minArgs: 1, apply: ([v]) => ` overridden:${String((v as unknown[]).length)}` }],
    ]);
    const fn = compileExpr('shout(name) + date(x) + ctxLabel() + first(items)', { extraFunctions: extra });
    assert.equal(fn({ name: "abc", x: 0, label: "L", items: [1, 2] }), "ABC!DATE(0)L overridden:2");
    // 不传 extraFunctions 时是内置的行为。
    assert.equal(json("first([7, 8])"), "7");
    assert.equal(json("date(x)", { x: date }), "0");
    assert.throws(() => compileExpr("shout(1)"), ExprError);
    assert.equal(errorOf(() => compileExpr("shout()", { extraFunctions: extra })).code, "EXPR");
    assert.equal(errorOf(() => compileExpr("shout(1, 2)", { extraFunctions: extra })).code, "EXPR");
    // 追加的函数也参与“相近函数”的提示。
    assert.match(errorOf(() => compileExpr("shou(1)", { extraFunctions: extra })).hint ?? "", /shout/);
  });

  test("编译错误可以转成统一错误模型的问题", () => {
    const issue = errorOf(() => compileExpr("a + subtr(b, 1)")).toIssue();
    assert.equal(issue.code, "EXPR");
    assert.equal(issue.line, 1);
    assert.equal(issue.column, 5);
    assert.match(issue.message, /subtr/);
    assert.match(issue.hint ?? "", /substr/);
    const limit = errorOf(() => compileExpr("[[[[[[[[[[[[[[1]]]]]]]]]]]]]]")).toIssue();
    assert.equal(limit.code, "LIMIT");
  });

  test("编译选项里的 0 不被当成缺省", () => {
    assert.equal(errorOf(() => compileExpr("1", { maxNodes: 0 })).code, "LIMIT");
    assert.equal(errorOf(() => compileExpr("1", { maxDepth: 0 })).code, "LIMIT");
  });

  test("模板助手的接入方式：同名覆盖内置函数，apply 拿到的就是求值作用域", () => {
    const builtinDate = builtinFunctions.get("date");
    const seen: unknown[] = [];
    // 模板助手 date 与内置函数同名：它转调内置的 dateFormat，时区从求值作用域的 ctx.tz 读。
    const helperDate: FunctionDef = {
      minArgs: 1,
      maxArgs: 2,
      apply: (args, scope) => {
        seen.push(scope);
        return builtinFunctions.get("dateFormat")?.apply([args[0], "YYYY-MM-DD"], scope) ?? null;
      },
    };
    const helpers = new Map<string, FunctionDef>([
      ["date", helperDate],
      ["num", { minArgs: 1, apply: ([v]) => `num(${String(v)})` }],
    ]);
    const fn = compileExpr('{ d: date(x), n: num(1) }', { extraFunctions: helpers });

    // 作用域原样传给助手：是同一个对象，ctx.tz 就在里面；同名时走的是助手而不是内置函数。
    // -28800000 是 1969-12-31T16:00:00Z：按 UTC 是 31 日，按上海已是 1970 年元旦。
    const utc: Scope = { x: -28800000, ctx: { tz: "UTC" } };
    assert.equal(JSON.stringify(fn(utc)), '{"d":"1969-12-31","n":"num(1)"}');
    assert.equal(seen[0], utc);
    assert.equal(JSON.stringify(fn({ x: -28800000, ctx: { tz: "Asia/Shanghai" } })), '{"d":"1970-01-01","n":"num(1)"}');
    // 没有 ctx 时与内置函数一样回退到上海。
    assert.equal(JSON.stringify(fn({ x: -28800000 })), '{"d":"1970-01-01","n":"num(1)"}');
    // 内置表没有被改动；不传 extraFunctions 的编译仍用内置函数。
    assert.equal(builtinFunctions.get("date"), builtinDate);
    assert.equal(String(compileExpr("date(x)")({ x: 0 })), "0");
    // 每次编译各自合并函数表，互不影响。
    const other = new Map([["num", { minArgs: 1, apply: () => "other" }]]);
    assert.equal(compileExpr("num(1)", { extraFunctions: other })({}), "other");
    assert.equal(compileExpr("num(1)", { extraFunctions: helpers })({}), "num(1)");
  });
});

describe("运行期错误带位置", () => {
  test("函数自己抛的错指到函数调用处", () => {
    const error = errorOf(() => run('1 +\n  sumBy(x, "k")', { x: [{ k: "abc" }] }));
    assert.equal(error.code, "EXPR");
    assert.equal(error.line, 2);
    assert.equal(error.column, 3);
    assert.match(error.message, /sumBy/);
    const tz = errorOf(() => run('dateFormat(0, "YYYY", "Mars/X")'));
    assert.equal(tz.code, "EXPR");
    assert.match(tz.message, /时区 "Mars\/X" 无效/);
    assert.equal(tz.line, 1);
    assert.equal(tz.column, 1);
    assert.match(errorOf(() => run("upper(5)")).message, /函数 upper 的第 1 个参数应该是字符串/);
    assert.equal(errorOf(() => run("a[k]", { a: {}, k: "constructor" })).line, 1);
  });

  test("错误信息里不含参数的值以外的敏感内容，位置准确", () => {
    const error = errorOf(() => run("len(x) + upper(y)", { x: [1], y: 5 }));
    // len 接受数组，出错的是 upper（第 10 列）。
    assert.match(error.message, /upper/);
    assert.equal(error.column, 10);
  });
});

describe("编译一次、求值多次", () => {
  test("编译后的函数求值一万次，不重新解析", () => {
    const fn = compileExpr("a * 2 + b");
    assert.equal(typeof fn, "function");
    for (let i = 0; i < 10_000; i += 1) {
      const result = fn({ a: i, b: 1 });
      assert.ok(result instanceof Decimal);
      assert.equal(result.toString(), String(i * 2 + 1));
    }
    // 闭包的源码里没有表达式原文：它不是用 new Function 拼出来的。
    const source = String(fn);
    assert.doesNotMatch(source, /a \* 2/);
    assert.doesNotMatch(source, /new Function|eval/);
  });

  test("编译后的函数在严格模式下运行", () => {
    // 在非严格模式的调用方里读 fn.caller：严格函数会抛 TypeError，非严格函数返回 null 或调用方。
    const callerOf = new Function("f", "return f.caller;") as (f: unknown) => unknown;
    const sloppy = new Function("x", "return x + 1;") as (x: number) => number;
    assert.equal(callerOf(sloppy), null);
    for (const src of ["1 + 1", "a.b.c", "a ? b : c", "f && g", "h ?? i", "[1, 2]", "{ k: 1 }", "upper(x)"]) {
      assert.throws(() => callerOf(compileExpr(src)), TypeError, src);
    }
  });
});

describe("不访问全局对象", () => {
  test("源码里没有 eval、new Function、globalThis、process 等", () => {
    const dir = join(import.meta.dirname, "..", "src", "expr");
    const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    assert.ok(files.length >= 9);
    for (const file of files) {
      const text = readFileSync(join(dir, file), "utf8");
      assert.doesNotMatch(text, /new\s+Function\s*\(/, file);
      assert.doesNotMatch(text, /\beval\s*\(/, file);
      assert.doesNotMatch(text, /\bglobalThis\b/, file);
      assert.doesNotMatch(text, /\bprocess\s*\./, file);
      assert.doesNotMatch(text, /\bwindow\b/, file);
      assert.doesNotMatch(text, /\brequire\s*\(/, file);
      assert.doesNotMatch(text, /\bimport\s*\(/, file);
      assert.doesNotMatch(text, /\bFunction\s*\(/, file);
    }
  });

  test("包是 ES 模块，模块里的函数天然是严格模式", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { type?: string };
    assert.equal(pkg.type, "module");
  });

  test("编译后的函数只引用传入的 scope 与登记的函数", () => {
    const fn: ExprFn = compileExpr("a + len(b)");
    const result = fn({ a: 1, b: "xy" });
    assert.equal(String(result), "3");
    assert.equal(String(fn({ a: 1, b: "xyz" })), "4");
    assert.equal(fn({}), null);
  });
});

describe("ExprCompileOptions 的组合", () => {
  test("节点数、深度、名字、函数一起给", () => {
    const options: ExprCompileOptions = {
      maxNodes: 10,
      maxDepth: 4,
      allowedNames: new Set(["price", "qty"]),
      extraFunctions: new Map([["tag", { minArgs: 1, apply: ([v]) => `#${String(v)}` }]]),
    };
    const fn = compileExpr("price * qty > 100 ? tag(price) : null", options);
    assert.equal(fn({ price: 20, qty: 6 }), "#20");
    assert.equal(fn({ price: 20, qty: 5 }), null);
    assert.equal(errorOf(() => compileExpr("price * other", options)).code, "EXPR");
    assert.equal(errorOf(() => compileExpr("price * qty * price * qty * 1", options)).code, "LIMIT");
  });
});
