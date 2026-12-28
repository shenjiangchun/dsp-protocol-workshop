import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseXml, walk, XmlError } from "../src/xml/index.ts";
import type { XmlElement, XmlNode } from "../src/xml/index.ts";

// ---------- 只用于测试的序列化 ----------

function escText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/]]>/g, "]]&gt;");
}

function escAttr(value: string): string {
  return escText(value).replace(/"/g, "&quot;").replace(/\t/g, "&#9;").replace(/\n/g, "&#10;").replace(/\r/g, "&#13;");
}

/** 把节点序列化成 XML。相邻的两个普通文本节点之间放一个空注释，保证重新解析后仍是两个节点。 */
function serialize(node: XmlNode): string {
  if (node.type === "text") return node.cdata ? `<![CDATA[${node.value}]]>` : escText(node.value);
  const attrs = Object.entries(node.attrs)
    .map(([name, value]) => ` ${name}="${escAttr(value)}"`)
    .join("");
  if (node.children.length === 0) return `<${node.name}${attrs}/>`;
  let out = `<${node.name}${attrs}>`;
  let prevWasText = false;
  for (const kid of node.children) {
    const isText = kid.type === "text" && !kid.cdata;
    if (isText && prevWasText) out += "<!---->";
    prevWasText = isText;
    out += serialize(kid);
  }
  return `${out}</${node.name}>`;
}

/** 去掉行列信息后的结构。 */
function strip(el: XmlElement): unknown {
  return {
    name: el.name,
    attrs: el.attrs,
    children: el.children.map((c) => (c.type === "element" ? strip(c) : [c.cdata, c.value])),
  };
}

// ---------- 与实现无关的位置推算，用作对照 ----------

/** 每一行第一个字符的偏移；\n、\r\n、\r 都算换行。 */
function lineStartOffsets(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x0a) {
      starts.push(i + 1);
    } else if (c === 0x0d) {
      if (src.charCodeAt(i + 1) === 0x0a) i++;
      starts.push(i + 1);
    }
  }
  return starts;
}

/** 行列（列按 Unicode 码点计，开头的 BOM 不占列）对应的偏移。 */
function offsetOf(src: string, line: number, col: number): number {
  const start = lineStartOffsets(src)[line - 1];
  if (start === undefined) throw new Error(`没有第 ${line} 行`);
  let offset = start === 0 && src.charCodeAt(0) === 0xfeff ? 1 : start;
  for (let c = 1; c < col; c++) {
    const code = src.codePointAt(offset);
    if (code === undefined) throw new Error(`第 ${line} 行没有第 ${col} 列`);
    offset += code > 0xffff ? 2 : 1;
  }
  return offset;
}

// ---------- 随机数与随机树 ----------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rand() * items.length)];
  if (item === undefined) throw new Error("空数组");
  return item;
}

const NAMES = ["a", "item", "x:tag", "ns:el", "数据", "A_1", "a-b.c", "x:y:z", "_", "项-目.2"];
const ATTR_NAMES = ["id", "x:ref", "xml:lang", "data-v", "属性", "href", "a", "__proto__", "constructor"];
const ATTR_PIECES = ["x", " ", "\t", "\n", "\r", "\r\n", "&", "<", ">", '"', "'", "]]>", "中文", "😀", "&amp;", "&#65;", "\u00a0", "  "];
const TEXT_PIECES = ["hello", " ", "\n", "\t", "\r", "\r\n", "&", "<", ">", "]]>", "]]", "\"", "'", "中文", "😀", "&amp;", "&#65;", "  ", "\u00a0"];
const CDATA_PIECES = ["raw <b> & \"x\"", "]]", "line1\nline2", "中文😀", "--", "<!--", "x]]y", "  ", ""];

function joinPieces(rand: () => number, pieces: readonly string[], max: number): string {
  let out = "";
  const count = Math.floor(rand() * (max + 1));
  for (let i = 0; i < count; i++) out += pick(rand, pieces);
  return out;
}

function genAttrs(rand: () => number): Record<string, string> {
  const used = new Set<string>();
  const entries: [string, string][] = [];
  const count = Math.floor(rand() * 4);
  for (let i = 0; i < count; i++) {
    const name = pick(rand, ATTR_NAMES);
    if (used.has(name)) continue;
    used.add(name);
    entries.push([name, joinPieces(rand, ATTR_PIECES, 3)]);
  }
  return Object.fromEntries(entries);
}

function genElement(rand: () => number, depth: number): XmlElement {
  const children: XmlNode[] = [];
  if (depth > 0) {
    const count = Math.floor(rand() * 6);
    for (let i = 0; i < count; i++) {
      const roll = rand();
      if (roll < 0.4) children.push(genElement(rand, depth - 1));
      else if (roll < 0.8) children.push({ type: "text", value: joinPieces(rand, TEXT_PIECES, 2) || "x", cdata: false });
      else children.push({ type: "text", value: pick(rand, CDATA_PIECES), cdata: true });
    }
  }
  return { type: "element", name: pick(rand, NAMES), attrs: genAttrs(rand), children, line: 0, col: 0 };
}

// ---------- 两种结局的统一检查 ----------

function checkShape(node: XmlNode, path: string): void {
  if (node.type === "text") {
    assert.equal(typeof node.value, "string", path);
    assert.equal(typeof node.cdata, "boolean", path);
    return;
  }
  assert.ok(typeof node.name === "string" && node.name.length > 0, `${path}：元素名`);
  assert.equal(Object.getPrototypeOf(node.attrs), Object.prototype, `${path}：attrs 应是普通对象`);
  for (const value of Object.values(node.attrs)) assert.equal(typeof value, "string", `${path}：属性值`);
  assert.ok(Array.isArray(node.children), `${path}：children`);
  node.children.forEach((kid, i) => checkShape(kid, `${path}/${node.name}[${i}]`));
}

function checkElementPositions(src: string, root: XmlElement): void {
  walk(root, (el) => {
    const offset = offsetOf(src, el.line, el.col);
    assert.ok(
      src.startsWith(`<${el.name}`, offset),
      `${el.name} 报告在 ${el.line}:${el.col}（偏移 ${offset}），但那里是 ${JSON.stringify(src.slice(offset, offset + 12))}`,
    );
  });
}

function checkError(src: string, error: unknown): XmlError {
  assert.ok(error instanceof XmlError, `${JSON.stringify(src)}：抛出了非 XmlError 的异常：${String(error)}`);
  assert.ok(error.message.length > 0 && error.message.endsWith("）"), JSON.stringify(src));
  assert.ok(Number.isInteger(error.line) && error.line >= 1, JSON.stringify(src));
  assert.ok(Number.isInteger(error.col) && error.col >= 1, JSON.stringify(src));
  assert.ok(Number.isInteger(error.offset) && error.offset >= 0 && error.offset <= src.length, JSON.stringify(src));
  assert.equal(offsetOf(src, error.line, error.col), error.offset, `偏移与行列不自洽：${JSON.stringify(src)} → ${error.message}`);
  return error;
}

/** 解析一次：成功时检查结构与元素位置，失败时检查错误位置；返回两种结局。 */
function run(src: string): { root: XmlElement } | { error: XmlError } {
  try {
    const root = parseXml(src);
    checkShape(root, "/");
    checkElementPositions(src, root);
    return { root };
  } catch (error) {
    return { error: checkError(src, error) };
  }
}

const CORPUS: readonly string[] = [
  "<a/>",
  "<a></a>",
  `<?xml version="1.0" encoding="UTF-8"?><a x="1" y='2' z = "3"/>`,
  '\uFEFF<?xml version="1.0"?><a/>',
  "<!-- 头 --><a><!-- 中 -->x<!-- 尾 --></a><!-- 后 -->",
  "<a>1<![CDATA[2]]>3<!-- -->4&amp;5</a>",
  "<a>&amp;&lt;&gt;&quot;&apos;&#65;&#x42;&#x1F600;</a>",
  "<a>\n  <b>\t<c/></b>\r\n</a>",
  '<x:a xmlns:x="u" x:b="1"><x:c x:d="2" e = \'3\'/></x:a>',
  '<a b="x&#10;y&#9;z&#13;w" c="  " d=""/>',
  "<a><![CDATA[]]]]><![CDATA[]]>><![CDATA[]]></a>",
  "<a>]]&gt;</a>",
  `<a b="it's" c='say "hi"'/>`,
  '<数据 类型="1"><项-目.2 数据="😀"/></数据>',
  '<a __proto__="x" constructor="y"/>',
  "<a\r>\r\n<b/>\r</a>",
  "<a>  \u00a0 x \u00a0  </a>",
];

describe("性质：序列化往返", () => {
  it("随机生成的树：序列化 → 解析 得到相同的树，再来一轮仍然相同", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const rand = mulberry32(seed);
      const tree = genElement(rand, 4 + Math.floor(rand() * 3));
      const src = serialize(tree);
      const first = run(src);
      assert.ok("root" in first, `seed=${seed} 自己序列化的输出必须能解析：${JSON.stringify(first)}`);
      assert.deepEqual(strip(first.root), strip(tree), `seed=${seed}\n${src}`);
      const second = run(serialize(first.root));
      assert.ok("root" in second, `seed=${seed}`);
      assert.deepEqual(strip(second.root), strip(tree), `seed=${seed} 第二轮`);
    }
  });

  it("手工构造的 XML：解析 → 序列化 → 解析，两次结果相同，序列化结果也稳定", () => {
    for (const src of CORPUS) {
      const first = run(src);
      assert.ok("root" in first, `${JSON.stringify(src)}：${JSON.stringify(first)}`);
      const serialized = serialize(first.root);
      const second = run(serialized);
      assert.ok("root" in second, JSON.stringify(src));
      assert.deepEqual(strip(second.root), strip(first.root), JSON.stringify(src));
      assert.equal(serialize(second.root), serialized, JSON.stringify(src));
    }
  });

  it("写法不同但含义相同的 XML 解析成同一棵树", () => {
    const same = (left: string, right: string): void => {
      const a = run(left);
      const b = run(right);
      assert.ok("root" in a && "root" in b, `${JSON.stringify(left)} / ${JSON.stringify(right)}`);
      assert.deepEqual(strip(a.root), strip(b.root), `${JSON.stringify(left)} 对比 ${JSON.stringify(right)}`);
    };
    same("<a></a>", "<a />");
    same("<a b='1' c = \"2\"/>", "<a  c=\"2\"\tb='1'\n/>");
    same("<a>&lt;&#60;&#x3C;&amp;#38;</a>", "<a>&lt;&lt;&lt;&amp;#38;</a>");
    same("<a><!-- 注释 --></a>", "  <a></a>  ");
    same("\uFEFF<a/>", "<a/>");
    same('<?xml version="1.0" encoding="UTF-8"?><a/>', "<a/>");
    same("<a>\n\t<b/></a>", "<a>\n\t<b/></a>");
  });
});

const TOKENS = [
  "<", ">", "/", "!", "-", "?", "[", "]", "&", ";", "=", '"', "'", "a", "b", ":", "1", " ", " ", " ", " ", "\n", "\r", "\t",
  "#", "x", "中", "😀", "xml", "CDATA", "<!--", "-->", "<![CDATA[", "]]>", "<!DOCTYPE", "<!ENTITY", "<?xml", "&amp;", "&#60;",
  "/>", "</", "\uFEFF", "--", "]]", "version", "encoding",
];

describe("性质：任意输入只有两种结局", () => {
  it("几千个随机字符串：要么解析成功，要么抛位置自洽的 XmlError", () => {
    const rand = mulberry32(20261226);
    let ok = 0;
    let failed = 0;
    let wrappedOk = 0;
    const seeds = ["", "<", "<a", "<a>", "</a>", "<a/>", "<a></a>", "<!--", "<![CDATA[", "&", "&#", "<?xml"];
    for (let i = 0; i < 4000; i++) {
      // 一半是完全随机的 token 串；一半包进根元素里，更接近合法文档，保证成功路径也被大量触达。
      const wrapped = i >= 2000;
      const body = i < seeds.length ? (seeds[i] ?? "") : joinPieces(rand, TOKENS, 24);
      const result = run(wrapped ? `<r>${body}</r>` : body);
      if ("root" in result) {
        ok++;
        if (wrapped) wrappedOk++;
      } else {
        failed++;
      }
    }
    // 防止这组用例空转：包进根元素的输入里应当有相当一部分能解析成功（实测约 22%），也应当有大量被拒绝。
    assert.ok(wrappedOk > 300, `包进根元素的随机输入中能解析成功的太少：${wrappedOk}`);
    assert.ok(failed > 2000, `被拒绝的随机输入太少：${failed}`);
    assert.ok(ok > 300 && ok < 2000, `成功与失败都应大量出现：成功 ${ok}，失败 ${failed}`);
  });

  it("合法文档的每个前缀（模拟被截断的文件）同样只有两种结局", () => {
    for (const doc of CORPUS) {
      for (let end = 0; end <= doc.length; end++) run(doc.slice(0, end));
    }
  });

  it("合法文档每处位置的删除、替换、插入，同样只有两种结局", () => {
    const REPLACEMENTS = ["", "<", ">", "&", '"', "/", "\n", "\r", "😀", " ", "-", "?", "!"];
    for (const doc of CORPUS.slice(0, 12)) {
      for (let i = 0; i < doc.length; i++) {
        for (const r of REPLACEMENTS) {
          run(`${doc.slice(0, i)}${r}${doc.slice(i + 1)}`);
          run(`${doc.slice(0, i)}${r}${doc.slice(i)}`);
        }
      }
    }
  });

  it("随机树序列化后逐个字符删除，也只会得到 XmlError", () => {
    const rand = mulberry32(7);
    const src = serialize(genElement(rand, 3));
    for (let i = 0; i < src.length; i++) run(`${src.slice(0, i)}${src.slice(i + 1)}`);
  });
});
