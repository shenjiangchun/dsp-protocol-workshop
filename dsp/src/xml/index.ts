// XML 子集解析器统一导出。

export type { XmlElement, XmlText, XmlNode } from "./ast.ts";
export { XmlError } from "./ast.ts";
export { parseXml, DEFAULT_MAX_BYTES } from "./parser.ts";
export type { XmlParseOptions } from "./parser.ts";
export { child, children, text, walk } from "./query.ts";
