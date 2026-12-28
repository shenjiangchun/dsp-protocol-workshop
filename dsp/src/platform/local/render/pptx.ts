// pptx.ts — 把文档模型写成 .pptx（Office Open XML 的演示文稿部分）：每个标题起一页，段落与清单条目变成要点，表格单独成页。
// 用空白版式加文本框，不依赖占位符；字号按内容多少自动缩小，放不下就续页。
import { displayWidth, plainText, type Block, type Document } from "./doc-model.ts";
import { esc, utf8, XML_HEAD } from "./xml.ts";
import { writeZip, type ZipEntry } from "./zip.ts";

export interface Slide {
  title: string;
  bullets: { text: string; level: 0 | 1 }[];
  table?: { columns: readonly string[]; rows: readonly (readonly string[])[] };
  code?: string;
}

const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const NS_TABLE = "http://schemas.openxmlformats.org/drawingml/2006/table";

const EMU = 914_400;
const SLIDE_W = Math.round(13.333 * EMU);
const SLIDE_H = Math.round(7.5 * EMU);
const MARGIN = Math.round(0.6 * EMU);
const TITLE_Y = Math.round(0.45 * EMU);
const TITLE_H = Math.round(1.1 * EMU);
const BODY_Y = Math.round(1.7 * EMU);
const BODY_BOTTOM = Math.round(7.0 * EMU);
const FONT = "Microsoft YaHei";

/** 一行能放多少显示宽度单位（中文 2、西文 1）。 */
const capacity = (size: number, widthEmu: number): number => (widthEmu / EMU) * (144 / size);

function lineCount(text: string, size: number, widthEmu: number): number {
  let lines = 0;
  for (const piece of text.split("\n")) lines += Math.max(1, Math.ceil(displayWidth(piece) / capacity(size, widthEmu)));
  return lines;
}

/** 正文占的高度（EMU）：要点行高按字号的 1.35 倍，每条前面留一点间距。 */
function bodyHeight(bullets: readonly { text: string; level: 0 | 1 }[], size: number): number {
  let height = 0;
  for (const bullet of bullets) height += lineCount(bullet.text, size, SLIDE_W - MARGIN * 2 - (bullet.level === 0 ? 0 : EMU * 0.4)) * (size * 1.35 / 72) * EMU + 0.08 * EMU;
  return Math.round(height);
}

/** 把文档切成页：最浅一级的标题起一页；没有标题时第一段当标题。表格与代码块各自单独成页。 */
export function documentToSlides(doc: Document): Slide[] {
  const slides: Slide[] = [];
  const levels = doc.blocks.filter((block): block is Extract<Block, { kind: "heading" }> => block.kind === "heading").map((block) => block.level);
  const breakLevel = levels.length === 0 ? 0 : Math.min(...levels);
  const current = (): Slide => {
    const last = slides.at(-1);
    if (last !== undefined) return last;
    const created: Slide = { title: doc.title ?? "", bullets: [] };
    slides.push(created);
    return created;
  };
  if (doc.title !== undefined) slides.push({ title: doc.title, bullets: [] });
  for (const block of doc.blocks) {
    if (block.kind === "heading" && block.level === breakLevel) {
      slides.push({ title: plainText(block.text), bullets: [] });
      continue;
    }
    const slide = current();
    switch (block.kind) {
      case "heading": slide.bullets.push({ text: plainText(block.text), level: 0 }); break;
      case "paragraph": slide.bullets.push({ text: plainText(block.text), level: 0 }); break;
      case "list": for (const item of block.items) slide.bullets.push({ text: plainText(item), level: 0 }); break;
      case "quote": slide.bullets.push({ text: `“${plainText(block.text)}”`, level: 1 }); break;
      case "table": slides.push({ title: `${slide.title}（表格）`, bullets: [], table: { columns: block.columns, rows: block.rows } }); break;
      case "code": slides.push({ title: `${slide.title}（代码）`, bullets: [], code: block.text }); break;
      case "rule": break;
    }
  }
  // 一页放不下的要点拆到续页
  const out: Slide[] = [];
  for (const slide of slides) {
    let rest = slide.bullets.slice();
    let page = 0;
    while (true) {
      const size = fitSize(slide.title, rest);
      let count = rest.length;
      while (count > 1 && bodyHeight(rest.slice(0, count), size) > BODY_BOTTOM - BODY_Y) count -= 1;
      const title = page === 0 ? slide.title : `${slide.title}（续${page > 1 ? page : ""}）`;
      out.push({ ...slide, title, bullets: rest.slice(0, count) });
      rest = rest.slice(count);
      page += 1;
      if (rest.length === 0) break;
    }
  }
  return out.filter((slide) => slide.bullets.length > 0 || slide.table !== undefined || slide.code !== undefined || slide === out[0]);
}

/** 字号：从 20 号往下试，到标题与全部要点都放得下为止，最小 12 号。 */
function fitSize(title: string, bullets: readonly { text: string; level: 0 | 1 }[]): number {
  for (const size of [20, 18, 16, 14, 12]) {
    if (lineCount(title, 28, SLIDE_W - MARGIN * 2) > 2) continue;
    if (bodyHeight(bullets, size) <= BODY_BOTTOM - BODY_Y) return size;
  }
  return 12;
}

const fontXml = (size: number, color: string, bold = false): string =>
  `<a:rPr lang="zh-CN" altLang="en-US" sz="${size * 100}"${bold ? ' b="1"' : ""}><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/></a:rPr>`;

const TREE_HEAD = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

function textBox(id: number, name: string, x: number, y: number, cx: number, cy: number, paragraphs: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" rtlCol="0" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
}

const END = '<a:endParaRPr lang="zh-CN" dirty="0"/>';

const run = (text: string, size: number, color: string, bold = false): string => `<a:r>${fontXml(size, color, bold)}<a:t>${esc(text)}</a:t></a:r>`;

function slideXml(slide: Slide, index: number): string {
  const size = fitSize(slide.title, slide.bullets);
  const parts: string[] = [];
  const titleLines = slide.title.split("\n").map((line) => `<a:p><a:pPr algn="l"><a:lnSpc><a:spcPct val="110000"/></a:lnSpc></a:pPr>${run(line, 28, "1F4E8C", true)}${END}</a:p>`).join("");
  parts.push(textBox(2, "标题", MARGIN, TITLE_Y, SLIDE_W - MARGIN * 2, TITLE_H, titleLines));
  if (slide.bullets.length > 0) {
    parts.push(textBox(3, "正文", MARGIN, BODY_Y, SLIDE_W - MARGIN * 2, Math.max(MATH_MIN, BODY_BOTTOM - BODY_Y), slide.bullets.map((bullet) =>
      `<a:p><a:pPr marL="${bullet.level === 0 ? 285_750 : 571_500}" indent="-285750" algn="l"><a:lnSpc><a:spcPct val="135000"/></a:lnSpc><a:spcBef><a:spcPts val="500"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="${bullet.level === 0 ? "•" : "–"}"/></a:pPr>${run(bullet.text, size, "14213D")}${END}</a:p>`).join("")));
  }
  if (slide.table !== undefined) parts.push(tableXml(slide.table));
  if (slide.code !== undefined) {
    const lines = slide.code.split("\n").slice(0, 28);
    parts.push(textBox(4, "代码", MARGIN, BODY_Y, SLIDE_W - MARGIN * 2, BODY_BOTTOM - BODY_Y, lines.map((line) => `<a:p><a:pPr algn="l"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc></a:pPr><a:r><a:rPr lang="en-US" sz="1400"><a:solidFill><a:srgbClr val="14213D"/></a:solidFill><a:latin typeface="Consolas"/><a:ea typeface="${FONT}"/></a:rPr><a:t>${esc(line === "" ? " " : line)}</a:t></a:r>${END}</a:p>`).join("")));
  }
  return `${XML_HEAD}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld name="Slide ${index}"><p:spTree>${TREE_HEAD}${parts.join("")}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}
const MATH_MIN = Math.round(0.4 * EMU);

/** 最多 14 列、18 行；超出的截掉并在末尾注明。行高按估算的折行数给，PowerPoint 放不下时会自己撑高。 */
function tableXml(table: NonNullable<Slide["table"]>): string {
  const maxCols = Math.min(14, Math.max(1, table.columns.length));
  const maxRows = Math.min(18, table.rows.length);
  const truncated = table.rows.length > maxRows || table.columns.length > maxCols;
  const rows = [table.columns, ...table.rows.slice(0, maxRows)].map((row) => Array.from({ length: maxCols }, (_, column) => row[column] ?? ""));
  if (truncated) rows.push([`（只显示前 ${maxRows} 行、前 ${maxCols} 列）`, ...Array.from({ length: maxCols - 1 }, () => "")]);
  const weights = Array.from({ length: maxCols }, (_, column) => Math.max(4, ...rows.map((row) => displayWidth(row[column] ?? ""))));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const width = SLIDE_W - MARGIN * 2;
  const colWidths = weights.map((weight) => Math.round((weight / total) * width));
  const linesOf = (value: string, column: number): number => Math.max(1, Math.ceil(displayWidth(value) / Math.max(4, ((weights[column] ?? 1) / total) * capacity(12, width))));
  const heights = rows.map((row) => Math.max(1, ...row.map(linesOf)));
  const rowHeight = (lines: number): number => Math.round((0.3 + 0.2 * (lines - 1)) * EMU);
  const height = heights.reduce((sum, lines) => sum + rowHeight(lines), 0);
  const cell = (value: string, column: number, header: boolean, index: number): string => {
    const color = header ? "1F4E8C" : index % 2 === 0 ? "FFFFFF" : "F3F6FA";
    return `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr algn="l"/><a:r><a:rPr lang="zh-CN" sz="1200"${header ? ' b="1"' : ""}><a:solidFill><a:srgbClr val="${header ? "FFFFFF" : "14213D"}"/></a:solidFill><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/></a:rPr><a:t>${esc(value === "" ? " " : value)}</a:t></a:r></a:p></a:txBody><a:tcPr marL="68580" marR="68580" marT="36576" marB="36576" anchor="ctr"><a:lnL w="6350"><a:solidFill><a:srgbClr val="D0D7E2"/></a:solidFill></a:lnL><a:lnR w="6350"><a:solidFill><a:srgbClr val="D0D7E2"/></a:solidFill></a:lnR><a:lnT w="6350"><a:solidFill><a:srgbClr val="D0D7E2"/></a:solidFill></a:lnT><a:lnB w="6350"><a:solidFill><a:srgbClr val="D0D7E2"/></a:solidFill></a:lnB><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:tcPr></a:tc>`;
  };
  const trs = rows.map((row, index) => `<a:tr h="${rowHeight(heights[index] ?? 1)}">${row.map((value, column) => cell(value, column, index === 0, index)).join("")}</a:tr>`).join("");
  return `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="表格"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${MARGIN}" y="${BODY_Y}"/><a:ext cx="${width}" cy="${Math.min(height, BODY_BOTTOM - BODY_Y)}"/></p:xfrm><a:graphic><a:graphicData uri="${NS_TABLE}"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${colWidths.map((w) => `<a:gridCol w="${w}"/>`).join("")}</a:tblGrid>${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
}

const THEME = `${XML_HEAD}<a:theme xmlns:a="${NS_A}" name="协议工坊"><a:themeElements><a:clrScheme name="协议工坊"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="14213D"/></a:dk2><a:lt2><a:srgbClr val="F7F8FA"/></a:lt2><a:accent1><a:srgbClr val="1F4E8C"/></a:accent1><a:accent2><a:srgbClr val="E8732A"/></a:accent2><a:accent3><a:srgbClr val="2E8B57"/></a:accent3><a:accent4><a:srgbClr val="8E44AD"/></a:accent4><a:accent5><a:srgbClr val="B7791F"/></a:accent5><a:accent6><a:srgbClr val="2B6CB0"/></a:accent6><a:hlink><a:srgbClr val="1F4E8C"/></a:hlink><a:folHlink><a:srgbClr val="E8732A"/></a:folHlink></a:clrScheme><a:fontScheme name="协议工坊"><a:majorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="协议工坊"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraColorSchemeLst/></a:theme>`;

const MASTER = `${XML_HEAD}<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${TREE_HEAD}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:hf sldNum="0" hdr="0" ftr="0" dt="0"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="2800" b="1"><a:solidFill><a:srgbClr val="1F4E8C"/></a:solidFill><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"><a:latin typeface="${FONT}"/><a:ea typeface="${FONT}"/></a:defRPr></a:lvl1pPr><a:lvl2pPr marL="571500" indent="-285750"><a:defRPr sz="1800"/></a:lvl2pPr></p:bodyStyle><p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr></p:otherStyle></p:txStyles></p:sldMaster>`;

const LAYOUT = `${XML_HEAD}<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" preserve="1"><p:cSld name="空白"><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${TREE_HEAD}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

const PRES_PROPS = `${XML_HEAD}<p:presentationPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`;
const VIEW_PROPS = `${XML_HEAD}<p:viewPr xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:normalViewPr><p:restoredLeft sz="15611"/><p:restoredTop sz="94610"/></p:normalViewPr><p:slideViewPr><p:cSldViewPr snapToGrid="0" snapToObjects="1"><p:cViewPr varScale="1"><p:scale><a:sx n="1" d="1"/><a:sy n="1" d="1"/></p:scale><p:origin x="0" y="0"/></p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr><p:notesTextViewPr><p:cViewPr><p:scale><a:sx n="1" d="1"/><a:sy n="1" d="1"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:notesTextViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`;
const TABLE_STYLES = `${XML_HEAD}<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`;

function docProps(count: number): [ZipEntry, ZipEntry] {
  const now = "2026-01-01T00:00:00Z";
  return [
    { name: "docProps/core.xml", data: utf8(`${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>协议化数据服务</dc:title><dc:creator>协议工坊</dc:creator><cp:lastModifiedBy>协议工坊</cp:lastModifiedBy><cp:revision>1</cp:revision><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`) },
    { name: "docProps/app.xml", data: utf8(`${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><TotalTime>0</TotalTime><Words>0</Words><Application>协议工坊</Application><PresentationFormat>On-screen Show (16:9)</PresentationFormat><Paragraphs>0</Paragraphs><Slides>${count}</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides><MMClips>0</MMClips><ScaleCrop>false</ScaleCrop><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion></Properties>`) },
  ];
}

/** 把若干页打成一个 .pptx 文件。 */
export function buildPptx(slides: readonly Slide[]): Uint8Array {
  const list = slides.length === 0 ? [{ title: "（空）", bullets: [] } as Slide] : slides;
  const part = (path: string, type: string) => `<Override PartName="/${path}" ContentType="${type}"/>`;
  const overrides = [
    part("ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"),
    part("ppt/presProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"),
    part("ppt/viewProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"),
    part("ppt/tableStyles.xml", "application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"),
    part("ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"),
    part("ppt/slideLayouts/slideLayout1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"),
    part("ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"),
    part("docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"),
    part("docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"),
    ...list.map((_, index) => part(`ppt/slides/slide${index + 1}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml")),
  ].join("");
  const rels = (items: readonly (readonly [string, string, string])[]): string => `${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join("")}</Relationships>`;
  const slideType = `${NS_R}/slide`;
  const entries: ZipEntry[] = [
    { name: "[Content_Types].xml", data: utf8(`${XML_HEAD}<Types xmlns="${NS_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides}</Types>`) },
    { name: "_rels/.rels", data: utf8(rels([["rId1", `${NS_R}/extended-properties`, "docProps/app.xml"], ["rId2", "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"], ["rId3", `${NS_R}/officeDocument`, "ppt/presentation.xml"]])) },
    ...docProps(list.length),
    { name: "ppt/presentation.xml", data: utf8(`${XML_HEAD}<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${list.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join("")}</p:sldIdLst><p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`) },
    { name: "ppt/_rels/presentation.xml.rels", data: utf8(rels([["rId1", `${NS_R}/slideMaster`, "slideMasters/slideMaster1.xml"], ...list.map((_, index): [string, string, string] => [`rId${index + 2}`, slideType, `slides/slide${index + 1}.xml`]), [`rId${list.length + 2}`, `${NS_R}/presProps`, "presProps.xml"], [`rId${list.length + 3}`, `${NS_R}/viewProps`, "viewProps.xml"], [`rId${list.length + 4}`, `${NS_R}/theme`, "theme/theme1.xml"], [`rId${list.length + 5}`, `${NS_R}/tableStyles`, "tableStyles.xml"]])) },
    { name: "ppt/presProps.xml", data: utf8(PRES_PROPS) },
    { name: "ppt/viewProps.xml", data: utf8(VIEW_PROPS) },
    { name: "ppt/tableStyles.xml", data: utf8(TABLE_STYLES) },
    { name: "ppt/slideMasters/slideMaster1.xml", data: utf8(MASTER) },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: utf8(rels([["rId1", `${NS_R}/slideLayout`, "../slideLayouts/slideLayout1.xml"], ["rId2", `${NS_R}/theme`, "../theme/theme1.xml"]])) },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: utf8(LAYOUT) },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: utf8(rels([["rId1", `${NS_R}/slideMaster`, "../slideMasters/slideMaster1.xml"]])) },
    { name: "ppt/theme/theme1.xml", data: utf8(THEME) },
    ...list.flatMap((slide, index): ZipEntry[] => [
      { name: `ppt/slides/slide${index + 1}.xml`, data: utf8(slideXml(slide, index + 1)) },
      { name: `ppt/slides/_rels/slide${index + 1}.xml.rels`, data: utf8(rels([["rId1", `${NS_R}/slideLayout`, "../slideLayouts/slideLayout1.xml"]])) },
    ]),
  ];
  return writeZip(entries);
}

/** 文档一步到位：切成页再打包。 */
export function documentToPptx(doc: Document): Uint8Array {
  return buildPptx(documentToSlides(doc));
}
