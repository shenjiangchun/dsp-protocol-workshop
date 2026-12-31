// 加载时读属性与正文的辅助函数：load.ts 与 load-query.ts 共用。属性按形状表（shape.ts）转换，形状不合法的值不填。

import type { XmlElement } from "../xml/index.ts";
import { text } from "../xml/index.ts";
import type { NamedText } from "./model.ts";
import { parseDuration, parseMemoryMb, parseRate, parseSortKeys, splitList } from "./model.ts";
import { attrSpec } from "./shape.ts";
import type { AttrSpec } from "./shape.ts";
import { elementKids } from "./structure.ts";
import type { ShapeContext } from "./structure.ts";

export function at(el: XmlElement, path: string): { path: string; line: number } {
  return { path, line: el.line };
}

/** 正文：拼接全部文本与 CDATA，去掉首尾空白。 */
export function TX(el: XmlElement): string {
  return text(el, "raw").trim();
}

export function named(el: XmlElement, path: string): NamedText {
  return { name: el.attrs.name ?? "", value: TX(el), ...at(el, path) };
}

/** 按形状表的词法转换属性值；枚举取值不合法时返回 undefined（不填）。 */
export function convert(spec: AttrSpec, value: string): unknown {
  switch (spec.kind) {
    case "int": return Number(value);
    case "bool": return value === "true" || value === "1";
    case "duration": return parseDuration(value);
    case "rate": return parseRate(value);
    case "memory": return parseMemoryMb(value);
    case "refs": case "cols": case "joincols": case "words": return splitList(value);
    case "sort": return parseSortKeys(splitList(value));
    case "between": {
      const pair = splitList(value).map(Number);
      return pair.length === 2 && pair.every((n) => !Number.isNaN(n)) ? pair : undefined;
    }
    case "enum": return spec.values.includes(value) ? value : undefined;
    default: return value;
  }
}

export type FieldRef<T> = (keyof T & string) | `${string}:${keyof T & string}`;

/**
 * 按形状表把 el 的属性填进 base 并返回它。每一项写属性名，属性名与字段名不同时写 "属性名:字段名"（如 "timeout:timeoutMs"）。
 * 没写、为空或不合法的属性不填，base 保持默认值。
 */
export function shape<T extends object>(base: T, el: XmlElement, local: string, fields: readonly FieldRef<T>[], parent?: string): T {
  const out = base as Record<string, unknown>;
  for (const entry of fields) {
    const [attr = "", field = attr] = entry.split(":");
    const value = el.attrs[attr];
    const spec = attrSpec(local, attr, parent);
    if (value === undefined || value === "" || spec === undefined) continue;
    const converted = convert(spec, value);
    if (converted !== undefined) out[field] = converted;
  }
  return base;
}

/** el 名为 name 的第一个子元素的正文；没有时返回空串。parent 是 el 的元素名。 */
export function childText(ctx: ShapeContext, el: XmlElement, path: string, parent: string, name: string): string {
  for (const kid of elementKids(ctx, el, path, parent)) {
    if (kid.local === name) return TX(kid.el);
  }
  return "";
}
