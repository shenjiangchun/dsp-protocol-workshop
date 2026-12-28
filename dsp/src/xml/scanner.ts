// 底层扫描器：名称、属性、实体引用、文本、CDATA 节与注释的读取，所有错误都带精确位置。

import { XmlError } from "./ast.ts";
import { describeChar, isNameCodePoint, isNameStartCodePoint, isXmlChar, isXmlSpace } from "./chars.ts";
import type { LineCol, LineIndex } from "./position.ts";

/** XML 预定义的五个实体；此外不接受任何实体（没有 DTD，也就没有自定义实体）。 */
const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** 把属性写入普通对象。"__proto__" 必须特殊处理，否则赋值会改写原型而不是新增属性。 */
function setAttr(attrs: Record<string, string>, name: string, value: string): void {
  if (name === "__proto__") {
    Object.defineProperty(attrs, name, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  attrs[name] = value;
}

export class Scanner {
  readonly src: string;
  readonly len: number;
  pos: number;
  private readonly lines: LineIndex;

  constructor(src: string, lines: LineIndex) {
    this.src = src;
    this.len = src.length;
    this.pos = 0;
    this.lines = lines;
  }

  /** 偏移对应的行列。 */
  positionOf(offset: number): LineCol {
    return this.lines.at(offset);
  }

  /** 抛出定位到 offset 的 XmlError。 */
  fail(offset: number, message: string): never {
    const { line, col } = this.lines.at(offset);
    throw new XmlError(message, line, col, offset);
  }

  eof(): boolean {
    return this.pos >= this.len;
  }

  /** offset 处的字符（单个 UTF-16 代码单元）；越界返回 undefined。 */
  at(offset: number): string | undefined {
    return offset >= 0 && offset < this.len ? this.src[offset] : undefined;
  }

  cur(): string | undefined {
    return this.at(this.pos);
  }

  startsWith(prefix: string, at: number = this.pos): boolean {
    return this.src.startsWith(prefix, at);
  }

  /** offset 处的码点；越界返回 -1。 */
  cpAt(offset: number): number {
    if (offset < 0 || offset >= this.len) return -1;
    const c = this.src.charCodeAt(offset);
    if (c >= 0xd800 && c <= 0xdbff && offset + 1 < this.len) {
      const d = this.src.charCodeAt(offset + 1);
      if (d >= 0xdc00 && d <= 0xdfff) return 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
    }
    return c;
  }

  /** 跳过 XML 空白（空格、制表符、换行、回车）。 */
  skipSpaces(): void {
    while (this.pos < this.len && isXmlSpace(this.src.charCodeAt(this.pos))) this.pos++;
  }

  /** 从当前位置读取名称并校验；kind 用于错误信息，如 "元素名"、"属性名"。 */
  readName(kind: string): string {
    const start = this.pos;
    let cp = this.cpAt(start);
    if (!isNameStartCodePoint(cp)) {
      this.fail(start, `${kind}非法：名称必须以字母、下划线或冒号开头，但此处是 ${describeChar(this.cur())}`);
    }
    let end = start + (cp > 0xffff ? 2 : 1);
    for (;;) {
      cp = this.cpAt(end);
      if (!isNameCodePoint(cp)) break;
      end += cp > 0xffff ? 2 : 1;
    }
    this.pos = end;
    return this.src.slice(start, end);
  }

  /** 名称之后只允许空白、输入结束或 allowed 中的字符，否则说明名称里混入了非法字符。 */
  checkNameEnd(kind: string, name: string, allowed: string): void {
    const c = this.cur();
    if (c === undefined || isXmlSpace(c.charCodeAt(0)) || allowed.includes(c)) return;
    this.fail(
      this.pos,
      `${kind} "${name}" 含有非法字符 ${describeChar(c)}（名称只能包含字母、数字、连字符、下划线、句点、冒号）`,
    );
  }

  /** 当前位置是 "&"：读取并解码实体引用或字符引用。where 用于错误信息，如 "文本"。 */
  readReference(where: string): string {
    const amp = this.pos;
    const src = this.src;
    if (this.at(amp + 1) === "#") return this.readCharReference(where);
    let end = amp + 1;
    let cp = this.cpAt(end);
    if (isNameStartCodePoint(cp)) {
      for (;;) {
        end += cp > 0xffff ? 2 : 1;
        cp = this.cpAt(end);
        if (!isNameCodePoint(cp)) break;
      }
    }
    if (end === amp + 1 || src[end] !== ";") {
      this.fail(
        amp,
        `裸露的 "&"：${where}中的 "${src.slice(amp, Math.min(end, this.len))}" 不是合法的实体引用或字符引用（如需表示 & 请写作 "&amp;"）`,
      );
    }
    const name = src.slice(amp + 1, end);
    const value = PREDEFINED_ENTITIES[name];
    if (value === undefined) {
      this.fail(
        amp,
        `未定义的实体 "&${name};"：本解析器只支持 &amp; &lt; &gt; &quot; &apos; 五个预定义实体与数字字符引用`,
      );
    }
    this.pos = end + 1;
    return value;
  }

  /** 当前位置是 "&#"：读取十进制或十六进制字符引用。 */
  private readCharReference(where: string): string {
    const amp = this.pos;
    let i = amp + 2;
    let radix = 10;
    if (this.src[i] === "x") {
      radix = 16;
      i++;
    }
    let value = -1;
    while (i < this.len) {
      const c = this.src.charCodeAt(i);
      const digit =
        c >= 0x30 && c <= 0x39
          ? c - 0x30
          : radix === 16 && c >= 0x41 && c <= 0x46
            ? c - 0x37
            : radix === 16 && c >= 0x61 && c <= 0x66
              ? c - 0x57
              : -1;
      if (digit < 0) break;
      value = value < 0 ? digit : Math.min(value * radix + digit, 0x110000);
      i++;
    }
    const ref = this.src.slice(amp, i);
    if (value < 0) {
      this.fail(amp, `非法的字符引用 "${ref}"：${where}中的字符引用在 "${radix === 16 ? "&#x" : "&#"}" 之后必须有数字`);
    }
    if (this.src[i] !== ";") this.fail(amp, `非法的字符引用 "${ref}"：字符引用必须以 ";" 结束`);
    this.pos = i + 1;
    if (!isXmlChar(value)) {
      const reason =
        value > 0x10ffff
          ? "超出了 Unicode 码点范围"
          : value >= 0xd800 && value <= 0xdfff
            ? "指向代理区，不是合法字符"
            : "不是 XML 1.0 允许的字符";
      this.fail(amp, `非法的字符引用 "${ref}"：${reason}`);
    }
    return String.fromCodePoint(value);
  }

  /** 当前位置是开引号：读取到匹配的结束引号为止，解码实体，并按 XML 规范把空白字符归一化为空格。 */
  private readQuotedValue(context: string, name: string, quote: string): string {
    const open = this.pos;
    const src = this.src;
    this.pos++;
    let out = "";
    let chunkStart = this.pos;
    while (this.pos < this.len) {
      const c = src.charCodeAt(this.pos);
      if (c === quote.charCodeAt(0)) {
        out += src.slice(chunkStart, this.pos);
        this.pos++;
        return out;
      }
      if (c === 0x3c) {
        // 后面再也找不到结束引号：真正的问题是漏写了结束引号，定位到开引号更有用。
        const closed = this.src.indexOf(quote, this.pos + 1);
        if (closed < 0) {
          this.fail(open, `${context}中的属性 "${name}" 的值没有结束的${quote === '"' ? "双引号" : "单引号"}`);
        }
        this.fail(this.pos, `${context}中的属性 "${name}" 的值里出现了裸露的 "<"（请写作 "&lt;"）`);
      }
      if (c === 0x26) {
        out += src.slice(chunkStart, this.pos);
        out += this.readReference(`属性 "${name}" 的值`);
        chunkStart = this.pos;
        continue;
      }
      if (c === 0x09 || c === 0x0a || c === 0x0d) {
        out += src.slice(chunkStart, this.pos);
        out += " ";
        this.pos += c === 0x0d && src.charCodeAt(this.pos + 1) === 0x0a ? 2 : 1;
        chunkStart = this.pos;
        continue;
      }
      this.pos++;
    }
    this.fail(open, `${context}中的属性 "${name}" 的值没有结束的${quote === '"' ? "双引号" : "单引号"}`);
  }

  /**
   * 读取属性列表，直到遇见 stopChars 中的字符（不消费它）为止。
   * context 用于错误信息，如 "起始标签 <a>"、"XML 声明"。
   */
  readAttributes(context: string, stopChars: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (;;) {
      this.skipSpaces();
      const c = this.cur();
      if (c === undefined) this.fail(this.pos, `${context}尚未结束，输入就已结束`);
      if (stopChars.includes(c)) return attrs;
      const nameStart = this.pos;
      const name = this.readName("属性名");
      this.checkNameEnd(`${context}中的属性名`, name, `=${stopChars}`);
      if (Object.hasOwn(attrs, name)) this.fail(nameStart, `${context}中的属性 "${name}" 重复出现`);
      this.skipSpaces();
      if (this.cur() !== "=") this.fail(this.pos, `${context}中的属性 "${name}" 缺少 "="`);
      this.pos++;
      this.skipSpaces();
      const quote = this.cur();
      if (quote !== '"' && quote !== "'") {
        this.fail(
          this.pos,
          `${context}中的属性 "${name}" 的值必须用双引号或单引号包住，但此处是 ${describeChar(quote)}`,
        );
      }
      setAttr(attrs, name, this.readQuotedValue(context, name, quote));
      const next = this.cur();
      if (next === undefined) this.fail(this.pos, `${context}尚未结束，输入就已结束`);
      if (isXmlSpace(next.charCodeAt(0)) || stopChars.includes(next)) continue;
      this.fail(this.pos, `${context}中的属性 "${name}" 之后缺少空格（此处是 ${describeChar(next)}）`);
    }
  }

  /** 读取一段文本，直到 "<" 或输入结束；解码实体引用，内容（含空白）原样保留。 */
  readText(): string {
    const src = this.src;
    let out = "";
    let chunkStart = this.pos;
    while (this.pos < this.len) {
      const c = src.charCodeAt(this.pos);
      if (c === 0x3c) break;
      if (c === 0x26) {
        out += src.slice(chunkStart, this.pos);
        out += this.readReference("文本");
        chunkStart = this.pos;
        continue;
      }
      if (c === 0x5d && this.startsWith("]]>")) {
        this.fail(this.pos, `文本中不允许出现 "]]>"（它只能作为 CDATA 节的结束；如需表示请写作 "]]&gt;"）`);
      }
      this.pos++;
    }
    return out + src.slice(chunkStart, this.pos);
  }

  /** 当前位置是 "<![CDATA["：读取到 "]]>" 为止，内容原样返回。 */
  readCdata(): string {
    const start = this.pos;
    const from = start + 9;
    const end = this.src.indexOf("]]>", from);
    if (end < 0) this.fail(start, `CDATA 节没有以 "]]>" 结束`);
    this.pos = end + 3;
    return this.src.slice(from, end);
  }

  /** 当前位置是 "<!--"：跳过整个注释（注释不进入语法树）。 */
  skipComment(): void {
    const start = this.pos;
    this.pos += 4;
    while (this.pos < this.len) {
      if (this.src.charCodeAt(this.pos) === 0x2d) {
        if (this.at(this.pos + 1) !== "-") {
          this.pos++;
          continue;
        }
        if (this.at(this.pos + 2) === ">") {
          this.pos += 3;
          return;
        }
        this.fail(this.pos, `注释内部不允许出现 "--"`);
      }
      this.pos++;
    }
    this.fail(start, `注释没有以 "-->" 结束`);
  }
}
