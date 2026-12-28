// doc-model.ts — 文档类渲染共用的内容模型：docx、pdf、pptx 都从它出发。
// 模板渲染出来的 Markdown 会先解析成这些块，再由各个格式各自排版。

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

export type Text = string | readonly Run[];

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: Text }
  | { kind: "paragraph"; text: Text }
  | { kind: "list"; ordered: boolean; items: readonly Text[] }
  | { kind: "table"; columns: readonly string[]; rows: readonly (readonly string[])[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; text: Text }
  | { kind: "rule" };

export interface Document {
  title?: string;
  blocks: readonly Block[];
}

/** 把一段富文本压平成纯字符串（表格单元、图表标签、测宽时用）。 */
export function plainText(text: Text): string {
  return typeof text === "string" ? text : text.map((run) => run.text).join("");
}

/** 显示宽度的大致估计：中日韩全角字符算 2，其余算 1。 */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return width;
}

/** 按显示宽度折行：逐字累加，超过 max 就另起一行。只在该断的地方断：空格与中文字符之间。 */
export function wrapLines(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  let width = 0;
  for (const char of text) {
    const charWidth = (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
    if (width + charWidth > max && line !== "") {
      // 西文单词不拆开：当前行末尾是半个单词时，把这个词挪到下一行
      const cut = /[\w@.,:/()\[\]{}<>-]+$/.exec(line);
      if (cut !== null && !/\s/.test(char) && cut[0].length < line.length) {
        lines.push(line.slice(0, cut.index).trimEnd());
        line = cut[0] + char;
        width = displayWidth(line);
        continue;
      }
      lines.push(line.trimEnd());
      line = char.trimStart();
      width = displayWidth(line);
      continue;
    }
    line += char;
    width += charWidth;
  }
  if (line.trim() !== "" || lines.length === 0) lines.push(line.trimEnd());
  return lines;
}
