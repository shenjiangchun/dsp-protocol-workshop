// docx.ts — 把文档模型写成 .docx（Office Open XML 的文字处理部分）：标题、各级小标题、段落、清单、表格、代码块、引用、分隔线。
import { displayWidth, type Block, type Document, type Text } from "./doc-model.ts";
import { esc, utf8, XML_HEAD, xmlSafe } from "./xml.ts";
import { writeZip, type ZipEntry } from "./zip.ts";

const NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types";

/** A4 宽 11906、左右边距各 1418，正文宽 9070 缇。 */
const TEXT_WIDTH = 9070;

/** 富文本 → 若干 run。换行写成 <w:br/>，代码字体用 Consolas 并加底色。 */
function runsXml(text: Text): string {
  const runs = typeof text === "string" ? [{ text }] : text;
  return runs.map((run) => {
    const props: string[] = [];
    if (run.bold === true) props.push("<w:b/>");
    if (run.italic === true) props.push("<w:i/>");
    if (run.code === true) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="等线"/>', '<w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/>', '<w:sz w:val="20"/>');
    const rPr = props.length === 0 ? "" : `<w:rPr>${props.join("")}</w:rPr>`;
    const pieces = xmlSafe(run.text).split("\n").map((piece) => `<w:t xml:space="preserve">${esc(piece)}</w:t>`);
    return `<w:r>${rPr}${pieces.join("<w:br/>")}</w:r>`;
  }).join("");
}

const paragraph = (text: Text, props = ""): string => `<w:p>${props === "" ? "" : `<w:pPr>${props}</w:pPr>`}${runsXml(text)}</w:p>`;

function tableXml(block: Extract<Block, { kind: "table" }>): string {
  const count = Math.max(1, block.columns.length);
  const weights = Array.from({ length: count }, (_, column) => Math.max(6, displayWidth(block.columns[column] ?? ""), ...block.rows.map((row) => displayWidth(row[column] ?? ""))));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const widths = weights.map((weight) => Math.max(900, Math.round((weight / total) * TEXT_WIDTH)));
  const cell = (value: string, width: number, header: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${header ? '<w:shd w:val="clear" w:color="auto" w:fill="DCE6F1"/>' : ""}</w:tcPr>${paragraph(header ? [{ text: value, bold: true }] : xmlSafe(value))}</w:tc>`;
  const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${block.columns.map((column, index) => cell(xmlSafe(column), widths[index] ?? 0, true)).join("")}</w:tr>`;
  const body = block.rows.map((row) => `<w:tr>${row.map((value, index) => cell(value, widths[index] ?? 0, false)).join("")}</w:tr>`).join("");
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${TEXT_WIDTH}" w:type="dxa"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr><w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${head}${body}</w:tbl><w:p/>`;
}

function blockXml(block: Block): string {
  switch (block.kind) {
    case "heading": return paragraph(block.text, `<w:pStyle w:val="Heading${block.level}"/>`);
    case "paragraph": return paragraph(block.text);
    case "list":
      return block.items.map((item) => paragraph(typeof item === "string" ? [{ text: xmlSafe(item) }] : item, `<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${block.ordered ? 2 : 1}"/></w:numPr><w:ind w:left="720" w:hanging="360"/>`)).join("");
    case "table": return tableXml(block);
    case "code":
      return block.text.split("\n").map((line) => paragraph([{ text: line === "" ? " " : line, code: true }], '<w:pStyle w:val="Code"/>')).join("");
    case "quote": return paragraph(block.text, '<w:pStyle w:val="Quote"/>');
    case "rule": return `<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="999999"/></w:pBdr></w:pPr></w:p>`;
  }
}

const STYLES = `${XML_HEAD}<w:styles xmlns:w="${NS_W}">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="等线" w:cs="Times New Roman"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="44"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="34"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading4"><w:name w:val="heading 4"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="140" w:after="60"/><w:outlineLvl w:val="3"/></w:pPr><w:rPr><w:b/><w:i/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="360"/><w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="1F4E8C"/></w:pBdr></w:pPr><w:rPr><w:i/><w:color w:val="555555"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="等线"/><w:sz w:val="18"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tblBorders><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>
</w:styles>`;

const NUMBERING = `${XML_HEAD}<w:numbering xmlns:w="${NS_W}">
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="◦"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

const SECT = `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/><w:cols w:space="708"/><w:docGrid w:linePitch="312"/></w:sectPr>`;

/** 把一份文档写成 .docx 文件。 */
export function buildDocx(doc: Document): Uint8Array {
  const body = [...(doc.title === undefined ? [] : [paragraph([{ text: doc.title }], '<w:pStyle w:val="Title"/>')]), ...doc.blocks.map(blockXml)].join("");
  const entries: ZipEntry[] = [
    { name: "[Content_Types].xml", data: utf8(`${XML_HEAD}<Types xmlns="${NS_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`) },
    { name: "_rels/.rels", data: utf8(`${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}"><Relationship Id="rId1" Type="${NS_R}/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: "word/_rels/document.xml.rels", data: utf8(`${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}"><Relationship Id="rId1" Type="${NS_R}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${NS_R}/numbering" Target="numbering.xml"/></Relationships>`) },
    { name: "word/document.xml", data: utf8(`${XML_HEAD}<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:body>${body}${SECT}</w:body></w:document>`) },
    { name: "word/styles.xml", data: utf8(STYLES) },
    { name: "word/numbering.xml", data: utf8(NUMBERING) },
  ];
  return writeZip(entries);
}
