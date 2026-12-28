// parse-doc.ts — 把渲染出来的文本（Markdown 或 HTML）解析成文档模型，供 docx、pdf、pptx 排版。
// 两种来源：协议里先渲染成 md 的产物，或先渲染成 html（版式分片 + md 助手）的页面。只认常见的块与行内元素，
// 认不出的一律当普通文字，不丢内容。
import type { Block, Document, Run, Text } from "./doc-model.ts";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  times: "×", divide: "÷", deg: "°", plusmn: "±", sup2: "²", sup3: "³", frac12: "½", bull: "•", middot: "·",
  lsaquo: "‹", rsaquo: "›", euro: "€", yen: "¥", pound: "£", sect: "§", para: "¶", rarr: "→", larr: "←", harr: "↔",
  check: "✓", timesOp: "✗", le: "≤", ge: "≥", ne: "≠", infin: "∞", sum: "∑", radic: "√",
};

/** HTML 实体：命名的常见实体、十进制与十六进制编号。 */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] !== "#") return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1]?.toLowerCase() === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

const text = (value: string): Run[] => (value === "" ? [] : [{ text: value }]);
const joinRuns = (runs: readonly Run[]): Run[] => {
  const out: Run[] = [];
  for (const run of runs) {
    const last = out.at(-1);
    if (last !== undefined && last.bold === run.bold && last.italic === run.italic && last.code === run.code) last.text += run.text;
    else out.push({ ...run });
  }
  return out;
};

// ───────────── Markdown ─────────────

/** Markdown 的行内元素：粗体、斜体、代码、删除线、链接、图片、硬换行。 */
export function inlineMarkdown(source: string): Run[] {
  const runs: Run[] = [];
  const pattern = /(\*\*|__)(.+?)\1|(\*|_)(?=\S)(.+?)(?<=\S)\3|`([^`]+)`|~~(.+?)~~|!?\[([^\]]*)\]\([^)]*\)|\s{2}\n|<br\s*\/?>/gi;
  let at = 0;
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > at) runs.push(...text(decodeEntities(source.slice(at, index))));
    const [whole, boldMark, bold, , italic, code, strike, linked] = match;
    if (boldMark !== undefined) runs.push(...boldRuns(inlineMarkdown(bold ?? ""), "bold"));
    else if (italic !== undefined) runs.push(...boldRuns(inlineMarkdown(italic), "italic"));
    else if (code !== undefined) runs.push({ text: code, code: true });
    else if (strike !== undefined) runs.push(...text(decodeEntities(strike)));
    else if (linked !== undefined) runs.push(...(whole.startsWith("!") ? text(linked === "" ? "" : `［图片：${linked}］`) : text(decodeEntities(linked))));
    else runs.push({ text: "\n" });
    at = index + whole.length;
  }
  if (at < source.length) runs.push(...text(decodeEntities(source.slice(at))));
  return joinRuns(runs.map((run) => (run.text.includes("\n") ? run : run)));
}

function boldRuns(runs: readonly Run[], style: "bold" | "italic"): Run[] {
  return runs.map((run) => ({ ...run, [style]: true }));
}

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** 把 Markdown 解析成块。支持标题、段落、清单、表格、围栏代码、引用、分隔线。 */
export function markdownBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push({ kind: "paragraph", text: inlineMarkdown(paragraph.join("\n")) });
    paragraph = [];
  };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
    if (fence !== null) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").includes(fence[1] ?? "```")) body.push(lines[index] ?? ""), index += 1;
      blocks.push({ kind: "code", text: body.join("\n") });
      index += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      blocks.push({ kind: "heading", level: Math.min(4, heading[1]?.length ?? 1) as 1 | 2 | 3 | 4, text: inlineMarkdown(heading[2] ?? "") });
      index += 1;
      continue;
    }
    if (RULE.test(line)) { flush(); blocks.push({ kind: "rule" }); index += 1; continue; }
    if (TABLE_ROW.test(line) && index + 1 < lines.length && TABLE_SEP.test(lines[index + 1] ?? "")) {
      flush();
      const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
      const columns = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? "")) rows.push(cells(lines[index] ?? "")), index += 1;
      blocks.push({ kind: "table", columns, rows: rows.map((row) => columns.map((_, column) => row[column] ?? "")) });
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index] ?? "")) quoted.push(QUOTE.exec(lines[index] ?? "")?.[1] ?? ""), index += 1;
      blocks.push({ kind: "quote", text: inlineMarkdown(quoted.join("\n")) });
      continue;
    }
    if (BULLET.test(line) || ORDERED.test(line)) {
      flush();
      const ordered = ORDERED.test(line);
      const items: Text[] = [];
      const pattern = ordered ? ORDERED : BULLET;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const item = pattern.exec(current);
        if (item !== null) { items.push(inlineMarkdown(item[1] ?? "")); index += 1; continue; }
        // 续行：缩进的文字接在上一项后面
        const last = items.at(-1);
        if (/^\s{2,}\S/.test(current) && last !== undefined) {
          items[items.length - 1] = joinRuns([...(typeof last === "string" ? text(last) : last), { text: " " + current.trim() }]);
          index += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    if (line.trim() === "") { flush(); index += 1; continue; }
    paragraph.push(line);
    index += 1;
  }
  flush();
  return blocks;
}

// ───────────── HTML ─────────────

interface HtmlNode {
  tag: string;
  children: Array<HtmlNode | string>;
}

const VOID = new Set(["br", "hr", "img", "meta", "link", "input", "area", "base", "col", "embed", "source", "track", "wbr"]);
const SKIP = new Set(["style", "script", "svg", "noscript", "template", "iframe", "canvas"]);
const CONTAINERS = new Set(["html", "body", "div", "section", "article", "main", "aside", "nav", "header", "footer", "figure", "figcaption", "details", "summary", "span", "small", "label", "u", "s", "strike", "del", "ins", "sub", "sup", "mark", "abbr", "time", "font", "center", "fieldset", "form", "dd", "dt", "dl", "address"]);
const BLOCK_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "li", "table", "pre", "blockquote", "hr", "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "title", "br"]);

/** 宽容的 HTML 解析：只认标签的嵌套，属性值原样跳过；未闭合的标签在父节点结束时自动闭合。 */
export function parseHtml(source: string): HtmlNode {
  const root: HtmlNode = { tag: "#root", children: [] };
  const stack: HtmlNode[] = [root];
  const push = (child: HtmlNode | string) => { stack.at(-1)?.children.push(child); };
  const tokens = source.replace(/<!--[\s\S]*?-->|<!doctype[^>]*>/gi, "").matchAll(/<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:\s+[^\s=<>/"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>|([^<]+)|</g);
  for (const token of tokens) {
    const [whole, closing, openTag, attrs] = token;
    if (closing !== undefined) {
      const lower = closing.toLowerCase();
      for (let depth = stack.length - 1; depth > 0; depth -= 1) {
        if (stack[depth]?.tag === lower) { stack.length = depth; break; }
      }
    } else if (openTag !== undefined) {
      const tag = openTag.toLowerCase();
      const void_ = token[4] === "/" || VOID.has(tag);
      const attrsOf = (name: string) => new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs ?? "");
      const value = (name: string) => { const found = attrsOf(name); return found === null ? undefined : decodeEntities(found[1] ?? found[2] ?? found[3] ?? ""); };
      const node: HtmlNode = { tag, children: [] };
      (node as HtmlNode & { attrs?: Record<string, string | undefined> }).attrs = { href: value("href"), src: value("src"), alt: value("alt"), start: value("start") };
      push(node);
      // 不认识的容器（script、style、head…）也压栈，它们的内容才会留在自己名下，走块时整段跳过
      if (!void_) stack.push(node);
    } else if (whole !== undefined && whole !== "" && !whole.startsWith("<")) push(decodeEntities(whole));
  }
  return root;
}

type Rich = HtmlNode & { attrs?: Record<string, string | undefined> };

/** 行内内容 → 富文本。块级标签出现在行内位置时当作换行。 */
function inlineHtml(nodes: readonly (HtmlNode | string)[], style: Partial<Run> = {}): Run[] {
  const runs: Run[] = [];
  for (const node of nodes) {
    if (typeof node === "string") { runs.push({ text: collapse(node), ...style }); continue; }
    const rich = node as Rich;
    if (SKIP.has(node.tag)) continue;
    if (node.tag === "br") { runs.push({ text: "\n" }); continue; }
    if (node.tag === "img") { const alt = rich.attrs?.alt ?? ""; runs.push({ text: alt === "" ? "［图片］" : `［图片：${alt}］` }); continue; }
    if (node.tag === "hr") { runs.push({ text: "\n————————\n" }); continue; }
    if (BLOCK_TAGS.has(node.tag) && node.tag !== "br") { runs.push({ text: "\n" }, ...inlineHtml(node.children, style), { text: "\n" }); continue; }
    runs.push(...inlineHtml(node.children, {
      ...style,
      ...(node.tag === "strong" || node.tag === "b" ? { bold: true } : {}),
      ...(node.tag === "em" || node.tag === "i" ? { italic: true } : {}),
      ...(node.tag === "code" || node.tag === "kbd" || node.tag === "samp" ? { code: true } : {}),
    }));
  }
  return joinRuns(runs);
}

/** 网页里的空白折叠：连续空白并成一个空格，全角字符之间的空格去掉。 */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").replace(/([\u2e7f-\uffff]) (?=[\u2e7f-\uffff，。；：、！？）」])/g, "$1").replace(/ (?=[\u2e7f-\uffff，。；：、！？）」])/g, (space, after: string) => space);
}

const cellText = (node: HtmlNode): string => inlineHtml(node.children).map((run) => run.text).join("").replace(/\s*\n\s*/g, " ").trim();

/** HTML → 块。标题取 <title>；正文里第一个 h1 与它相同时不再单独成块。 */
export function htmlBlocks(source: string): { title?: string; blocks: Block[] } {
  const blocks: Block[] = [];
  let title: string | undefined;
  const plain = (runs: readonly Run[]): string => runs.map((run) => run.text).join("");
  const walk = (nodes: readonly (HtmlNode | string)[]): void => {
    const loose: Run[] = [];
    const flush = () => { if (loose.length > 0) blocks.push({ kind: "paragraph", text: joinRuns(loose).filter((run) => run.text.trim() !== "") }), loose.length = 0; };
    for (const node of nodes) {
      if (typeof node === "string") { if (node.trim() !== "") loose.push(...inlineHtml([node])); continue; }
      if (SKIP.has(node.tag)) continue;
      switch (node.tag) {
        case "head": {
          // 只取 <title>，其余（样式、元信息）不看
          for (const child of node.children) {
            if (typeof child !== "string" && child.tag === "title" && title === undefined) title = plain(inlineHtml(child.children));
          }
          break;
        }
        case "title": if (title === undefined) title = plain(inlineHtml(node.children)); break;
        case "p": case "dd": case "dt": { flush(); const runs = inlineHtml(node.children); if (runs.some((run) => run.text.trim() !== "")) blocks.push({ kind: "paragraph", text: runs }); break; }
        case "ul": case "ol": { flush(); blocks.push(listOf(node)); break; }
        case "table": { flush(); const table = tableOf(node); if (table !== undefined) blocks.push(table); break; }
        case "pre": { flush(); blocks.push({ kind: "code", text: inlineHtml(node.children).map((run) => run.text).join("").replace(/\n$/, "") }); break; }
        case "blockquote": { flush(); blocks.push({ kind: "quote", text: inlineHtml(node.children) }); break; }
        case "hr": { flush(); blocks.push({ kind: "rule" }); break; }
        case "li": { flush(); blocks.push(listOf({ tag: "ul", children: [node] })); break; }
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
          flush();
          blocks.push({ kind: "heading", level: Math.min(4, Number(node.tag[1])) as 1 | 2 | 3 | 4, text: inlineHtml(node.children) });
          break;
        }
        default: flush(); walk(node.children);
      }
    }
    flush();
  };
  walk(parseHtml(source).children);
  return { title, blocks };
}

type ListBlock = Extract<Block, { kind: "list" }>;

function listOf(node: HtmlNode): ListBlock {
  const items: Text[] = [];
  const plain = (value: Text): string => (typeof value === "string" ? value : value.map((run: Run) => run.text).join(""));
  for (const item of node.children) {
    if (typeof item === "string" || item.tag !== "li") continue;
    // 嵌套的清单并进这一项，用“；”隔开
    const own = item.children.filter((child) => typeof child === "string" || (child.tag !== "ul" && child.tag !== "ol"));
    const runs = inlineHtml(own).map((run) => ({ ...run, text: run.text.trim() === "" ? "" : run.text }));
    const nested = item.children.filter((child): child is HtmlNode => typeof child !== "string" && (child.tag === "ul" || child.tag === "ol")).flatMap((list) => listOf(list).items.map(plain));
    const joined = [...runs, ...(nested.length > 0 ? [{ text: `（${nested.join("；")}）` }] : [])];
    items.push(joinRuns(joined));
  }
  return { kind: "list", ordered: node.tag === "ol", items };
}

function tableOf(node: HtmlNode): Block | undefined {
  const rows = (region: HtmlNode | string): string[][] => typeof region === "string" ? [] : region.children.filter((child): child is HtmlNode => typeof child !== "string" && child.tag === "tr")
    .map((row) => row.children.filter((child): child is HtmlNode => typeof child !== "string" && (child.tag === "td" || child.tag === "th")).map(cellText));
  const sections = node.children.filter((child): child is HtmlNode => typeof child !== "string");
  const head: string[] | undefined = sections.filter((section) => section.tag === "thead").flatMap(rows)[0];
  const body: string[][] = [...sections.filter((section) => section.tag === "tbody" || section.tag === "tfoot").flatMap(rows), ...rows(node)];
  const all: string[][] = head === undefined ? body : [head, ...body];
  if (all.length === 0) return undefined;
  const width = Math.max(1, ...all.map((row) => row.length));
  const first = all[0] ?? [];
  const columns = Array.from({ length: width }, (_, index) => first[index] === undefined || first[index] === "" ? `列${index + 1}` : (first[index] ?? ""));
  const data = head === undefined ? all : all.slice(1);
  return { kind: "table", columns, rows: data.map((row) => Array.from({ length: width }, (_, index) => row[index] ?? "")) };
}

// ───────────── 入口 ─────────────

/** 文本里有块级 HTML 标签就按 HTML 解析，否则按 Markdown。标题：调用方给的优先，其次 <title>，再次是第一个一级标题；一级标题与标题相同时不再单独成块。 */
export function toDocument(template: string, fallbackTitle?: string): Document {
  const trimmed = template.replace(/^\uFEFF/, "").trim();
  const isHtml = /<(?:html|body|article|section|div|table|h[1-6]|p|ul|ol|li|pre|blockquote|head)\b/i.test(trimmed);
  const parsed = isHtml ? htmlBlocks(trimmed) : { title: undefined, blocks: markdownBlocks(trimmed) };
  const first = parsed.blocks[0];
  const firstHeading = first?.kind === "heading" && first.level === 1 ? first : undefined;
  const headingText = firstHeading === undefined ? "" : (typeof firstHeading.text === "string" ? firstHeading.text : firstHeading.text.map((run) => run.text).join(""));
  const title = fallbackTitle ?? parsed.title ?? (headingText !== "" ? headingText : undefined);
  const dropFirst = firstHeading !== undefined && title === headingText;
  return { ...(title === undefined ? {} : { title }), blocks: dropFirst ? parsed.blocks.slice(1) : parsed.blocks };
}
