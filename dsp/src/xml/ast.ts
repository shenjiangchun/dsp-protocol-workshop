// XML 子集解析器：语法树节点类型与解析错误。

/** 元素节点。元素名与属性名都原样保留（含命名空间前缀），不做命名空间解析。 */
export interface XmlElement {
  type: "element";
  /** 原样保留，可含命名空间前缀，如 "x:foo"。 */
  name: string;
  /** 属性名原样保留；属性值已完成实体解码。 */
  attrs: Record<string, string>;
  /** 保留顺序；文本节点与 CDATA 都归为 text。 */
  children: XmlNode[];
  /** 起始标签所在行，从 1 开始。 */
  line: number;
  /** 起始标签 "<" 所在列（按 Unicode 码点计），从 1 开始。 */
  col: number;
}

/** 文本节点：普通文本或 CDATA 节。普通文本已解码实体，空白原样保留；CDATA 内容原样保留。 */
export interface XmlText {
  type: "text";
  value: string;
  cdata: boolean;
}

export type XmlNode = XmlElement | XmlText;

/**
 * 解析失败时抛出的错误。line/col 指向出错的字符（列按 Unicode 码点计，从 1 开始），
 * offset 是同一位置在源字符串中的偏移（UTF-16 代码单元，可直接用于 String.prototype.slice）。
 */
export class XmlError extends Error {
  line: number;
  col: number;
  offset: number;

  constructor(message: string, line: number, col: number, offset: number) {
    super(`${message}（第 ${line} 行，第 ${col} 列）`);
    this.name = "XmlError";
    this.line = line;
    this.col = col;
    this.offset = offset;
  }
}
