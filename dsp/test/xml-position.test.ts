import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_MAX_BYTES, parseXml, XmlError } from "../src/xml/index.ts";
import type { XmlElement } from "../src/xml/index.ts";

/** 期望的错误位置：[行, 列]；偏移用 marker 在源串中的位置独立推导。 */
function rejects(src: string, line: number, col: number, marker: string, message?: RegExp): XmlError {
  const offset = src.indexOf(marker);
  assert.ok(offset >= 0, `标记 ${JSON.stringify(marker)} 不在源串中`);
  let caught: unknown;
  try {
    parseXml(src);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof XmlError, `${JSON.stringify(src)}：应当抛出 XmlError，实际为 ${String(caught)}`);
  const err = caught;
  assert.deepEqual({ line: err.line, col: err.col, offset: err.offset }, { line, col, offset }, err.message);
  if (message !== undefined) assert.match(err.message, message);
  // offset 可以直接拿来切出出错的位置。
  assert.equal(src.slice(offset, offset + marker.length), marker);
  return err;
}

function where(el: XmlElement): { line: number; col: number } {
  return { line: el.line, col: el.col };
}

describe("行列计算", () => {
  it("LF 换行：行列从 1 开始", () => {
    const src = `<root>
  <item a="1">
    <bad></ohno>
  </item>
</root>`;
    rejects(src, 3, 10, "</ohno>", /不匹配/);
    assert.deepEqual(where(parseXml(src.replace("</ohno>", "</bad>")).children[1] as XmlElement), { line: 2, col: 3 });
  });

  it("CRLF 算一个换行", () => {
    const src = '<root>\r\n  <item a="1">\r\n    <bad></ohno>\r\n  </item>\r\n</root>';
    rejects(src, 3, 10, "</ohno>", /不匹配/);
    rejects("<a>\r\n</b>", 2, 1, "</b>", /不匹配/);
    const crlf = parseXml("<root>\r\n  <item/>\r\n</root>");
    assert.deepEqual(where(crlf.children[1] as XmlElement), { line: 2, col: 3 });
  });

  it("单独的 CR 也算一个换行", () => {
    rejects("<a>\r  <b></c>", 2, 6, "</c>", /不匹配/);
    const cr = parseXml("<root>\r\t<item/>\r</root>");
    // 第 0 个子节点是 "\r\t" 这段文本，<item/> 在下标 1。
    assert.deepEqual(where(cr.children[1] as XmlElement), { line: 2, col: 2 });
  });

  it("一个汉字算一列", () => {
    const src = "<配置 名称=\"值\">\n<项目>中文内容</项目 错误=\"1\">\n</配置>";
    rejects(src, 2, 14, "错误", /结束标签.*不允许出现属性/);
    const root = parseXml("<根>\n  <子 项=\"1\"/>\n\t<孙/>\r\n</根>");
    assert.deepEqual(where(root), { line: 1, col: 1 });
    assert.deepEqual(where(root.children[1] as XmlElement), { line: 2, col: 3 });
    assert.deepEqual(where(root.children[3] as XmlElement), { line: 3, col: 2 });
    // 同一行上：<a>（3 列）+ 6 个汉字 + </a>（4 列），第二个根元素落在第 14 列。
    rejects("<a>你好，世界！</a><b/>", 1, 14, "<b/>", /第二个根元素/);
  });

  it("emoji（代理对）算一列，偏移按 UTF-16 代码单元计", () => {
    const err = rejects("<a>\n😀&bad;</a>", 2, 2, "&bad;", /未定义的实体/);
    assert.equal(err.offset, 6, "<a> 3 个 + 换行 1 个 + emoji 2 个");
    const root = parseXml("<a>中文😀x<b/></a>");
    assert.deepEqual(where(root.children[1] as XmlElement), { line: 1, col: 8 });
  });

  it("制表符算一列", () => {
    rejects("<a>\n\t\t&bad;</a>", 2, 3, "&bad;", /未定义的实体/);
  });

  it("跨行的注释、CDATA 与声明之后的行号照常累加", () => {
    const src = `<?xml version="1.0"?>
<!-- 注释
第二行 -->
<root>
<![CDATA[
跨行的 CDATA
]]>
<child/>
</root>`;
    const root = parseXml(src);
    assert.deepEqual(where(root), { line: 4, col: 1 });
    assert.deepEqual(
      root.children.map((c) => (c.type === "element" ? "element" : c.cdata ? "cdata" : "text")),
      ["text", "cdata", "text", "element", "text"],
    );
    assert.deepEqual(where(root.children[3] as XmlElement), { line: 8, col: 1 });
    rejects(`${src}\n<second/>`, 10, 1, "<second/>", /第二个根元素/);
  });

  it("错误指向之前行的起始标签时（回退查询），行列依然正确", () => {
    rejects("<a>\n  <b>\n<c/>\n<d/>", 2, 3, "<b>", /<b> 没有对应的结束标签/);
    // <子 .../> 是自闭合的，未闭合的只有 <根>。
    rejects("<!-- 注释 -->\n\n<根>\n  <子 属性=\"值\"/>\n", 3, 1, "<根>", /<根> 没有对应的结束标签/);
  });

  it("同一行上大量元素时列号依然正确（列号是增量维护的）", () => {
    const depth = 3000;
    let node = parseXml("<a>".repeat(depth) + "</a>".repeat(depth));
    let level = 1;
    while (node.children.length > 0) {
      node = node.children[0] as XmlElement;
      assert.deepEqual(where(node), { line: 1, col: 3 * level + 1 });
      level++;
    }
    assert.equal(level, depth);
  });
});

describe("大小上限", () => {
  /** 总长度恰好为 n 的合法输入。 */
  const pad = (n: number): string => "<a/>" + " ".repeat(n - 4);

  it("默认上限是 1,048,576：恰好等于上限可以解析，多一个字符就拒绝", () => {
    assert.equal(DEFAULT_MAX_BYTES, 1_048_576);
    assert.equal(pad(DEFAULT_MAX_BYTES).length, DEFAULT_MAX_BYTES);
    assert.equal(parseXml(pad(DEFAULT_MAX_BYTES)).name, "a");
    const tooLong = pad(DEFAULT_MAX_BYTES + 1);
    assert.throws(
      () => parseXml(tooLong),
      (e: unknown) =>
        e instanceof XmlError && e.line === 1 && e.col === 1 && e.offset === 0 && /1048577.*上限 maxBytes=1048576/.test(e.message),
    );
  });

  it("maxBytes 可以自定义，按 UTF-16 代码单元计", () => {
    assert.equal(parseXml("<a/>", { maxBytes: 4 }).name, "a");
    const over = (): unknown => {
      try {
        parseXml("<a/>", { maxBytes: 3 });
      } catch (e) {
        return e;
      }
      return undefined;
    };
    const err = over();
    assert.ok(err instanceof XmlError, "应当抛出 XmlError");
    assert.deepEqual({ line: err.line, col: err.col, offset: err.offset }, { line: 1, col: 1, offset: 0 });
    assert.match(err.message, /输入长度 4 超过上限 maxBytes=3/);
    // 一个 emoji 占 2 个代码单元：<a>😀</a> 的长度是 3 + 2 + 4 = 9。
    assert.equal("<a>😀</a>".length, 9);
    assert.equal(parseXml("<a>😀</a>", { maxBytes: 9 }).children[0]?.type, "text");
    assert.throws(() => parseXml("<a>😀</a>", { maxBytes: 8 }), XmlError);
    assert.throws(() => parseXml("<a/>", { maxBytes: 0 }), XmlError);
  });

  it("maxBytes 大于默认值时放行更长的输入", () => {
    const src = pad(DEFAULT_MAX_BYTES + 1);
    assert.equal(parseXml(src, { maxBytes: DEFAULT_MAX_BYTES + 1 }).name, "a");
    assert.equal(parseXml(src, { maxBytes: Number.MAX_SAFE_INTEGER }).name, "a");
  });

  it("超过上限时不做其他检查，错误固定指向输入开头", () => {
    const src = "<!DOCTYPE a>" + " ".repeat(50);
    assert.throws(() => parseXml(src, { maxBytes: 10 }), (e: unknown) => e instanceof XmlError && /上限/.test(e.message));
  });
});

describe("选项校验", () => {
  it("source 不是字符串：抛 TypeError，而不是 XmlError", () => {
    for (const bad of [123, null, undefined, {}, ["<a/>"]]) {
      assert.throws(() => parseXml(bad as unknown as string), (e: unknown) => e instanceof TypeError && !(e instanceof XmlError));
    }
  });

  it("maxBytes 不是非负整数：抛 RangeError，而不是 XmlError（显式的 null 也不会被当成默认值）", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10", null, {}]) {
      const options = { maxBytes: bad as unknown as number };
      assert.throws(() => parseXml("<a/>", options), (e: unknown) => e instanceof RangeError && !(e instanceof XmlError));
    }
    assert.equal(parseXml("<a/>", { maxBytes: undefined }).name, "a");
    assert.equal(parseXml("<a/>", {}).name, "a");
    assert.equal(parseXml("<a/>", undefined).name, "a");
  });
});

describe("深层嵌套与大文档", () => {
  it("五万层嵌套不会栈溢出，最内层元素的列号正确", () => {
    const depth = 50_000;
    const root = parseXml("<a>".repeat(depth) + "</a>".repeat(depth));
    let node = root;
    let level = 1;
    while (node.children.length > 0) {
      node = node.children[0] as XmlElement;
      level++;
    }
    assert.equal(level, depth);
    assert.deepEqual(where(node), { line: 1, col: 3 * (depth - 1) + 1 });
  });

  it("六十七万字符、一万个元素的文档：末尾元素的位置正确", () => {
    const count = 10_000;
    const body = Array.from({ length: count }, (_, i) => `<item id="${i}"><name>项目 ${i}</name><value>&amp;${i}</value></item>\n`).join("");
    const src = `<root>\n${body}</root>`;
    assert.ok(src.length > 600_000 && src.length <= DEFAULT_MAX_BYTES);
    const root = parseXml(src);
    const items = root.children.filter((c): c is XmlElement => c.type === "element");
    assert.equal(items.length, count);
    const last = items[count - 1];
    assert.ok(last !== undefined);
    assert.deepEqual({ name: last.name, line: last.line, col: last.col }, { name: "item", line: count + 1, col: 1 });
    assert.deepEqual(last.attrs, { id: String(count - 1) });
  });
});
