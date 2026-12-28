/**
 * 文件入参的本机解析器：把调用方上传的文件解析成表格。
 *
 * 支持四种：CSV（逗号、制表符、分号、竖线自动识别）、JSON（对象数组，或第一行是表头的二维数组）、纯文本（每行一列 line）。
 * Excel 交给平台的解析器（接别的 FileParserPort 即可），这里认出 Excel 的媒体类型时给出明确提示。
 *
 * - 编码：带 BOM 的按 BOM；否则先按 UTF-8 严格解码，解不出来再按 GB18030。
 * - 列：协议在入参上声明的 fields 决定列的顺序与类型，声明了而文件里没有的列报错；没声明的列按字符串放在后面。
 * - 行数超过上限报 LIMIT，提示分批。
 */
import { DspError } from "../../core/errors.ts";
import type { Column, ColumnType, Row, Table } from "../../core/table.ts";
import type { FileParseRequest, FileParserPort } from "../ports.ts";

const ACCEPTS: readonly string[] = ["text/csv", "text/tab-separated-values", "text/plain", "application/json", "application/octet-stream"];

const CSV_TYPES: ReadonlySet<string> = new Set(["text/csv", "application/csv", "application/vnd.ms-excel"]);
const TSV_TYPES: ReadonlySet<string> = new Set(["text/tab-separated-values", "text/tsv"]);
const JSON_TYPES: ReadonlySet<string> = new Set(["application/json", "text/json"]);
const EXCEL_TYPES: ReadonlySet<string> = new Set(["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.ms-excel.sheet.macroenabled.12", "application/vnd.ms-excel"]);

const COLUMN_TYPES: ReadonlySet<string> = new Set(["string", "number", "integer", "boolean", "date", "datetime"]);

function fail(message: string, hint: string): never {
  throw new DspError({ code: "INPUT", message, hint });
}

/** 解码：带 BOM 的按 BOM，否则 UTF-8 严格解码，解不出来按 GB18030。 */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(3));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
    } catch {
      return fail("文件不是 UTF-8，也不是 GB 系列编码", "把文件另存为 UTF-8（带或不带 BOM 都可以）再上传");
    }
  }
}

/** 分隔符：表头这一行（引号之外）里出现最多的那个。 */
function sniffDelimiter(line: string): string {
  let quoted = false;
  const counts = new Map<string, number>([...",\t;|".split("").map((mark) => [mark, 0] as const)]);
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (!quoted && char !== undefined && counts.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let best = ",";
  let bestCount = 0;
  for (const [mark, count] of counts) {
    if (count > bestCount) {
      best = mark;
      bestCount = count;
    }
  }
  return best;
}

/** 分隔符文本 → 行单元格。引号包起来的单元格里可以有分隔符、换行与两个引号表示的一个引号（RFC 4180）。 */
export function parseDelimited(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let any = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"' && cell === "") {
      quoted = true;
      any = true;
    } else if (char === delimiter) {
      row.push(cell);
      cell = "";
      any = true;
    } else if (char === "\r" || char === "\n") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      if (any || cell !== "") {
        row.push(cell);
        rows.push(row);
      }
      row = [];
      cell = "";
      any = false;
    } else {
      cell += char;
      any = true;
    }
  }
  if (quoted) fail("文件里有没闭合的引号", "检查带引号的原样文本单元格，引号要在同一行或用两个引号转义");
  if (any || cell !== "") {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const columnTypeOf = (declared: string | undefined): ColumnType => {
  if (declared === "number" || declared === "integer") return "number";
  if (declared === "boolean") return "boolean";
  if (declared === "date" || declared === "datetime") return "date";
  return "string";
};

/** 是不是真实的日历日期（可带时间）：2026-13-40、2026-02-30 都不算。 */
export function isDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** 按声明的类型转换单元格；空单元格是 null。 */
function convert(cell: string, declared: string | undefined, column: string, line: number): unknown {
  if (cell === "") return null;
  switch (declared) {
    case "integer":
    case "number": {
      const text = cell.replace(/[,，\s]/g, "");
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) fail(`第 ${line} 行的「${column}」不是数字：「${cell}」`, "在入参的 fields 里把这一列声明成 string，或修正文件里的值");
      return Number(text);
    }
    case "boolean": {
      const lower = cell.trim().toLowerCase();
      if (["true", "1", "yes", "是", "y"].includes(lower)) return true;
      if (["false", "0", "no", "否", "n"].includes(lower)) return false;
      return fail(`第 ${line} 行的「${column}」不是布尔值：「${cell}」`, "布尔列写 true / false");
    }
    case "date":
    case "datetime":
      if (!isDate(cell.trim())) fail(`第 ${line} 行的「${column}」不是日期：「${cell}」`, "日期写成 YYYY-MM-DD，可以是真实的日历日期");
      return cell.trim();
    default:
      return cell;
  }
}

/** 二维单元格（第一行表头）→ 表格，按 fields 定列的顺序与类型。 */
function toTable(cells: string[][], fields: Record<string, string> | undefined, name: string, maxRows: number): Table {
  const [header = [], ...body] = cells;
  if (header.length === 0) fail(`文件「${name}」是空的`, "文件第一行写列名，之后每行一条记录");
  if (body.length > maxRows) {
    throw new DspError({
      code: "LIMIT",
      message: `文件「${name}」有 ${body.length} 行，超过 ${maxRows} 行的上限`,
      hint: "把文件拆成几份分别调用，或只保留需要的行",
      detail: { rows: body.length, maxRows },
    });
  }
  const declared = Object.entries(fields ?? {});
  for (const [column] of declared) {
    if (!header.includes(column)) fail(`文件「${name}」里没有列「${column}」`, `协议声明了这一列；文件里的列是：${header.join("、") || "（没有）"}`);
  }
  for (const [column, type] of declared) {
    if (!COLUMN_TYPES.has(type)) fail(`入参上声明的列「${column}」的类型「${type}」不认识`, "列类型写 string、number、integer、boolean、date 或 datetime");
  }
  const columns: Column[] = declared.map(([name_, type]) => ({ name: name_, type: columnTypeOf(type) }));
  for (const column of header) {
    if (declared.some(([name_]) => name_ === column) || column === "") continue;
    columns.push({ name: column, type: "string" });
  }
  const duplicates = header.filter((column, index) => header.indexOf(column) !== index);
  if (duplicates.length > 0) fail(`文件「${name}」的表头里有重复的列：${[...new Set(duplicates)].join("、")}`, "每一列只能出现一次");
  const types = new Map(declared);
  const rows: Row[] = body.map((cellsOfRow, index) => {
    const row: Row = {};
    header.forEach((column, at) => {
      if (column !== "") row[column] = convert(cellsOfRow[at] ?? "", types.get(column), column, index + 2);
    });
    return row;
  });
  return { columns, rows };
}

/** JSON：对象数组 [{...}]，或第一行是表头的二维数组 [[...], ...]。值不是字符串的（数字、布尔）按文本交给表格转换。 */
function parseJson(text: string, fields: Record<string, string> | undefined, name: string, maxRows: number): Table {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(`文件「${name}」不是合法的 JSON`, "JSON 文件写对象数组，例如 [{\"customer_id\": \"C1\"}]");
  }
  if (!Array.isArray(parsed)) fail(`文件「${name}」的 JSON 顶层要是数组`, "写成 [{...}, {...}]");
  const cellOf = (value: unknown): string => (typeof value === "string" ? value : value === null || value === undefined ? "" : JSON.stringify(value));
  if (parsed.length > 0 && parsed.every((item) => Array.isArray(item))) return toTable((parsed as unknown[][]).map((row) => row.map(cellOf)), fields, name, maxRows);
  if (!parsed.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) fail(`文件「${name}」的数组元素要都是对象`, "写成 [{\"列名\": 值}, ...]");
  const objects = parsed as Record<string, unknown>[];
  const keys = [...new Set(objects.flatMap((item) => Object.keys(item)))];
  if (keys.length === 0) fail(`文件「${name}」里没有任何列`, "对象里写上列名与值");
  return toTable([keys, ...objects.map((item) => keys.map((key) => cellOf(item[key])))], fields, name, maxRows);
}

/** 媒体类型或扩展名 → 用哪种方式解析。 */
function kindOf(media: string, name: string): "csv" | "tsv" | "json" | "text" | "excel" {
  const type = media.toLowerCase().split(";")[0]?.trim() ?? "";
  if (EXCEL_TYPES.has(type) || /\.(xlsx|xlsm|xls)$/i.test(name)) return "excel";
  if (TSV_TYPES.has(type) || /\.tsv$/i.test(name)) return "tsv";
  if (JSON_TYPES.has(type) || /\.json$/i.test(name)) return "json";
  if (CSV_TYPES.has(type) || /\.csv$/i.test(name)) return "csv";
  if (type === "text/plain" || /\.txt$/i.test(name)) return "text";
  return "csv";
}

export function parseFile(req: FileParseRequest): Table {
  const kind = kindOf(req.media, req.name);
  if (kind === "excel") {
    fail(`文件「${req.name}」是 Excel，本机解析器只认 CSV、TSV、JSON 与纯文本`, "接平台提供的文件解析端口来解析 Excel，或把文件另存为 CSV");
  }
  const text = decodeText(req.content);
  if (text.trim() === "") fail(`文件「${req.name}」是空的`, "文件第一行写列名，之后每行一条记录");
  if (kind === "json") return parseJson(text, req.fields, req.name, req.maxRows);
  if (kind === "text") {
    const lines = text.replace(/[\r\n]+$/, "").split(/\r?\n/);
    if (lines.length > req.maxRows) {
      throw new DspError({ code: "LIMIT", message: `文件「${req.name}」有 ${lines.length} 行，超过 ${req.maxRows} 行的上限`, hint: "只保留需要的行", detail: { rows: lines.length, maxRows: req.maxRows } });
    }
    const declared = Object.entries(req.fields ?? {});
    if (declared.some(([column]) => column !== "line")) fail(`纯文本文件只有一列 line`, "入参的 fields 里只能声明 line，或改用 CSV");
    return { columns: [{ name: "line", type: "string" }], rows: lines.map((line) => ({ line })) };
  }
  const delimiter = kind === "tsv" ? "\t" : sniffDelimiter(text.slice(0, text.indexOf("\n") > 0 ? text.indexOf("\n") : text.length));
  return toTable(parseDelimited(text, delimiter), req.fields, req.name, req.maxRows);
}

/** 本机解析器：CSV、TSV、JSON、纯文本。 */
export function createLocalFileParser(): FileParserPort {
  return {
    accepts: () => [...ACCEPTS],
    async parse(req) {
      return parseFile(req);
    },
  };
}
