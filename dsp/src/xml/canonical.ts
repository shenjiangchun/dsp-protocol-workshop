/**
 * 规范形式（决策 D175）：把一份 XML 折算成忽略排版、保留语义的文本，用来比较「两份协议是否只差排版」。
 * 标签之间的纯空白（缩进、换行、属性之间的空格）不参与比较；属性值、文本与 CDATA 里的空白原样保留——
 * 字符串字面量里的 'A  B' 改成 'A B' 会被认出来。
 */
import type { XmlElement, XmlNode } from "./ast.ts";
import { parseXml } from "./parser.ts";

const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function walk(node: XmlNode): string {
  if (node.type === "text") {
    // 纯空白文本是排版（缩进），不参与比较；其余文本（含内部的空白）原样保留。
    return /^\s*$/.test(node.value) ? "" : node.value;
  }
  const element = node as XmlElement;
  const attrs = Object.entries(element.attrs)
    .map(([name, value]) => ` ${name}="${esc(value)}"`)
    .join("");
  const kids = element.children.map(walk).join("");
  return `<${element.name}${attrs}>${kids}</${element.name}>`;
}

/** 解析失败时返回 undefined（调用方按“不同”处理，不吞改动）。 */
export function canonicalXml(source: string): string | undefined {
  try {
    return walk(parseXml(source));
  } catch {
    return undefined;
  }
}
