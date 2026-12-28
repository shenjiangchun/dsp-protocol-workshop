// 严格的 XML 子集解析器：只接受良构的元素、属性、文本、CDATA、注释与文件开头的 XML 声明。
// 用显式栈迭代解析，深层嵌套不会导致调用栈溢出。

import type { XmlElement } from "./ast.ts";
import { describeChar, findIllegalChar, isNameStartCodePoint, isXmlSpace } from "./chars.ts";
import { LineIndex } from "./position.ts";
import { Scanner } from "./scanner.ts";

export interface XmlParseOptions {
  /** 输入长度上限，按 UTF-16 代码单元（即 String.length）计；默认 1,048,576。 */
  maxBytes?: number;
}

/** 默认的输入长度上限。 */
export const DEFAULT_MAX_BYTES = 1_048_576;

/** 尚未闭合的元素及其起始标签的位置。 */
interface Frame {
  el: XmlElement;
  offset: number;
}

/**
 * 解析一段 XML，返回根元素。输入不满足本解析器接受的 XML 子集时抛出 XmlError（带精确行列与偏移）。
 * 文本与 CDATA 内容原样保留（文本已解码实体），不折叠、不修剪空白。
 */
export function parseXml(source: string, options?: XmlParseOptions): XmlElement {
  if (typeof source !== "string") throw new TypeError("parseXml：source 必须是字符串");
  // 只有未提供（undefined）才用默认值；显式传入的其他非法值一律报错，避免悄悄换成调用方以为没在用的上限。
  const maxBytes = options?.maxBytes === undefined ? DEFAULT_MAX_BYTES : options.maxBytes;
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("parseXml：maxBytes 必须是非负整数");
  }
  const s = new Scanner(source, new LineIndex(source));
  // 文件开头的 BOM 允许出现，被跳过且不占列；针对整份输入的错误都定位到 BOM 之后的文档起点。
  const docStart = source.startsWith("\uFEFF") ? 1 : 0;
  if (source.length === docStart) s.fail(docStart, "空输入：没有可解析的内容");
  if (source.length > maxBytes) s.fail(docStart, `输入长度 ${source.length} 超过上限 maxBytes=${maxBytes}`);
  const illegal = findIllegalChar(source);
  if (illegal !== undefined) s.fail(illegal.offset, `输入中含有${illegal.reason}`);
  return parseDocument(s, docStart);
}

function parseDocument(s: Scanner, docStart: number): XmlElement {
  s.pos = docStart;
  if (isXmlDeclarationStart(s, docStart)) readXmlDeclaration(s);

  const stack: Frame[] = [];
  let root: XmlElement | undefined;

  for (;;) {
    if (stack.length > 0) {
      const value = s.readText();
      if (value !== "") top(stack).el.children.push({ type: "text", value, cdata: false });
    } else {
      s.skipSpaces();
      const c = s.cur();
      if (c !== undefined && c !== "<") {
        s.fail(s.pos, `${root === undefined ? "根元素之前" : "根元素之后"}不允许出现文本（发现 ${describeChar(c)}）`);
      }
    }

    if (s.eof()) {
      if (stack.length > 0) failUnclosed(s, stack);
      if (root === undefined) s.fail(docStart, "未找到根元素：输入中没有任何元素");
      return root;
    }

    const lt = s.pos;

    if (s.startsWith("</")) {
      const name = readEndTag(s);
      const frame = stack.pop();
      if (frame === undefined) s.fail(lt, `多余的结束标签 </${name}>：它前面没有对应的起始标签`);
      if (frame.el.name !== name) {
        const hint = stack.some((f) => f.el.name === name)
          ? `；<${name}> 是外层尚未闭合的元素，可能漏写了 </${frame.el.name}>`
          : "";
        s.fail(
          lt,
          `结束标签 </${name}> 与未闭合的起始标签 <${frame.el.name}>（第 ${frame.el.line} 行，第 ${frame.el.col} 列）不匹配${hint}`,
        );
      }
      continue;
    }

    if (s.startsWith("<!--")) {
      s.skipComment();
      continue;
    }

    if (s.startsWith("<![CDATA[")) {
      if (stack.length === 0) s.fail(lt, "根元素之外不允许出现 CDATA 节");
      top(stack).el.children.push({ type: "text", value: s.readCdata(), cdata: true });
      continue;
    }

    if (s.startsWith("<!")) rejectDeclaration(s, lt);
    if (s.startsWith("<?")) rejectProcessingInstruction(s, lt);

    const cp = s.cpAt(lt + 1);
    if (cp < 0) s.fail(lt, `输入在 "<" 之后意外结束`);
    if (!isNameStartCodePoint(cp)) {
      // "<" 后面是空白、另一个 "<"、"&"：几乎一定是想写小于号，按裸露的 "<" 报错并定位到 "<" 本身。
      const next = s.at(lt + 1);
      if (isXmlSpace(cp) || next === "<" || next === "&") {
        s.fail(lt, `出现裸露的 "<"：后面是${describeChar(next)}而不是标签名（如需表示小于号请写作 "&lt;"）`);
      }
      s.fail(
        lt + 1,
        `元素名非法：名称必须以字母、下划线或冒号开头，但此处是 ${describeChar(next)}（如果这里想表示小于号，请写作 "&lt;"）`,
      );
    }

    s.pos = lt + 1;
    const name = s.readName("元素名");
    if (root !== undefined && stack.length === 0) {
      s.fail(
        lt,
        `不允许出现第二个根元素 <${name}>（根元素 <${root.name}> 位于第 ${root.line} 行，第 ${root.col} 列）`,
      );
    }
    const { attrs, selfClosing } = readStartTag(s, name);
    const { line, col } = s.positionOf(lt);
    const el: XmlElement = { type: "element", name, attrs, children: [], line, col };
    if (stack.length > 0) top(stack).el.children.push(el);
    if (root === undefined) root = el;
    if (!selfClosing) stack.push({ el, offset: lt });
  }
}

function top(stack: Frame[]): Frame {
  const frame = stack[stack.length - 1];
  if (frame === undefined) throw new Error("内部错误：元素栈不应为空");
  return frame;
}

/** 输入结束时仍有未闭合的元素：指向最内层的那个起始标签。 */
function failUnclosed(s: Scanner, stack: Frame[]): never {
  const innermost = top(stack);
  const outer = stack.length - 1;
  const more = outer > 0 ? `；另有 ${outer} 个外层元素也未闭合` : "";
  s.fail(
    innermost.offset,
    `输入已结束，但元素 <${innermost.el.name}> 没有对应的结束标签 </${innermost.el.name}>${more}`,
  );
}

/** 读取起始标签中名称之后的部分：属性列表，以及 ">" 或 "/>"。 */
function readStartTag(s: Scanner, name: string): { attrs: Record<string, string>; selfClosing: boolean } {
  s.checkNameEnd("元素名", name, "/>");
  const context = `起始标签 <${name}>`;
  const attrs = s.readAttributes(context, "/>");
  if (s.cur() === "/") {
    if (s.at(s.pos + 1) !== ">") {
      s.fail(s.pos, `${context} 的自闭合写法必须以 "/>" 结束（"/" 与 ">" 之间不能有其他字符）`);
    }
    s.pos += 2;
    return { attrs, selfClosing: true };
  }
  s.pos++;
  return { attrs, selfClosing: false };
}

/** 当前位置是 "</"：读取并校验结束标签，返回其中的名称。 */
function readEndTag(s: Scanner): string {
  s.pos += 2;
  const name = s.readName("结束标签的元素名");
  s.skipSpaces();
  const c = s.cur();
  if (c === undefined) s.fail(s.pos, `输入已结束：结束标签 </${name}> 缺少 ">"`);
  if (c === "/") s.fail(s.pos, `结束标签 </${name}> 不能自闭合（"/>" 只能用于起始标签）`);
  if (c !== ">") {
    s.fail(s.pos, `结束标签 </${name}> 中不允许出现属性或其他内容（发现 ${describeChar(c)}）`);
  }
  s.pos++;
  return name;
}

/** 当前位置是 "<?xml"：校验并跳过 XML 声明。 */
function readXmlDeclaration(s: Scanner): void {
  const start = s.pos;
  s.pos += 5;
  const attrs = s.readAttributes("XML 声明", "?>");
  // 伪属性必须是 ["version", "encoding", "standalone"] 的有序子序列（encoding、standalone 可省略）。
  const order = ["version", "encoding", "standalone"];
  let nextRank = 0;
  for (const given of Object.keys(attrs)) {
    const rank = order.indexOf(given);
    if (rank < nextRank) {
      s.fail(
        start,
        `XML 声明中的 "${given}" 不允许出现或顺序不对（只允许依次出现 version、encoding、standalone）`,
      );
    }
    nextRank = rank + 1;
  }
  const version = attrs.version;
  if (version === undefined) s.fail(start, `XML 声明缺少 version="1.0"`);
  if (!/^1\.\d+$/.test(version)) s.fail(start, `XML 声明的 version 值 "${version}" 非法（应形如 "1.0"）`);
  const encoding = attrs.encoding;
  if (encoding !== undefined && !/^[A-Za-z][A-Za-z0-9._-]*$/.test(encoding)) {
    s.fail(start, `XML 声明的 encoding 值 "${encoding}" 非法（应形如 "UTF-8"）`);
  }
  const standalone = attrs.standalone;
  if (standalone !== undefined && standalone !== "yes" && standalone !== "no") {
    s.fail(start, `XML 声明的 standalone 值 "${standalone}" 非法（只能是 "yes" 或 "no"）`);
  }
  if (!s.startsWith("?>")) s.fail(s.pos, `XML 声明必须以 "?>" 结束（此处是 ${describeChar(s.cur())}）`);
  s.pos += 2;
}

function isXmlDeclarationStart(s: Scanner, at: number): boolean {
  if (!s.startsWith("<?xml", at)) return false;
  const next = s.at(at + 5);
  return next === undefined || next === "?" || isXmlSpace(next.charCodeAt(0));
}

/** "<!" 之后只可能是注释或 CDATA 节，其余一律拒绝。 */
function rejectDeclaration(s: Scanner, lt: number): never {
  const keyword = s.src.slice(lt + 2, lt + 12).toUpperCase();
  if (keyword.startsWith("DOCTYPE")) {
    s.fail(lt, `不允许 DOCTYPE（本解析器不支持 DTD，以避免外部实体等攻击面）`);
  }
  if (keyword.startsWith("ENTITY")) s.fail(lt, `不允许实体声明 <!ENTITY（本解析器不支持自定义实体）`);
  s.fail(lt, `不支持以 "<!" 开头的内容（只允许注释 <!-- --> 与 CDATA 节 <![CDATA[ ]]>）`);
}

/** 除文件开头的 XML 声明外，处理指令一律拒绝。 */
function rejectProcessingInstruction(s: Scanner, lt: number): never {
  if (isXmlDeclarationStart(s, lt)) s.fail(lt, "XML 声明只能出现在文档最开头，此处不允许再次出现");
  let end = lt + 2;
  const limit = Math.min(s.len, end + 32);
  while (end < limit) {
    const c = s.src.charCodeAt(end);
    if (isXmlSpace(c) || s.src[end] === "?" || s.src[end] === ">") break;
    end++;
  }
  const target = s.src.slice(lt + 2, end);
  s.fail(lt, `不允许处理指令 "<?${target}"（除文件开头的 XML 声明外，本解析器不接受处理指令）`);
}
