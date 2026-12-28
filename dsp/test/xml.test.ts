import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseXml, XmlError } from "../src/xml/index.ts";
import type { XmlElement, XmlNode } from "../src/xml/index.ts";

function at(el: XmlElement, index: number): XmlNode {
  const node = el.children[index];
  if (node === undefined) throw new Error(`没有第 ${index} 个子节点`);
  return node;
}

function elem(el: XmlElement, index: number): XmlElement {
  const node = at(el, index);
  if (node.type !== "element") throw new Error(`第 ${index} 个子节点不是元素`);
  return node;
}

function textAt(el: XmlElement, index: number): string {
  const node = at(el, index);
  if (node.type !== "text") throw new Error(`第 ${index} 个子节点不是文本`);
  return node.value;
}

/** 元素的起始位置（行列）。 */
function where(el: XmlElement): { line: number; col: number } {
  return { line: el.line, col: el.col };
}

/** 去掉行列信息后的结构，用于只关心内容时的比较。 */
function shape(el: XmlElement): unknown {
  return {
    type: "element",
    name: el.name,
    attrs: el.attrs,
    children: el.children.map((c) => (c.type === "element" ? shape(c) : c)),
  };
}

/** 根元素只有一个文本子节点时，返回它的值。 */
function soleText(src: string): string {
  const root = parseXml(src);
  assert.equal(root.children.length, 1, JSON.stringify(src));
  return textAt(root, 0);
}

/** 根元素没有内容时，返回它的属性。 */
function soleAttrs(src: string): Record<string, string> {
  const root = parseXml(src);
  assert.deepEqual(root.children, [], JSON.stringify(src));
  return root.attrs;
}

describe("基本结构", () => {
  it("最简单的元素：自闭合与成对标签等价", () => {
    const expected: XmlElement = { type: "element", name: "a", attrs: {}, children: [], line: 1, col: 1 };
    assert.deepEqual(parseXml("<a/>"), expected);
    assert.deepEqual(parseXml("<a></a>"), expected);
    assert.deepEqual(parseXml("<a />"), expected);
    assert.deepEqual(parseXml("<a\t\n/>"), expected);
    assert.deepEqual(parseXml("<a></a >"), expected);
    assert.deepEqual(parseXml("<a></a\n>"), expected);
  });

  it("嵌套元素保持文档顺序，文本与元素交错", () => {
    const src = "<root>序言<x>1</x>间隔<y a=\"2\"/>尾声<z/></root>";
    const root = parseXml(src);
    assert.equal(root.type, "element");
    assert.equal(root.name, "root");
    assert.deepEqual(root.attrs, {});
    const kinds = root.children.map((c) => (c.type === "element" ? `<${c.name}>` : c.value));
    assert.deepEqual(kinds, ["序言", "<x>", "间隔", "<y>", "尾声", "<z>"]);
    assert.deepEqual(elem(root, 1).children, [{ type: "text", value: "1", cdata: false }]);
    assert.deepEqual(elem(root, 3), {
      type: "element",
      name: "y",
      attrs: { a: "2" },
      children: [],
      line: 1,
      col: src.indexOf("<y") + 1,
    });
    assert.deepEqual(elem(root, 5).children, []);
  });

  it("只返回根元素，声明、注释与根外的空白都不进树", () => {
    const root = parseXml(`<?xml version="1.0"?>\n<!-- 头 -->\n<a/>\n<!-- 尾 -->\n  `);
    assert.deepEqual(shape(root), shape(parseXml("<a/>")));
    assert.deepEqual(where(root), { line: 3, col: 1 });
  });
});

describe("属性", () => {
  it("双引号、单引号、等号两侧的空白、多个属性", () => {
    assert.deepEqual(soleAttrs(`<a x="1" y='2' z = "3"   w\t=\n'4'/>`), { x: "1", y: "2", z: "3", w: "4" });
  });

  it("另一种引号可以原样出现在值里，反斜杠没有转义含义", () => {
    assert.deepEqual(soleAttrs(`<a q="it's" r='say "hi"' s="both ' and &quot;" b="a\\b"/>`), {
      q: "it's",
      r: 'say "hi"',
      s: `both ' and "`,
      b: "a\\b",
    });
  });

  it("值里的实体与字符引用被解码", () => {
    assert.deepEqual(soleAttrs(`<a e="&amp;&lt;&gt;&quot;&apos;&#20013;&#x6587;&#x1F600;"/>`), {
      e: `&<>"'中文😀`,
    });
    assert.deepEqual(soleAttrs(`<a e="&#34;&#39;"/>`), { e: `"'` });
  });

  it("值首尾的空格保留，不修剪", () => {
    assert.deepEqual(soleAttrs(`<a b="  x  "/>`), { b: "  x  " });
    assert.deepEqual(soleAttrs(`<a b=" "/>`), { b: " " });
    assert.deepEqual(soleAttrs(`<a b=""/>`), { b: "" });
  });

  it("值里的制表符、换行、回车按 XML 规范归一化为空格；字符引用写出的保持原样", () => {
    assert.deepEqual(soleAttrs("<a b=\"x\ny\tz\"/>"), { b: "x y z" });
    assert.deepEqual(soleAttrs("<a b=\"x\r\ny\rz\"/>"), { b: "x y z" });
    assert.deepEqual(soleAttrs("<a b=\"x&#10;y&#9;z&#13;w\"/>"), { b: "x\ny\tz\rw" });
  });

  it("属性名上的命名空间前缀原样保留，xmlns 也只是普通属性", () => {
    assert.deepEqual(soleAttrs(`<a xmlns="u" xmlns:x="v" x:lang="zh" a:b:c="1"/>`), {
      xmlns: "u",
      "xmlns:x": "v",
      "x:lang": "zh",
      "a:b:c": "1",
    });
  });

  it("名称可以含连字符、句点、数字，也可以是非 ASCII 字母", () => {
    assert.equal(parseXml("<a-b.c1/>").name, "a-b.c1");
    assert.equal(parseXml("<_x.y-2/>").name, "_x.y-2");
    assert.deepEqual(parseXml(`<数据 类型="1" 数据-1="汉"/>`).attrs, { 类型: "1", "数据-1": "汉" });
  });

  it("__proto__ 作为属性名时也是普通的自有属性", () => {
    const { attrs } = parseXml(`<a __proto__="x" constructor="y"/>`);
    assert.equal(Object.getPrototypeOf(attrs), Object.prototype);
    assert.ok(Object.hasOwn(attrs, "__proto__"));
    assert.ok(Object.hasOwn(attrs, "constructor"));
    assert.deepEqual(attrs, Object.fromEntries([["__proto__", "x"], ["constructor", "y"]]));
  });
});

describe("文本与 CDATA", () => {
  it("文本的空白原样保留，不折叠、不修剪", () => {
    assert.equal(soleText("<a>  x  \n\t </a>"), "  x  \n\t ");
    assert.equal(soleText("<a>a \n  b      c</a>"), "a \n  b      c");
  });

  it("换行符不做归一化：CRLF 与 CR 原样保留", () => {
    assert.equal(soleText("<a>x\r\ny\rz</a>"), "x\r\ny\rz");
  });

  it("元素之间的缩进空白也是文本节点", () => {
    const root = parseXml("<a>\n  <b/>\n</a>");
    assert.deepEqual(root.children, [
      { type: "text", value: "\n  ", cdata: false },
      { type: "element", name: "b", attrs: {}, children: [], line: 2, col: 3 },
      { type: "text", value: "\n", cdata: false },
    ]);
  });

  it("CDATA 内容原样保留并标记 cdata，其中的 < & 引号不作解析", () => {
    assert.deepEqual(parseXml(`<a><![CDATA[<b> & "x" 'y' &#65; <!-- -->]]></a>`).children, [
      { type: "text", value: `<b> & "x" 'y' &#65; <!-- -->`, cdata: true },
    ]);
    assert.deepEqual(parseXml("<a><![CDATA[]]]]></a>").children, [{ type: "text", value: "]]", cdata: true }]);
    assert.deepEqual(parseXml("<a><![CDATA[\n  多行\n]]></a>").children, [
      { type: "text", value: "\n  多行\n", cdata: true },
    ]);
    assert.deepEqual(parseXml("<a>&lt;![CDATA[看起来像 CDATA</a>").children, [
      { type: "text", value: "<![CDATA[看起来像 CDATA", cdata: false },
    ]);
  });

  it("相邻的文本节点不合并", () => {
    const root = parseXml("<a>1<![CDATA[2]]>3<!-- 分隔 -->4&amp;5</a>");
    assert.deepEqual(root.children, [
      { type: "text", value: "1", cdata: false },
      { type: "text", value: "2", cdata: true },
      { type: "text", value: "3", cdata: false },
      { type: "text", value: "4&5", cdata: false },
    ]);
    assert.deepEqual(parseXml("<a><![CDATA[x]]><![CDATA[y]]></a>").children, [
      { type: "text", value: "x", cdata: true },
      { type: "text", value: "y", cdata: true },
    ]);
    assert.deepEqual(parseXml("<a><![CDATA[]]>x</a>").children, [
      { type: "text", value: "", cdata: true },
      { type: "text", value: "x", cdata: false },
    ]);
  });

  it("实体引用夹在文本中间时仍是一个文本节点", () => {
    assert.equal(soleText("<a>a&amp;b&lt;c&gt;d</a>"), "a&b<c>d");
  });
});

describe("实体与字符引用", () => {
  it("五个预定义实体", () => {
    assert.equal(soleText("<a>&amp;&lt;&gt;&quot;&apos;</a>"), `&<>"'`);
  });

  it("十进制与十六进制字符引用，包括超出 BMP 的码点", () => {
    assert.equal(soleText("<a>&#65;&#065;&#x41;&#x0041;</a>"), "AAAA");
    assert.equal(soleText("<a>&#20013;&#x4E2D;&#x4e2d;</a>"), "中中中");
    assert.equal(soleText("<a>&#128512;&#x1F600;</a>"), "😀😀");
    assert.equal(soleText("<a>&#xFFFD;&#x10FFFF;</a>"), "\uFFFD\u{10FFFF}");
  });

  it("字符引用可以表示制表符、换行、回车", () => {
    assert.equal(soleText("<a>&#9;&#10;&#13;</a>"), "\t\n\r");
  });

  it("实体名区分大小写", () => {
    assert.equal(soleText("<a>&lt;</a>"), "<");
    assert.throws(() => parseXml("<a>&LT;</a>"), XmlError);
  });
});

describe("注释与 XML 声明", () => {
  it("注释在根元素之前、之内、之后都被跳过", () => {
    const root = parseXml("<!-- 前 -->\n<a>1<!-- 中\n多行 -->2</a>\n<!-- 后 -->");
    assert.deepEqual(root.children, [
      { type: "text", value: "1", cdata: false },
      { type: "text", value: "2", cdata: false },
    ]);
  });

  it("注释里可以出现 < > & ]]> 以及形似 CDATA 的文字", () => {
    assert.deepEqual(parseXml("<a><!-- <b> &amp; ]]> \" <![CDATA[ -->x</a>").children, [
      { type: "text", value: "x", cdata: false },
    ]);
    assert.deepEqual(shape(parseXml("<!--<![CDATA[ ]]>--><a/>")), shape(parseXml("<a/>")));
  });

  it("文件开头的 XML 声明被跳过，各种合法写法都接受", () => {
    const base = parseXml("<a/>");
    const declarations = [
      `<?xml version="1.0"?>`,
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
      `<?xml version="1.0" standalone="no"?>`,
      `<?xml version='1.0' encoding='utf-8'?>`,
      `<?xml version="1.0" ?>`,
      `<?xml version="1.0"\tencoding="gb2312"?>`,
      `<?xml version="1.1"?>`,
    ];
    for (const declaration of declarations) {
      assert.deepEqual(shape(parseXml(`${declaration}<a/>`)), shape(base), declaration);
      assert.deepEqual(shape(parseXml(`\uFEFF${declaration}<a/>`)), shape(base), declaration);
    }
    // 声明本身占用的列数如实计入：声明的 21 个字符之后才是 <a/>。
    assert.deepEqual(where(parseXml(`<?xml version="1.0"?><a/>`)), { line: 1, col: 22 });
  });

  it("开头的 BOM 被跳过且不占列，其后的空白照常计算行列", () => {
    assert.deepEqual(where(parseXml("\uFEFF<a/>")), { line: 1, col: 1 });
    assert.deepEqual(where(parseXml("\uFEFF\n<a/>")), { line: 2, col: 1 });
  });
});

describe("命名空间前缀", () => {
  it("元素名与属性名上的前缀原样保留，不做解析", () => {
    const root = parseXml(
      `<x:root xmlns:x="http://example/x" x:a="1" b="2"><x:child x:k="v"/><y:child/><child/></x:root>`,
    );
    assert.equal(root.name, "x:root");
    assert.deepEqual(root.attrs, { "xmlns:x": "http://example/x", "x:a": "1", b: "2" });
    assert.deepEqual(
      root.children.map((c) => (c.type === "element" ? c.name : c.type)),
      ["x:child", "y:child", "child"],
    );
    assert.deepEqual(elem(root, 0).attrs, { "x:k": "v" });
  });

  it("冒号可以出现在名称的开头与中间", () => {
    assert.equal(parseXml("<:a/>").name, ":a");
    assert.equal(parseXml("<a:b:c/>").name, "a:b:c");
  });
});
