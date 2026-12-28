// 针对解析结果的查询辅助函数。

import type { XmlElement } from "./ast.ts";

// 只把 XML 规范定义的空白（空格、制表符、换行、回车）当作可修剪的空白；
// 不间断空格（U+00A0）等属于内容，不会被去掉。
const LEADING_WS = /^[ \t\r\n]+/;
const TRAILING_WS = /[ \t\r\n]+$/;

/** 第一个指定名字的子元素（只看直接子元素，按原样比较名称，含命名空间前缀）。 */
export function child(el: XmlElement, name: string): XmlElement | undefined {
  for (const node of el.children) {
    if (node.type === "element" && node.name === name) return node;
  }
  return undefined;
}

/** 全部指定名字的直接子元素，保持文档顺序。 */
export function children(el: XmlElement, name: string): XmlElement[] {
  const result: XmlElement[] = [];
  for (const node of el.children) {
    if (node.type === "element" && node.name === name) result.push(node);
  }
  return result;
}

/**
 * 拼接全部直接文本子节点的值。
 * - "trim"（默认）：只有普通文本时，把各段拼接后去掉首尾的 XML 空白；只要含有 CDATA 节点，就不做任何修剪。
 * - "raw"：原样拼接，不修剪。
 */
export function text(el: XmlElement, mode: "trim" | "raw" = "trim"): string {
  if (mode !== "trim" && mode !== "raw") throw new RangeError('text：mode 只能是 "trim" 或 "raw"');
  let value = "";
  let hasCdata = false;
  for (const node of el.children) {
    if (node.type !== "text") continue;
    value += node.value;
    if (node.cdata) hasCdata = true;
  }
  if (mode === "trim" && !hasCdata) return value.replace(LEADING_WS, "").replace(TRAILING_WS, "");
  return value;
}

/**
 * 深度优先（先序）遍历：先访问 el 本身，再依次进入各个子元素。
 * parents 是从根到直接父元素的链（不含当前节点），每次调用都是独立的数组，回调可以放心保存它；
 * 代价是每个节点复制一次父链，总耗时与"各节点深度之和"成正比。
 * 用显式栈实现，深层嵌套不会导致调用栈溢出。
 */
export function walk(el: XmlElement, visit: (node: XmlElement, parents: XmlElement[]) => void): void {
  interface Entry {
    el: XmlElement;
    depth: number;
  }
  const ancestors: XmlElement[] = [];
  const stack: Entry[] = [{ el, depth: 0 }];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) break;
    // 截断到当前深度后追加，ancestors[0..depth] 恰好是根到当前节点的链。
    ancestors.length = entry.depth;
    ancestors.push(entry.el);
    visit(entry.el, ancestors.slice(0, entry.depth));
    const kids = entry.el.children;
    const depth = entry.depth + 1;
    for (let i = kids.length - 1; i >= 0; i--) {
      const kid = kids[i];
      if (kid !== undefined && kid.type === "element") stack.push({ el: kid, depth });
    }
  }
}
