// xlsx.ts — 把表格写成 .xlsx（Office Open XML 的表格部分），给文件类渲染的 xlsx 目标用。
// 首行是表头：加粗白字、冻结、自动筛选。YYYY-MM-DD 形状的字符串写成真正的日期单元格，其余按原样写。
import { esc, utf8, XML_HEAD } from "./xml.ts";
import { writeZip, type ZipEntry } from "./zip.ts";

export { esc };

export interface SheetData {
  /** 工作表名；非法字符会被替换，超过 31 个字符会被截断，重名会加序号。 */
  name: string;
  columns: readonly string[];
  rows: readonly (readonly unknown[])[];
  /** 列名 → Excel 数字格式（只对数值单元格生效），例如 amount:#,##0、yoy:0.0%。 */
  formats?: Readonly<Record<string, string>>;
}

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_CONTENT = "http://schemas.openxmlformats.org/package/2006/content-types";

/** 列号转字母：0 → A，25 → Z，26 → AA。 */
export function columnLetter(index: number): string {
  let name = "";
  for (let n = index; n >= 0; n = Math.floor(n / 26) - 1) name = String.fromCharCode(65 + (n % 26)) + name;
  return name;
}

/** 显示宽度的大致估计：中日韩字符算 2，其余算 1。列宽与文本换行都用它。 */
export function displayWidth(value: unknown): number {
  let width = 0;
  for (const char of String(value ?? "")) width += (char.codePointAt(0) ?? 0) > 0x2e7f ? 2 : 1;
  return width;
}

const DAY_MS = 86_400_000;
/** 1899-12-30 到 1970-01-01 的天数：Excel 序列值与 Unix 时间之间的差。 */
const SERIAL_EPOCH = 25_569;

/** Excel 的日期序列值：从 1899-12-30 起算的天数（按 UTC 取年月日，不受时区影响）。 */
export function dateSerial(text: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match === null) return Number.NaN;
  return Math.round(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS) + SERIAL_EPOCH;
}

interface Cell {
  ref: string;
  /** 样式号：1 是表头，2 是日期。 */
  style?: number;
  /** inlineStr、b，或者不写（数值）。 */
  type?: string;
  body: string;
}

function inline(text: string): string {
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : "";
  return `<is><t${preserve}>${esc(text)}</t></is>`;
}

/** 十进制定点数（expr 的 Decimal）的形状：能转成安全范围内的数值就按数值写，转不了按字符串。 */
interface DecimalLike {
  toNumber(): number | null;
  toString(): string;
}

/** 把一个值变成单元格；空值（null、undefined、非有限数）不占单元格。 */
export function cellOf(column: number, row: number, value: unknown, style?: number): Cell | undefined {
  if (value === null || value === undefined) return undefined;
  const ref = `${columnLetter(column)}${row}`;
  if (typeof value === "number") return Number.isFinite(value) ? { ref, style, body: `<v>${value}</v>` } : undefined;
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? { ref, style, body: `<v>${value}</v>` } : { ref, style, type: "inlineStr", body: inline(String(value)) };
  }
  if (typeof value === "boolean") return { ref, style, type: "b", body: `<v>${value ? 1 : 0}</v>` };
  if (value instanceof Date) return { ref, style: 2, body: `<v>${Math.floor(value.getTime() / DAY_MS) + SERIAL_EPOCH}</v>` };
  if (typeof value === "object" && typeof (value as DecimalLike).toNumber === "function") {
    const numeric = (value as DecimalLike).toNumber() ?? Number((value as DecimalLike).toString());
    // Excel 单元格本身就是双精度，超出安全范围的整数与 Excel 的显示口径一致
    if (Number.isFinite(numeric)) return { ref, style, body: `<v>${numeric}</v>` };
    return { ref, style, type: "inlineStr", body: inline((value as DecimalLike).toString()) };
  }
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const serial = typeof value === "string" ? dateSerial(text) : Number.NaN;
  if (!Number.isNaN(serial)) return { ref, style: 2, body: `<v>${serial}</v>` };
  return { ref, style, type: "inlineStr", body: inline(text) };
}

const cellXml = (cell: Cell): string => `<c r="${cell.ref}"${cell.style === undefined ? "" : ` s="${cell.style}"`}${cell.type === undefined ? "" : ` t="${cell.type}"`}>${cell.body}</c>`;

/** 格式代码里允许出现的字符；其余剥掉，剥空了就退回常规格式。 */
const FORMAT_OK = /^[#0.,%+\-()\[\]\s_;A-Za-z0-9\u4e00-\u9fa5]*$/;
const formatCode = (code: string): string | undefined => {
  const cleaned = code.trim().replace(/[^#0.,%+\-()\[\]\s_;A-Za-z0-9\u4e00-\u9fa5]/g, "");
  if (cleaned === "" || !FORMAT_OK.test(cleaned)) return undefined;
  return cleaned;
};

/** 各列的数字格式样式号：样式 0 常规、1 表头、2 日期，自定义格式从样式 3 起。 */
function formatStyles(sheets: readonly SheetData[]): { codes: string[]; byColumn: Array<Map<string, number>> } {
  const codes: string[] = [];
  const byColumn = sheets.map((sheet) => {
    const map = new Map<string, number>();
    for (const [column, raw] of Object.entries(sheet.formats ?? {})) {
      const code = formatCode(raw);
      if (code === undefined) continue;
      let at = codes.indexOf(code);
      if (at < 0) {
        at = codes.length;
        codes.push(code);
      }
      map.set(column, 3 + at);
    }
    return map;
  });
  return { codes, byColumn };
}

/** 数字格式列的字符串值：正负小数与百分数字符串转成数值。 */
function numericString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const plain = /^-?\d+(\.\d+)?$/.exec(value.trim());
  if (plain !== null) return Number(plain[0]);
  const percent = /^(-?\d+(\.\d+)?)%$/.exec(value.trim());
  if (percent !== null) return Number(percent[1]) / 100;
  return value;
}

function sheetXml(sheet: SheetData, formatStyle: Map<string, number>): string {
  const widths = sheet.columns.map((title, column) =>
    Math.min(60, Math.max(8, displayWidth(title) + 2, ...sheet.rows.map((row) => displayWidth(row[column]) + 2))));
  const lastRow = sheet.rows.length + 1;
  const lastColumn = columnLetter(Math.max(0, sheet.columns.length - 1));
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
    `<dimension ref="A1:${lastColumn}${Math.max(1, lastRow)}"/>`,
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`,
    `<sheetFormatPr defaultRowHeight="15"/>`,
  ];
  if (sheet.columns.length > 0) lines.push(`<cols>${widths.map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join("")}</cols>`);
  lines.push(`<sheetData>`);
  const header = sheet.columns.map((title, column) => cellOf(column, 1, title, 1)).filter((cell): cell is Cell => cell !== undefined);
  lines.push(`<row r="1">${header.map(cellXml).join("")}</row>`);
  sheet.rows.forEach((values, index) => {
    const cells = values.map((value, column) => {
      const style = formatStyle.get(sheet.columns[column] ?? "");
      // 声明了数字格式的列：长得像数字（或百分数）的字符串值按数值写，格式才起得了作用
      const coerced = style === undefined ? value : numericString(value);
      return cellOf(column, index + 2, coerced, style);
    }).filter((cell): cell is Cell => cell !== undefined);
    lines.push(`<row r="${index + 2}">${cells.map(cellXml).join("")}</row>`);
  });
  lines.push(`</sheetData>`);
  if (sheet.rows.length > 0 && sheet.columns.length > 0) lines.push(`<autoFilter ref="A1:${lastColumn}${lastRow}"/>`);
  lines.push(`<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>`, `</worksheet>`);
  return lines.join("");
}

function sheetNames(sheets: readonly SheetData[]): string[] {
  const used = new Set<string>();
  return sheets.map((sheet, index) => {
    const base = sheet.name.replace(/[\[\]:*?/\\]/g, " ").trim().slice(0, 31) || `Sheet${index + 1}`;
    let name = base;
    for (let n = 2; used.has(name); n += 1) name = `${base.slice(0, 28)} (${n})`;
    used.add(name);
    return name;
  });
}

/** 样式表：0 常规、1 表头、2 日期（176），自定义数字格式从 177 起。 */
function styleSheet(codes: readonly string[]): string {
  const numFmts = [`<numFmt numFmtId="176" formatCode="yyyy\\-mm\\-dd"/>`, ...codes.map((code, index) => `<numFmt numFmtId="${177 + index}" formatCode="${esc(code)}"/>`)].join("");
  const xfs = [
    `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>`,
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>`,
    `<xf numFmtId="176" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`,
    ...codes.map((_, index) => `<xf numFmtId="${177 + index}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`),
  ].join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${NS_MAIN}">
<numFmts count="${codes.length + 1}">${numFmts}</numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F4E8C"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${codes.length + 3}">${xfs}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>
</styleSheet>`;
}

/** 把若干张表打成一个 .xlsx 文件。 */
export function buildXlsx(sheets: readonly SheetData[]): Uint8Array {
  const names = sheetNames(sheets);
  const { codes, byColumn } = formatStyles(sheets);
  const worksheetType = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
  const entries: ZipEntry[] = [
    { name: "[Content_Types].xml", data: utf8(`${XML_HEAD}<Types xmlns="${NS_CONTENT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${worksheetType}"/>`).join("")}</Types>`) },
    { name: "_rels/.rels", data: utf8(`${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}"><Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: utf8(`${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>${names.map((name, index) => `<sheet name="${esc(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: utf8(`${XML_HEAD}<Relationships xmlns="${NS_PACKAGE}">${names.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}<Relationship Id="rId${names.length + 1}" Type="${NS_REL}/styles" Target="styles.xml"/></Relationships>`) },
    { name: "xl/styles.xml", data: utf8(styleSheet(codes)) },
    ...sheets.map((sheet, index): ZipEntry => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data: utf8(sheetXml(sheet, byColumn[index] ?? new Map())) })),
  ];
  return writeZip(entries);
}
