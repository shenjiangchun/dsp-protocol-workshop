// Markdown 子集 → HTML 片段。
//
// 给 html 目标里的 md 助手用：把一份 Markdown（通常是 md 渲染步骤或大模型步骤的产物）变成安全的 HTML 片段。
// 支持：标题、段落、有序与无序清单（可嵌套）、引用、围栏代码、分隔线、表格、行内代码、强调、删除线、链接、图片、自动链接、硬换行。
// 不支持：原始 HTML（按文字显示）、缩进代码块、脚注等扩展。
// 所有文字都转义；链接与图片的地址只接受 http、https、mailto、站内相对路径，图片另接受 base64 的 data:image。

import { escapeHtml } from "./escape.ts";

const SAFE_SCHEME = /^(?:https?:|mailto:)/i;
const DATA_IMAGE = /^data:image\/(?:png|gif|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;

type Align = "left" | "center" | "right" | null;

/** 一处行内语法解析出的结果：HTML 与结束位置。 */
type Hit = [string, number];

const RE_HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RE_HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const RE_QUOTE = /^ {0,3}>\s?(.*)$/;
const RE_ITEM = /^(\s*)([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const RE_INDENTED = /^(?:\t| {2,})(.*)$/;
const RE_BLANK = /^\s*$/;

/** 地址是否安全：去掉转义后，协议只认 http、https、mailto（图片另加 base64 的 data:image），没有协议的相对地址放行。 */
function safeUrl(raw: string, image: boolean): string | null {
  const url = raw.replace(/\\([!-/:-@[-`{-~])/g, "$1").trim();
  if (url === "" || /[\s<>"'`\\\u0000-\u001f\u007f]/.test(url)) return null;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (scheme === null) return url;
  if (SAFE_SCHEME.test(url) || (image && DATA_IMAGE.test(url))) return url;
  return null;
}

/** 按行切分单元格：行首行尾各一个竖线不算，反斜杠转义的竖线不算。 */
function splitCells(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/** 表格的第二行（对齐行）：返回每列的对齐方式；不是对齐行返回 null。 */
function delimiterOf(line: string): Align[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return null;
  const cells = splitCells(line);
  const aligns: Align[] = [];
  for (const cell of cells) {
    if (/^:-+:$/.test(cell)) aligns.push("center");
    else if (/^-+:$/.test(cell)) aligns.push("right");
    else if (/^:-+$/.test(cell)) aligns.push("left");
    else if (/^-+$/.test(cell)) aligns.push(null);
    else return null;
  }
  return aligns;
}

/** 新块的开始行：标题、围栏、分隔线、引用、清单条目。 */
function isBlockStart(line: string): boolean {
  return RE_HEADING.test(line) || RE_FENCE.test(line) || RE_HR.test(line) || /^ {0,3}>/.test(line) || RE_ITEM.test(line);
}

function isTableStart(lines: string[], i: number): boolean {
  return i + 1 < lines.length && lines[i]?.includes("|") === true && delimiterOf(lines[i + 1] as string) !== null;
}

// ───────────── 行内 ─────────────

function charAt(text: string, i: number): string {
  return text[i] ?? "";
}

/** 找到与 start 处的 "[" 配对的 "]"（跳过转义与嵌套）。没有返回 -1。 */
function bracketEnd(text: string, start: number): number {
  let depth = 0;
  for (let j = start + 1; j < text.length; j += 1) {
    const ch = charAt(text, j);
    if (ch === "\\") j += 1;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      if (depth === 0) return j;
      depth -= 1;
    }
  }
  return -1;
}

/** 找到与 start 处的 "(" 配对的 ")"（跳过转义与嵌套）。没有返回 -1。 */
function parenEnd(text: string, start: number): number {
  let depth = 0;
  for (let j = start + 1; j < text.length; j += 1) {
    const ch = charAt(text, j);
    if (ch === "\\") j += 1;
    else if (ch === "(") depth += 1;
    else if (ch === ")") {
      if (depth === 0) return j;
      depth -= 1;
    }
  }
  return -1;
}

/** 链接目标 "(地址 标题)" 里的地址与标题。 */
function splitDest(dest: string): { url: string; title: string } {
  const text = dest.trim();
  if (text.startsWith("<")) {
    const end = text.indexOf(">");
    return end < 0 ? { url: text.slice(1), title: "" } : { url: text.slice(1, end), title: text.slice(end + 1).trim().replace(/^["'(]|["')]$/g, "") };
  }
  const m = /^(\S*)(?:\s+([\s\S]*))?$/.exec(text);
  return { url: m?.[1] ?? "", title: (m?.[2] ?? "").trim().replace(/^["'(]|["')]$/g, "") };
}

/** 链接与图片共用的解析：start 处是 "["（链接）或 "!"（图片）。 */
function linkAt(text: string, start: number, image: boolean): Hit | null {
  const labelStart = image ? start + 2 : start + 1;
  const close = bracketEnd(text, labelStart - 1);
  if (close < 0 || charAt(text, close + 1) !== "(") return null;
  const end = parenEnd(text, close + 1);
  if (end < 0) return null;
  const label = text.slice(labelStart, close);
  const { url, title } = splitDest(text.slice(close + 2, end));
  const safe = safeUrl(url, image);
  const after = end + 1;
  const attrs = ` src="${escapeHtml(safe ?? "")}"` + (title !== "" ? ` title="${escapeHtml(title)}"` : "");
  if (image) {
    const alt = label.replace(/\\([!-/:-@[-`{-~])/g, "$1").replace(/[`*_[\]!<>"&]/g, "");
    // 地址不安全时只留说明文字，不输出图片。
    return [safe === null ? escapeHtml(alt) : `<img${attrs} alt="${escapeHtml(alt)}">`, after];
  }
  if (safe === null) return [renderInline(label), after];
  const external = /^[a-z][a-z0-9+.-]*:/i.test(safe);
  return [`<a href="${escapeHtml(safe)}"${title !== "" ? ` title="${escapeHtml(title)}"` : ""}${external ? ' rel="noopener noreferrer"' : ""}>${renderInline(label)}</a>`, after];
}

/** 自动链接：<地址> 或 <邮箱>。地址必须带协议（否则 <script> 这样的标签名也会被当成链接）。 */
function autolinkAt(text: string, start: number): Hit | null {
  const end = text.indexOf(">", start + 1);
  if (end < 0) return null;
  const inner = text.slice(start + 1, end);
  if (inner === "" || /[\s<>]/.test(inner)) return null;
  const email = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(inner);
  if (!email && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(inner)) return null;
  const url = email ? `mailto:${inner}` : safeUrl(inner, false);
  if (url === null) return null;
  return [`<a href="${escapeHtml(url)}" rel="noopener noreferrer">${escapeHtml(inner)}</a>`, end + 1];
}

/** 强调类定界符：*斜体*、**粗体**、__粗体__、~~删除线~~。 */
function delimited(text: string, start: number, marker: string, tag: string): Hit | null {
  const from = start + marker.length;
  if (/\s/.test(charAt(text, from))) return null;
  // 下划线写法两侧不能紧挨字母数字：snake_case_name 不是强调。
  if (marker === "_" && /[0-9A-Za-z]/.test(charAt(text, start - 1))) return null;
  let j = from;
  while (j < text.length) {
    const ch = charAt(text, j);
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(j))?.[0] ?? "`";
      const close = text.indexOf(run, j + run.length);
      j = close < 0 ? text.length : close + run.length;
      continue;
    }
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (text.startsWith(marker, j) && !/\s/.test(charAt(text, j - 1)) && charAt(text, j + marker.length) !== marker) {
      if (marker === "_" && /[0-9A-Za-z]/.test(charAt(text, j + marker.length))) return null;
      return [`<${tag}>${renderInline(text.slice(from, j))}</${tag}>`, j + marker.length];
    }
    j += 1;
  }
  return null;
}

/** 行内语法 → HTML。换行保留；行尾两个空格是硬换行。 */
export function renderInline(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = charAt(text, i);
    if (ch === "\\") {
      const next = charAt(text, i + 1);
      if (/[!-/:-@[-`{-~]/.test(next)) {
        out += escapeHtml(next);
        i += 2;
      } else if (next === "" || next === "\n") {
        // 行尾反斜杠：硬换行。
        out += "<br>\n";
        i += next === "" ? 1 : 2;
      } else {
        out += "\\";
        i += 1;
      }
      continue;
    }
    if (ch === "\n") {
      out = out.endsWith("  ") ? `${out.slice(0, -2)}<br>\n` : `${out}\n`;
      i += 1;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))?.[0] ?? "`";
      const close = text.indexOf(run, i + run.length);
      if (close >= 0) {
        out += `<code>${escapeHtml(text.slice(i + run.length, close))}</code>`;
        i = close + run.length;
      } else {
        out += escapeHtml(run);
        i += run.length;
      }
      continue;
    }
    let hit: Hit | null = null;
    if (ch === "!" && charAt(text, i + 1) === "[") hit = linkAt(text, i, true);
    else if (ch === "[") hit = linkAt(text, i, false);
    else if (ch === "<") hit = autolinkAt(text, i);
    else if (text.startsWith("~~", i)) hit = delimited(text, i, "~~", "del");
    else if (text.startsWith("**", i)) hit = delimited(text, i, "**", "strong");
    else if (text.startsWith("__", i)) hit = delimited(text, i, "__", "strong");
    else if (ch === "*" || ch === "_") hit = delimited(text, i, ch, "em");
    if (hit !== null) {
      out += hit[0];
      i = hit[1];
      continue;
    }
    out += escapeHtml(ch);
    i += 1;
  }
  return out;
}

// ───────────── 块 ─────────────

/** 一个清单条目的正文：只有一段时直接放进 li，否则里面再分块（嵌套清单、代码块等）。 */
function renderItem(content: string[]): string {
  while (content.length > 0 && RE_BLANK.test(content[content.length - 1] as string)) content.pop();
  const blocks = renderBlocks(content);
  const only = blocks.length === 1 ? blocks[0] : undefined;
  const m = only === undefined ? null : /^<p>([\s\S]*)<\/p>$/.exec(only);
  return `<li>${m === null ? `\n${blocks.join("\n")}\n` : m[1]}</li>`;
}

function renderTable(lines: string[], header: string[], aligns: Align[], start: number): [string, number] {
  const rows: string[][] = [];
  let i = start;
  while (i < lines.length && !RE_BLANK.test(lines[i] as string) && (lines[i]?.includes("|") ?? false)) {
    rows.push(splitCells(lines[i] as string));
    i += 1;
  }
  const cell = (tag: string, text: string, index: number): string => {
    const align = aligns[index];
    const style = align === undefined || align === null ? "" : ` style="text-align:${align}"`;
    return `<${tag}${style}>${renderInline(text)}</${tag}>`;
  };
  // 单元格数与表头不一致时：多的丢弃，少的补空。
  const row = (cells: string[], tag: string): string => `<tr>${header.map((_, index) => cell(tag, cells[index] ?? "", index)).join("")}</tr>`;
  const head = header.map((text, index) => cell("th", text, index)).join("");
  const out = [`<table>`, `<thead>`, `<tr>${head}</tr>`, `</thead>`];
  if (rows.length > 0) {
    out.push("<tbody>", ...rows.map((cells) => row(cells, "td")), "</tbody>");
  }
  out.push("</table>");
  return [out.join("\n"), i];
}

/** 一组行 → 一组块级 HTML。 */
function renderBlocks(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (RE_BLANK.test(line)) {
      i += 1;
      continue;
    }
    const heading = RE_HEADING.exec(line);
    if (heading !== null) {
      const level = heading[1]?.length ?? 1;
      out.push(`<h${level}>${renderInline(heading[2] ?? "")}</h${level}>`);
      i += 1;
      continue;
    }
    if (RE_HR.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }
    const fence = RE_FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      const close = new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}\\s*$`);
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !close.test(lines[i] as string)) {
        body.push(lines[i] as string);
        i += 1;
      }
      // 没有闭合的围栏：到末尾为止。
      if (i < lines.length) i += 1;
      const lang = fence[2] ?? "";
      out.push(`<pre><code${lang === "" ? "" : ` class="language-${escapeHtml(lang)}"`}>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && !RE_BLANK.test(lines[i] as string)) {
        const quoted = RE_QUOTE.exec(lines[i] as string);
        inner.push(quoted?.[1] ?? (lines[i] as string));
        i += 1;
      }
      out.push(`<blockquote>\n${renderBlocks(inner).join("\n")}\n</blockquote>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      const header = splitCells(line);
      const aligns = delimiterOf(lines[i + 1] as string) ?? [];
      if (header.length === aligns.length && header.length > 0) {
        const [table, next] = renderTable(lines, header, aligns, i + 2);
        out.push(table);
        i = next;
        continue;
      }
    }
    const item = RE_ITEM.exec(line);
    if (item !== null) {
      const ordered = /[0-9]/.test(item[2] ?? "");
      // 换了项目符号就是另一个清单。
      const bullet = ordered ? "" : (item[2] ?? "");
      const start = ordered ? Number((item[2] ?? "1").slice(0, -1)) : 1;
      const items: string[] = [];
      while (i < lines.length) {
        const m = RE_ITEM.exec(lines[i] as string);
        if (m === null || /[0-9]/.test(m[2] ?? "") !== ordered || (!ordered && m[2] !== bullet)) break;
        // 内容起始列：条目自己的缩进加上记号与其后的空白。续行去掉等量缩进后交给内层解析，嵌套清单因此是相对缩进。
        const contentIndent = (m[1]?.length ?? 0) + (m[2]?.length ?? 0) + (m[3] === "" ? 1 : m[3]?.length ?? 1);
        const content: string[] = [m[4] ?? ""];
        i += 1;
        while (i < lines.length) {
          const next = lines[i] as string;
          if (RE_BLANK.test(next)) {
            const after = lines[i + 1];
            const afterItem = after === undefined ? null : RE_ITEM.exec(after);
            const sameList = afterItem !== null && /[0-9]/.test(afterItem[2] ?? "") === ordered;
            if (sameList) {
              i += 1;
              continue;
            }
            if (after !== undefined && RE_INDENTED.test(after)) {
              content.push("");
              i += 1;
              continue;
            }
            break;
          }
          if (RE_INDENTED.test(next)) {
            const leading = next.length - next.trimStart().length;
            content.push(next.slice(Math.min(contentIndent, leading)));
            i += 1;
            continue;
          }
          if (isBlockStart(next) || isTableStart(lines, i)) break;
          // 段落的偷懒续行：保留行尾空格，硬换行靠它。
          content.push(next.trimStart());
          i += 1;
        }
        items.push(renderItem(content));
      }
      const tag = ordered ? "ol" : "ul";
      const attr = ordered && start !== 1 ? ` start="${start}"` : "";
      out.push(`<${tag}${attr}>\n${items.join("\n")}\n</${tag}>`);
      continue;
    }
    // 段落的各行只去行首缩进：行尾的两个空格是硬换行。
    const para: string[] = [line.trimStart()];
    i += 1;
    while (i < lines.length && !RE_BLANK.test(lines[i] as string) && !isBlockStart(lines[i] as string) && !isTableStart(lines, i)) {
      para.push((lines[i] as string).trimStart());
      i += 1;
    }
    out.push(`<p>${renderInline(para.join("\n"))}</p>`);
  }
  return out;
}

/** Markdown 文本 → HTML 片段。 */
export function markdownToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return renderBlocks(lines).join("\n");
}
