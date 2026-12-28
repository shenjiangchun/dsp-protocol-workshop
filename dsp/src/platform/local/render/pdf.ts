// pdf.ts — 把文档模型排成 PDF（自带写入器，不引第三方库）：标题、各级小标题、段落、清单、表格、代码块、引用、分隔线，页脚页码。
// 西文用 PDF 标准字体 Helvetica / Courier（不内嵌），中文用预定义的 CID 字体 STSong-Light（Adobe-GB1，UniGB-UCS2-H 编码，也不内嵌），
// 阅读器用系统里的中文字体显示；粗体中文用描边模拟。
import { displayWidth, type Block, type Document, type Run, type Text } from "./doc-model.ts";

export interface PdfOptions {
  pageSize?: "A4" | "A3" | "letter";
  orientation?: "portrait" | "landscape";
}

const PAGE_SIZES: Record<"A4" | "A3" | "letter", readonly [number, number]> = { A4: [595.28, 841.89], A3: [841.89, 1190.55], letter: [612, 792] };
const MARGIN = 56.7;
const FOOT = 36;

// Helvetica 与 Helvetica-Bold 的字宽（AFM，千分之一 em），对应 ASCII 32 到 126。
const HELV: readonly number[] = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_BOLD: readonly number[] = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
/** 中文里按半宽排版的几个标点。 */
const HALF_WIDTH = new Set(["\u00b7", "\u2018", "\u2019", "\u201c", "\u201d"]);

export interface Style {
  size: number;
  bold: boolean;
  code: boolean;
  color: string;
}

/** 一个字符的宽度（em 的千分之一）。 */
export function charWidth(char: string, style: Style): number {
  const code = char.codePointAt(0) ?? 0;
  if (style.code) return 600;
  if (code < 0x20) return 0;
  if (code < 0x7f) return (style.bold ? HELV_BOLD : HELV)[code - 32] ?? 556;
  if (code < 0x100) return 556;
  return HALF_WIDTH.has(char) ? 500 : 1000;
}

export const measure = (text: string, style: Style): number => (Array.from(text).reduce((sum, char) => sum + charWidth(char, style), 0) / 1000) * style.size;

/** 原子：折行时不可再分的最小单位。一个汉字、一个西文单词或数字串、一个空格、一个换行。 */
export interface Atom {
  text: string;
  width: number;
  style: Style;
}

const WORD = /\n|[A-Za-z0-9_\-.:/@%#,+()\[\]{}<>=!?*'"\\]+|\s|[^\s]/g;

export function atoms(text: Text, base: Style): Atom[] {
  const runs: readonly Run[] = typeof text === "string" ? [{ text }] : text;
  const out: Atom[] = [];
  for (const run of runs) {
    const style: Style = { ...base, bold: base.bold || run.bold === true, code: base.code || run.code === true };
    for (const piece of run.text.match(WORD) ?? []) out.push(piece === "\n" ? { text: "\n", width: 0, style } : { text: piece, width: measure(piece, style), style });
  }
  return out;
}

/** 不能出现在行首的收尾标点：遇到它们时宁可略超宽也不折行。 */
const NO_LINE_START = /^[\uff0c\u3002\u3001\uff1b\uff1a\uff1f\uff01\uff09\u3011\u300b\u300d\u300f%\u2026.,;:!?)\]]/;

/** 按宽度折行。西文单词不拆开；换行处的空格丢掉；收尾标点不落到行首。 */
export function wrap(list: readonly Atom[], maxWidth: number): Atom[][] {
  const lines: Atom[][] = [];
  let line: Atom[] = [];
  let width = 0;
  for (const atom of list) {
    if (atom.text === "\n") { lines.push(line); line = []; width = 0; continue; }
    if (width + atom.width > maxWidth && line.length > 0 && !/^\s/.test(atom.text) && !NO_LINE_START.test(atom.text)) {
      lines.push(line.filter((kept) => !/^\s$/.test(kept.text)));
      line = [];
      width = 0;
    }
    if (line.length === 0 && /^\s$/.test(atom.text)) continue;
    line.push(atom);
    width += atom.width;
  }
  lines.push(line.filter((kept) => !/^\s$/.test(kept.text)));
  return lines;
}

// ───────────── PDF 底层 ─────────────

class Pdf {
  readonly objects: string[] = [];

  add(body: string): void { this.objects.push(body); }

  bytes(): Uint8Array {
    const encoder = new TextEncoder();
    // 文件头第二行是四个高位字节（声明二进制），所以要按字节拼，不能整体按 UTF-8 编码
    const chunks: Uint8Array[] = [new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])];
    const offsets: number[] = [];
    let length = chunks[0]?.length ?? 0;
    this.objects.forEach((body, index) => {
      offsets.push(length);
      const chunk = encoder.encode(`${index + 1} 0 obj\n${body}\nendobj\n`);
      chunks.push(chunk);
      length += chunk.length;
    });
    const start = length;
    chunks.push(encoder.encode(`xref\n0 ${this.objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${this.objects.length + 1} /Root 1 0 R /Info 2 0 R >>\nstartxref\n${start}\n%%EOF\n`));
    const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let at = 0;
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
    return out;
  }
}

/** 文本运算里的字串：全 ASCII 用字面串（转义括号与反斜杠），否则用 UTF-16BE 的十六进制串（UniGB-UCS2-H 按 UCS-2 取 CID）。 */
function pdfString(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return `(${text.replace(/[\\()]/g, (char) => `\\${char}`)})`;
  let hex = "";
  for (let index = 0; index < text.length; index += 1) hex += text.charCodeAt(index).toString(16).padStart(4, "0");
  return `<${hex}>`;
}

/** 文档信息里的文本：UTF-16BE 带字节序标记。 */
function pdfTextString(text: string): string {
  return `<FEFF${Array.from(text).map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")).join("")}>`;
}

const latinFont = (style: Style): string => (style.code ? "/F5" : style.bold ? "/F2" : "/F1");

/** 十六进制颜色转成 PDF 的 rgb / RG 三个操作数。 */
function color(hex: string, operator: "rg" | "RG"): string {
  const value = hex.replace("#", "");
  const part = (at: number): number => parseInt(value.slice(at, at + 2), 16) / 255;
  return `${part(0).toFixed(4)} ${part(2).toFixed(4)} ${part(4).toFixed(4)} ${operator}`;
}

/** 用四段贝塞尔画一个实心圆（项目符号），不依赖字体。 */
function circle(cx: number, cy: number, r: number): string {
  const k = r * 0.5523;
  const n = (value: number): string => value.toFixed(2);
  return `${n(cx - r)} ${n(cy)} m ${n(cx - r)} ${n(cy + k)} ${n(cx - k)} ${n(cy + r)} ${n(cx)} ${n(cy + r)} c ${n(cx + k)} ${n(cy + r)} ${n(cx + r)} ${n(cy + k)} ${n(cx + r)} ${n(cy)} c ${n(cx + r)} ${n(cy - k)} ${n(cx + k)} ${n(cy - r)} ${n(cx)} ${n(cy - r)} c ${n(cx - k)} ${n(cy - r)} ${n(cx - r)} ${n(cy - k)} ${n(cx - r)} ${n(cy)} c f`;
}

/** 画一行：按字体切换分段写出 Tj；粗体中文用填充加描边模拟。 */
function showLine(stream: string[], line: readonly Atom[], x: number, y: number): void {
  if (line.length === 0) return;
  stream.push("BT", `1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm`, color(line[0]?.style.color ?? "000000", "rg"));
  let font = "";
  let size = 0;
  let buffer = "";
  const use = (name: string, atom: Atom): void => {
    if (name === font && atom.style.size === size) return;
    if (buffer !== "") stream.push(`${pdfString(buffer)} Tj`);
    buffer = "";
    font = name;
    size = atom.style.size;
    stream.push(name === "/F3" && atom.style.bold ? "2 Tr" : "0 Tr");
    if (name === "/F3") stream.push(`${(size * 0.03).toFixed(2)} w`);
    stream.push(`${font} ${size.toFixed(2)} Tf`);
  };
  for (const atom of line) {
    for (const piece of atom.text.match(/[\x00-\x7f]+|[^\x00-\x7f]+/g) ?? []) {
      use(/[^\x00-\x7f]/.test(piece) ? "/F3" : latinFont(atom.style), atom);
      buffer += piece;
    }
  }
  if (buffer !== "") stream.push(`${pdfString(buffer)} Tj`);
  stream.push("ET");
}

// ───────────── 排版 ─────────────

interface Page {
  width: number;
  height: number;
  contentWidth: number;
  pages: string[][];
  stream: string[];
  y: number;
}

const room = (page: Page): number => page.y - MARGIN - FOOT;
const newPage = (page: Page): void => { page.pages.push([...page.stream]); page.stream.length = 0; page.y = page.height - MARGIN; };
const ensure = (page: Page, height: number): void => { if (room(page) < height) newPage(page); };

const LINE = 17.6;
const GAP = 8;
const BODY: Style = { size: 11, bold: false, code: false, color: "14213D" };

function drawLines(page: Page, lines: readonly Atom[][], x: number, lineHeight: number, hang = 0): void {
  lines.forEach((line, index) => {
    ensure(page, lineHeight);
    page.y -= lineHeight;
    showLine(page.stream, line, x + (index === 0 ? 0 : hang), page.y + lineHeight * 0.24);
  });
}

function heading(page: Page, level: number, text: Text): void {
  const size = [0, 16, 13.5, 12, 11.5][level] ?? 12;
  const style: Style = { size, bold: true, code: false, color: level === 1 ? "1F4E8C" : "14213D" };
  const lineHeight = size * 1.5;
  page.y -= level === 1 ? 10 : 6;
  ensure(page, lineHeight + LINE * 2);
  drawLines(page, wrap(atoms(text, style), page.contentWidth), MARGIN, lineHeight);
  if (level === 1) {
    page.stream.push("0.12 0.31 0.55 RG", "0.8 w", `${MARGIN} ${page.y.toFixed(2)} m ${(MARGIN + page.contentWidth).toFixed(2)} ${page.y.toFixed(2)} l S`);
    page.y -= 6;
  }
  page.y -= 6;
}

function table(page: Page, block: Extract<Block, { kind: "table" }>): void {
  const count = Math.max(1, block.columns.length);
  const style: Style = { size: 9.5, bold: false, code: false, color: "14213D" };
  const head: Style = { ...style, bold: true };
  const weights = Array.from({ length: count }, (_, column) => Math.max(4, displayWidth(block.columns[column] ?? "") / 2, ...block.rows.map((row) => displayWidth(row[column] ?? "") / 2)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const widths = weights.map((weight) => ((weight / total) * page.contentWidth));
  const pad = 5;
  const lineHeight = 13.5;
  const drawRow = (cells: readonly string[], cellStyle: Style, shade: string): number => {
    const wrapped = cells.map((cell, column) => wrap(atoms(cell, cellStyle), (widths[column] ?? 0) - pad * 2));
    const height = Math.max(...wrapped.map((lines) => lines.length)) * lineHeight + pad * 2;
    const top = page.y;
    page.stream.push(shade, `${MARGIN.toFixed(2)} ${(top - height).toFixed(2)} ${page.contentWidth.toFixed(2)} ${height.toFixed(2)} re f`);
    let x = MARGIN;
    cells.forEach((_, column) => {
      const lines = wrapped[column] ?? [];
      const first = top - pad - lineHeight * 0.78;
      lines.forEach((line, index) => showLine(page.stream, line, x + pad, first - index * lineHeight));
      x += widths[column] ?? 0;
    });
    let grid = MARGIN;
    widths.forEach((width) => { grid += width; page.stream.push(`${grid.toFixed(2)} ${(top - height).toFixed(2)} m ${grid.toFixed(2)} ${top.toFixed(2)} l S`); });
    page.stream.push(`${MARGIN.toFixed(2)} ${(top - height).toFixed(2)} m ${(MARGIN + page.contentWidth).toFixed(2)} ${(top - height).toFixed(2)} l S`, `${MARGIN.toFixed(2)} ${top.toFixed(2)} m ${(MARGIN + page.contentWidth).toFixed(2)} ${top.toFixed(2)} l S`);
    page.y = top - height;
    return height;
  };
  const HEAD_SHADE = "0.86 0.90 0.95 rg";
  const EVEN_SHADE = "0.97 0.97 0.98 rg";
  page.stream.push("0.82 0.84 0.89 RG", "0.5 w");
  drawRow(block.columns, head, HEAD_SHADE);
  block.rows.forEach((cells, index) => {
    // 放不下就换页，新页上重画表头
    const lines = Math.max(...cells.map((cell, column) => wrap(atoms(cell, style), (widths[column] ?? 0) - pad * 2).length));
    if (room(page) < lines * lineHeight + pad * 2 + 20) { newPage(page); page.stream.push("0.82 0.84 0.89 RG", "0.5 w"); drawRow(block.columns, head, HEAD_SHADE); }
    drawRow(cells, style, index % 2 === 0 ? EVEN_SHADE : "1 1 1 rg");
  });
  page.y -= 10;
}

function renderBlock(page: Page, block: Block): void {
  switch (block.kind) {
    case "heading": heading(page, block.level, block.text); break;
    case "paragraph":
      drawLines(page, wrap(atoms(block.text, BODY), page.contentWidth), MARGIN, LINE);
      page.y -= GAP;
      break;
    case "list": {
      const indent = MARGIN + 4;
      block.items.forEach((item, index) => {
        const lines = wrap(atoms(item, BODY), page.contentWidth - 22);
        // 标记占一列，正文整体右移；先保证首行不换页，再把标记画在首行的起点上
        ensure(page, LINE);
        const firstTop = page.y;
        drawLines(page, lines, indent + 18, LINE);
        if (block.ordered) showLine(page.stream, [{ text: `${index + 1}. `, width: 0, style: BODY }], indent, firstTop - LINE * 0.76);
        else page.stream.push(color(BODY.color, "rg"), circle(indent + 4, firstTop - LINE * 0.5, 2));
        page.y -= 3;
      });
      page.y -= GAP - 3;
      break;
    }
    case "table": table(page, block); break;
    case "code": {
      const style: Style = { size: 9, bold: false, code: true, color: "14213D" };
      const lines = block.text.split("\n");
      const lead = Math.max(1, Math.floor(room(page) / 12));
      const first = lines.slice(0, lead);
      const rest = lines.slice(lead);
      const draw = (chunk: readonly string[]): void => {
        const top = page.y;
        page.stream.push("0.95 0.96 0.97 rg", `${MARGIN.toFixed(2)} ${(top - chunk.length * 12 - 8).toFixed(2)} ${page.contentWidth.toFixed(2)} ${(chunk.length * 12 + 8).toFixed(2)} re f`);
        chunk.forEach((line, index) => showLine(page.stream, [{ text: line, width: 0, style }], MARGIN + 6, top - 6 - 12 * index - 3));
        page.y = top - chunk.length * 12 - 8;
      };
      ensure(page, 40);
      draw(first);
      for (let at = 0; at < rest.length; at += Math.max(1, Math.floor((page.height - MARGIN * 2 - FOOT) / 12))) {
        newPage(page);
        const perPage = Math.max(1, Math.floor((page.height - MARGIN * 2 - FOOT) / 12));
        draw(rest.slice(at, at + perPage));
      }
      page.y -= GAP;
      break;
    }
    case "quote": {
      const style: Style = { size: 11, bold: false, code: false, color: "555555" };
      const lines = wrap(atoms(block.text, style), page.contentWidth - 20);
      ensure(page, lines.length * LINE);
      const top = page.y;
      page.stream.push("0.12 0.31 0.55 rg", `${MARGIN.toFixed(2)} ${(top - lines.length * LINE + 5).toFixed(2)} 2.5 ${(lines.length * LINE - 10).toFixed(2)} re f`);
      drawLines(page, lines, MARGIN + 14, LINE);
      page.y -= GAP;
      break;
    }
    case "rule":
      ensure(page, 16);
      page.y -= 10;
      page.stream.push("0.6 0.6 0.6 RG", "0.6 w", `${MARGIN} ${page.y.toFixed(2)} m ${(MARGIN + page.contentWidth).toFixed(2)} ${page.y.toFixed(2)} l S`);
      page.y -= 6;
      break;
  }
}

/** 把一份文档排成 PDF。 */
export function buildPdf(doc: Document, options: PdfOptions = {}): Uint8Array {
  const [w, h] = PAGE_SIZES[options.pageSize ?? "A4"];
  const landscape = options.orientation === "landscape";
  const page: Page = { width: landscape ? h : w, height: landscape ? w : h, contentWidth: (landscape ? h : w) - MARGIN * 2, pages: [], stream: [], y: 0 };
  page.y = page.height - MARGIN;
  if (doc.title !== undefined) heading(page, 1, doc.title);
  for (const block of doc.blocks) renderBlock(page, block);
  newPage(page);

  const count = page.pages.length;
  const pdf = new Pdf();
  // 对象号：1 目录、2 文档信息、3 Helvetica、4 页面树、5 Helvetica-Bold、6 Courier、7 中文 Type0、8 CIDFont、9 字体描述；之后每页两个对象
  const firstPage = 10;
  pdf.add("<< /Type /Catalog /Pages 4 0 R >>");
  pdf.add(`<< /Title ${pdfTextString(doc.title ?? "")} /Producer ${pdfTextString("协议工坊")} >>`);
  pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  pdf.add(`<< /Type /Pages /Kids [${page.pages.map((_, index) => `${firstPage + index * 2} 0 R`).join(" ")}] /Count ${count} >>`);
  pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  pdf.add("<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [8 0 R] >>");
  pdf.add("<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor 9 0 R /DW 1000 >>");
  pdf.add("<< /Type /FontDescriptor /FontName /STSong-Light /Flags 4 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 737 /StemV 80 >>");
  page.pages.forEach((lines, index) => {
    const footer = ["BT", "/F1 9 Tf", "0.45 0.45 0.45 rg", `1 0 0 1 ${(page.width / 2 - 14).toFixed(2)} 24 Tm`, `(${index + 1} / ${count}) Tj`, "ET"];
    const stream = [...lines, ...footer].join("\n");
    pdf.add(`<< /Type /Page /Parent 4 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Resources << /Font << /F1 3 0 R /F2 5 0 R /F3 7 0 R /F5 6 0 R >> >> /Contents ${firstPage + index * 2 + 1} 0 R >>`);
    pdf.add(`<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}\nendstream`);
  });
  return pdf.bytes();
}
