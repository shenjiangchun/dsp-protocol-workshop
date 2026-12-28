import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Decimal } from "../src/expr/decimal.ts";
import { ExprError } from "../src/expr/errors.ts";
import { SafeString } from "../src/template/escape.ts";
import { escapeHtml, escapeMarkdown } from "../src/template/escape.ts";
import { formatDecimal, formatNumber, parseNumberPattern, plainText, toJsonPlain } from "../src/template/format.ts";

function pattern(text: string) {
  const spec = parseNumberPattern(text);
  assert.ok(spec !== null, `样式 ${text} 应该能被识别`);
  return spec;
}

function decimal(text: string): string {
  return formatDecimal(Decimal.from(text), pattern("#,##0.00"));
}

describe("输出格式化", () => {
  describe("数字样式", () => {
    test("解析样式", () => {
      assert.deepEqual(parseNumberPattern("#,##0"), { minInt: 1, group: 3, minFrac: 0, maxFrac: 0, percent: false });
      assert.deepEqual(parseNumberPattern("0.00"), { minInt: 1, group: 0, minFrac: 2, maxFrac: 2, percent: false });
      assert.deepEqual(parseNumberPattern("0.0%"), { minInt: 1, group: 0, minFrac: 1, maxFrac: 1, percent: true });
      assert.deepEqual(parseNumberPattern("#,##0.##"), { minInt: 1, group: 3, minFrac: 0, maxFrac: 2, percent: false });
      assert.deepEqual(parseNumberPattern("000"), { minInt: 3, group: 0, minFrac: 0, maxFrac: 0, percent: false });
      assert.deepEqual(parseNumberPattern("#.00"), { minInt: 0, group: 0, minFrac: 2, maxFrac: 2, percent: false });
    });

    test("不认识的样式", () => {
      for (const bad of ["", "%", "0.0.0", "0#", "#0.0#x", "abc", "#,0.1234567890123456789", "1,000"]) {
        assert.equal(parseNumberPattern(bad), null, `样式 "${bad}" 不应被识别`);
      }
    });

    test("千分位与补零", () => {
      assert.equal(formatNumber(1234567.891, "#,##0"), "1,234,568");
      assert.equal(formatNumber(1234567.891, "#,##0.00"), "1,234,567.89");
      assert.equal(formatNumber(0, "0.00"), "0.00");
      assert.equal(formatNumber(7, "000"), "007");
      assert.equal(formatNumber(-1234.5, "#,##0.0"), "-1,234.5");
      assert.equal(formatNumber(0.5, "#.##"), "0.5");
    });

    test("舍入是半偶的，与表达式一致", () => {
      assert.equal(formatNumber(2.5, "0"), "2");
      assert.equal(formatNumber(3.5, "0"), "4");
      assert.equal(formatNumber(0.125, "0.00"), "0.12");
      assert.equal(formatNumber(0.135, "0.00"), "0.14");
      assert.equal(formatNumber(-2.5, "0"), "-2");
    });

    test("百分比", () => {
      assert.equal(formatNumber(0.1234, "0.0%"), "12.3%");
      assert.equal(formatNumber(1, "0%"), "100%");
      assert.equal(formatNumber(0.005, "0.0%"), "0.5%");
      assert.equal(formatNumber(-0.25, "0.0%"), "-25.0%");
    });

    test("空值得空串；负数舍入到零不带负号", () => {
      assert.equal(formatNumber(null, "#,##0"), "");
      assert.equal(formatNumber(undefined, "#,##0"), "");
      assert.equal(formatNumber(-0.001, "#,##0"), "0");
    });

    test("接受 number、数值字符串、bigint、Decimal", () => {
      assert.equal(formatNumber(12, "#,##0.00"), "12.00");
      assert.equal(formatNumber("987654321", "#,##0"), "987,654,321");
      assert.equal(formatNumber(5n, "0.0"), "5.0");
      assert.equal(decimal("0.1"), "0.10");
    });

    test("十进制数不经双精度：0.1 + 0.2 的结果原样输出", () => {
      const sum = Decimal.add("0.1", "0.2");
      assert.equal(formatNumber(sum, "0.##########"), "0.3");
      assert.equal(formatNumber(Decimal.div("1", "3"), "0.0000"), "0.3333");
    });

    test("不是数值或样式不认识时抛 ExprError", () => {
      assert.throws(() => formatNumber("华东", "#,##0"), ExprError);
      assert.throws(() => formatNumber(true, "#,##0"), ExprError);
      assert.throws(() => formatNumber(1, "元"), ExprError);
      try {
        formatNumber(1, "元");
        assert.fail("应抛出");
      } catch (error) {
        assert.ok(error instanceof ExprError);
        assert.match(error.hint ?? "", /#,##0/);
      }
    });
  });

  describe("转义", () => {
    test("HTML 转义五个字符", () => {
      assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
    });

    test("Markdown 转义：有结构含义的标点加反斜杠", () => {
      assert.equal(escapeMarkdown("a*b_c#d"), "a\\*b\\_c\\#d");
      assert.equal(escapeMarkdown("|--[1](x){y}"), "\\|\\-\\-\\[1\\]\\(x\\)\\{y\\}");
    });

    test("Markdown 转义：换行换成空格，其余控制字符去掉", () => {
      assert.equal(escapeMarkdown("甲\r\n乙\t丙\u0000丁\u001b"), "甲 乙 丙丁");
    });

    test("Markdown 转义：尖括号与 & 写成实体，即使渲染器放行原始 HTML 也注入不进去", () => {
      assert.equal(escapeMarkdown("<img src=x onerror=alert(1)>"), "&lt;img src=x onerror=alert\\(1\\)&gt;");
      assert.equal(escapeMarkdown("&lt;script>"), "&amp;lt;script&gt;");
    });
  });

  describe("普通文本", () => {
    test("各类值的文本形态", () => {
      assert.equal(plainText(null), "");
      assert.equal(plainText(undefined), "");
      assert.equal(plainText(Decimal.from("12.50")), "12.5");
      assert.equal(plainText(2.5), "2.5");
      assert.equal(plainText(NaN), "");
      assert.equal(plainText(true), "true");
      assert.equal(plainText("文本"), "文本");
      assert.equal(plainText(new SafeString("<b>原样</b>")), "<b>原样</b>");
    });

    test("日期按给定的时区输出到秒", () => {
      const at = new Date("2026-12-26T00:30:45.000Z");
      assert.equal(plainText(at, "Asia/Shanghai"), "2026-12-26 08:30:45");
      assert.equal(plainText(at, "UTC"), "2026-12-26 00:30:45");
    });

    test("数组与对象是紧凑 JSON，十进制数转成 number 或字符串", () => {
      assert.equal(plainText([Decimal.from("1"), "a"]), '[1,"a"]');
      assert.equal(plainText({ k: Decimal.from("123456789012345678") }), '{"k":"123456789012345678"}');
    });
  });

  describe("输出 JSON 前的整理", () => {
    test("十进制数：有效数字不超过 15 位转 number，否则转字符串", () => {
      assert.deepEqual(toJsonPlain(Decimal.from("0.1")), 0.1);
      assert.equal(toJsonPlain(Decimal.from("123456789012345")), 123456789012345);
      assert.equal(toJsonPlain(Decimal.from("1234567890123456")), "1234567890123456");
    });

    test("嵌套结构逐层整理；undefined、函数、非有限数规范成 null", () => {
      assert.deepEqual(toJsonPlain({ a: [1, undefined, { b: () => 1, c: NaN, d: Infinity }] }), { a: [1, null, { b: null, c: null, d: null }] });
    });

    test("日期转 ISO 文本，bigint 转字符串，不转义的文本转字符串", () => {
      assert.deepEqual(toJsonPlain({ d: new Date("2026-01-02T03:04:05.000Z"), b: 3n, s: new SafeString("x") }), { d: "2026-01-02T03:04:05.000Z", b: "3", s: "x" });
    });

    test("有环时不死循环", () => {
      const ring: Record<string, unknown> = {};
      ring.self = ring;
      assert.deepEqual(toJsonPlain(ring), { self: "[循环引用]" });
    });
  });
});
