import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { child, children, parseXml, text, walk } from "../src/xml/index.ts";
import type { XmlElement } from "../src/xml/index.ts";

const doc = parseXml(`<catalog>
  <item id="1">  第一项  </item>
  <item id="2">  前<![CDATA[  原样  ]]>后  </item>
  <item id="3"/>
  <item id="4">   </item>
  <other>别的</other>
  <item:ns>带前缀</item:ns>
  <wrapper><item id="嵌套">不是直接子元素</item></wrapper>
</catalog>`);

function item(id: string): XmlElement {
  const found = children(doc, "item").find((el) => el.attrs.id === id);
  if (found === undefined) throw new Error(`没有 id=${id} 的 item`);
  return found;
}

describe("child", () => {
  it("返回第一个指定名字的直接子元素", () => {
    assert.equal(child(doc, "item"), item("1"));
    assert.equal(child(doc, "other")?.children[0]?.type, "text");
    assert.equal(child(child(doc, "wrapper") ?? doc, "item")?.attrs.id, "嵌套");
  });

  it("找不到时返回 undefined；只看直接子元素，名称原样比较", () => {
    assert.equal(child(doc, "nope"), undefined);
    assert.equal(child(doc, "catalog"), undefined);
    assert.equal(child(item("1"), "item"), undefined);
    assert.equal(child(doc, "item:ns")?.name, "item:ns");
    assert.equal(child(doc, "ns"), undefined);
    assert.equal(child(doc, "ITEM"), undefined);
  });
});

describe("children", () => {
  it("返回全部指定名字的直接子元素，保持文档顺序", () => {
    assert.deepEqual(
      children(doc, "item").map((el) => el.attrs.id),
      ["1", "2", "3", "4"],
    );
    assert.deepEqual(
      doc.children.filter((c): c is XmlElement => c.type === "element").map((c) => c.name),
      ["item", "item", "item", "item", "other", "item:ns", "wrapper"],
    );
  });

  it("找不到时返回空数组；返回的是新数组，改动它不影响原树", () => {
    assert.deepEqual(children(doc, "nope"), []);
    const list = children(doc, "other");
    const before = doc.children.length;
    list.push(parseXml("<extra/>"));
    assert.equal(doc.children.length, before);
    assert.notEqual(children(doc, "other"), list);
  });
});

describe("text", () => {
  it("默认 trim：只有普通文本时，拼接后去掉首尾空白", () => {
    assert.equal(text(item("1")), "第一项");
    assert.equal(text(item("1"), "trim"), "第一项");
    assert.equal(text(item("3")), "");
    assert.equal(text(item("4")), "");
    assert.equal(text(child(doc, "other") ?? doc), "别的");
  });

  it("raw：原样拼接，不修剪", () => {
    assert.equal(text(item("1"), "raw"), "  第一项  ");
    assert.equal(text(item("4"), "raw"), "   ");
    assert.equal(text(item("3"), "raw"), "");
  });

  it("含 CDATA 节点时不做任何修剪，各段原样拼接", () => {
    assert.equal(text(item("2")), "  前  原样  后  ");
    assert.equal(text(item("2"), "raw"), "  前  原样  后  ");
    const onlyCdata = parseXml("<x>  <![CDATA[  保留  ]]>  </x>");
    assert.equal(text(onlyCdata), "    保留    ");
    const emptyCdata = parseXml("<x><![CDATA[]]>  x  </x>");
    assert.equal(text(emptyCdata), "  x  ");
  });

  it("只去掉 XML 空白（空格、制表符、换行、回车），不间断空格等属于内容", () => {
    const nbsp = parseXml("<x>\u00a0 a \u3000\t\n</x>");
    assert.equal(text(nbsp), "\u00a0 a \u3000");
    assert.equal(text(parseXml("<x>\t\r\n a \r\n\t</x>")), "a");
  });

  it("只拼接直接文本子节点，不包含子元素里的文本，实体已解码", () => {
    const nested = parseXml("<outer>  前<inner>里</inner>后  </outer>");
    assert.equal(text(nested), "前后");
    assert.equal(text(parseXml("<e>&lt;x&gt;&amp;</e>")), "<x>&");
    assert.equal(text(doc), "");
  });

  it("mode 只能是 trim 或 raw", () => {
    assert.throws(() => text(doc, "TRIM" as "trim"), RangeError);
    assert.throws(() => text(doc, "" as "trim"), RangeError);
  });
});

describe("walk", () => {
  it("先序深度优先：先访问节点本身，再依次进入各个子元素", () => {
    const root = parseXml("<r>t<a><x/>t2<y><z/></y></a><b/><c>文本<w/></c></r>");
    const seen: string[] = [];
    walk(root, (node, parents) => {
      seen.push([...parents.map((p) => p.name), node.name].join("/"));
    });
    assert.deepEqual(seen, ["r", "r/a", "r/a/x", "r/a/y", "r/a/y/z", "r/b", "r/c", "r/c/w"]);
  });

  it("parents 是从根到直接父元素的链，每次调用都是独立的新数组，可以保存", () => {
    const root = parseXml("<r><a><x/><y><z/></y></a><b/><c><w/></c></r>");
    const saved: XmlElement[][] = [];
    walk(root, (_node, parents) => {
      saved.push(parents);
    });
    // 遍历结束之后再看，内容不变。
    assert.deepEqual(
      saved.map((p) => p.map((e) => e.name)),
      [[], ["r"], ["r", "a"], ["r", "a"], ["r", "a", "y"], ["r"], ["r"], ["r", "c"]],
    );
    assert.equal(new Set(saved).size, saved.length, "每次回调拿到的都是不同的数组对象");
    assert.deepEqual(saved[0], [], "根节点自己的 parents 为空");
  });

  it("只访问元素，不访问文本节点；可以从任意子树开始", () => {
    const names: string[] = [];
    walk(child(doc, "wrapper") ?? doc, (node) => {
      names.push(node.name);
    });
    assert.deepEqual(names, ["wrapper", "item"]);
    const all: string[] = [];
    walk(doc, (node) => {
      all.push(node.name);
    });
    assert.deepEqual(all, ["catalog", "item", "item", "item", "item", "other", "item:ns", "wrapper", "item"]);
  });

  it("深层嵌套不会栈溢出，重复遍历结果一致", () => {
    const depth = 3000;
    const root = parseXml("<a>".repeat(depth) + "</a>".repeat(depth));
    for (let round = 0; round < 2; round++) {
      let count = 0;
      let deepest = 0;
      walk(root, (_node, parents) => {
        count++;
        deepest = Math.max(deepest, parents.length);
      });
      assert.equal(count, depth);
      assert.equal(deepest, depth - 1);
    }
  });
});
