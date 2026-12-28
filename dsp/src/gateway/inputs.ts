/**
 * 入参校验：按声明的类型、必填、范围、枚举来源校验调用方给的原始值，产出交给引擎的入参。
 * 不合法时给出问题列表，每条写明是哪个入参。
 *
 * 规则：
 * - GET 的值来自查询串，都是字符串，按声明的类型解析；JSON 请求体里的值按类型严格匹配。
 * - 字符串类入参：长度上限默认 1000（range 的上界可覆盖），字符集限字母、数字、下划线、连字符、点、
 *   冒号、空格、汉字与常见标点；控制字符直接拒绝。
 * - daterange 接受 `YYYY-MM-DD,YYYY-MM-DD`、`last_N_days`、`last_N_months`，解析成 { start, end }。
 * - enum 的候选值问注入的提供者；拿不到候选值时放行，只做字符集与长度校验。
 * - 文件入参：给 { handle }（先 POST /dsp/files 上传）、{ name, media, base64 } 或 data URL；按 accept 核对媒体类型，
 *   交给文件解析端口解析成表格（列与类型按入参上声明的 fields），交给引擎的就是这张表格。
 */
import { DspError } from "../core/errors.ts";
import type { Issue } from "../core/errors.ts";
import type { FileParserPort } from "../platform/ports.ts";
import type { InputParamPlan } from "../protocol/plan.ts";

export interface ValidateOptions {
  /** 枚举候选值的提供者（问语义层）。 */
  enumValues?: (source: string) => Promise<string[] | undefined>;
  now?: () => Date;
  /** 计算相对日期用的时区，默认 Asia/Shanghai。 */
  timeZone?: string;
  /** 是否拒绝未声明的入参，默认 true。 */
  rejectUnknown?: boolean;
  /** 文件入参：解析端口、按句柄取上传的文件、大小上限。不给时文件入参一律拒绝。 */
  files?: FileInputContext;
}

/** 文件入参校验时要用的东西。 */
export interface FileInputContext {
  parser: FileParserPort;
  /** 按句柄取上传的文件：不存在、过期、不是这个调用方（或管理员）上传的，返回 undefined。 */
  load: (handle: string) => Promise<FileUpload | undefined>;
  maxBytes: number;
}

export interface FileUpload {
  name: string;
  media: string;
  content: Uint8Array;
}

export type ValidationOutcome =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; issues: Issue[] };

export interface DateRange {
  start: string;
  end: string;
}

/** 字符串入参的默认长度上限。 */
export const DEFAULT_STRING_MAX = 1000;
/** 多值入参的元素个数上限。 */
export const MAX_MULTI_VALUES = 1000;

type Check = { ok: true; value: unknown } | { ok: false; message: string; hint?: string };

interface Bounds {
  lo?: number;
  hi?: number;
}

interface DateParts {
  y: number;
  m: number;
  d: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const DATE_RANGE = /^(\d{4}-\d{2}-\d{2})\s*,\s*(\d{4}-\d{2}-\d{2})$/;
const RELATIVE_RANGE = /^last_(\d+)_(days|months)$/;
const RANGE = /^\s*(-?\d+(?:\.\d+)?)?\s*,\s*(-?\d+(?:\.\d+)?)?\s*$/;

/** 允许的字符：字母、数字、下划线、连字符、点、冒号、空格、汉字与常见标点。 */
const ALLOWED_CHARS = /^[\p{L}\p{N}\p{M}\x20_\-.:,;!?'"()\[\]@#%&+=\/|~^$*，。、；：？！“”‘’（）《》〈〉【】…—－·～]*$/u;
/** 控制字符与零宽字符。 */
const CONTROL = /[\p{Cc}\p{Cf}]/u;
const CHARSET_HINT = "只允许字母、数字、下划线、连字符、点、冒号、空格、汉字与常见标点；不含反斜杠、尖括号、花括号";

const ok = (value: unknown): Check => ({ ok: true, value });
const fail = (message: string, hint?: string): Check => (hint === undefined ? { ok: false, message } : { ok: false, message, hint });
const nameOf = (param: InputParamPlan): string => `入参「${param.name}」`;

function describeType(raw: unknown): string {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "数组";
  switch (typeof raw) {
    case "string":
      return "字符串";
    case "number":
      return "数字";
    case "boolean":
      return "布尔值";
    default:
      return typeof raw === "object" ? "对象" : typeof raw;
  }
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

/** 解析 `下界,上界`。解析不出来返回空对象。 */
export function parseBounds(range: string | undefined): Bounds {
  const m = range === undefined ? null : RANGE.exec(range);
  if (m === null) return {};
  const lo = m[1] !== undefined ? Number(m[1]) : undefined;
  const hi = m[2] !== undefined ? Number(m[2]) : undefined;
  return { lo, hi };
}

function showBounds(bounds: Bounds): string {
  return `${bounds.lo ?? "不限"} 到 ${bounds.hi ?? "不限"}`;
}

// ───────────── 日期 ─────────────

const DAY_MS = 24 * 60 * 60 * 1000;
const formatters = new Map<string, Intl.DateTimeFormat | null>();

/** 某一时区里的“今天”。时区无效时退回 UTC。 */
export function localDate(now: Date, timeZone: string | undefined): DateParts {
  const zone = timeZone ?? "Asia/Shanghai";
  let formatter = formatters.get(zone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    } catch {
      formatter = null;
    }
    formatters.set(zone, formatter);
  }
  if (formatter === null) return { y: now.getUTCFullYear(), m: now.getUTCMonth() + 1, d: now.getUTCDate() };
  const parts = formatter.formatToParts(now);
  const pick = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? "0");
  return { y: pick("year"), m: pick("month"), d: pick("day") };
}

const pad = (value: number, length: number): string => String(value).padStart(length, "0");
const formatDate = (date: DateParts): string => `${pad(date.y, 4)}-${pad(date.m, 2)}-${pad(date.d, 2)}`;

/** 真实存在的日历日期（2026-02-30 不算）。 */
export function parseDate(text: string): DateParts | undefined {
  if (!DATE.test(text)) return undefined;
  const time = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) return undefined;
  const date = new Date(time);
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function shiftDays(date: DateParts, days: number): DateParts {
  const shifted = new Date(Date.UTC(date.y, date.m - 1, date.d) + days * DAY_MS);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

function shiftMonths(date: DateParts, months: number): DateParts {
  const shifted = new Date(Date.UTC(date.y, date.m - 1 + months, 1));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

/** 解析日期范围。相对范围以 today 为“今天”。 */
export function parseDateRange(text: string, today: DateParts): DateRange | undefined {
  const value = text.trim();
  const explicit = DATE_RANGE.exec(value);
  if (explicit !== null) {
    const start = parseDate(explicit[1] ?? "");
    const end = parseDate(explicit[2] ?? "");
    if (start === undefined || end === undefined) return undefined;
    return { start: formatDate(start), end: formatDate(end) };
  }
  const relative = RELATIVE_RANGE.exec(value);
  if (relative === null) return undefined;
  const count = Number(relative[1]);
  if (!Number.isInteger(count) || count < 1 || count > 100_000) return undefined;
  // 最近 N 天：含今天在内共 N 天。最近 N 个月：本月及前 N-1 个自然月，到今天为止。
  const start = relative[2] === "days" ? shiftDays(today, -(count - 1)) : shiftMonths({ ...today, d: 1 }, -(count - 1));
  return { start: formatDate(start), end: formatDate(today) };
}

// ───────────── 单个值的校验 ─────────────

function checkText(param: InputParamPlan, text: string): Check {
  const { lo, hi } = parseBounds(param.range);
  const max = hi ?? DEFAULT_STRING_MAX;
  if (CONTROL.test(text)) return fail(`${nameOf(param)}含控制字符或不可见字符`, "去掉控制字符、换行、制表符与零宽字符");
  if (text.length > max) return fail(`${nameOf(param)}长度 ${text.length} 超过上限 ${max}`, `缩短到 ${max} 个字符以内`);
  if (lo !== undefined && text.length < lo) return fail(`${nameOf(param)}长度 ${text.length} 不足下限 ${lo}`, `至少 ${lo} 个字符`);
  if (!ALLOWED_CHARS.test(text)) return fail(`${nameOf(param)}含不允许的字符`, CHARSET_HINT);
  return ok(text);
}

function checkNumber(param: InputParamPlan, raw: unknown): Check {
  const isInteger = param.type === "integer";
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string") {
    const text = raw.trim();
    if (isInteger && !INTEGER.test(text) && NUMBER.test(text)) {
      return fail(`${nameOf(param)}必须是整数，实际是 ${text}`, "去掉小数部分，或把入参类型改成 number");
    }
    if (!(isInteger ? INTEGER : NUMBER).test(text)) {
      return fail(`${nameOf(param)}必须是${isInteger ? "整数" : "数字"}，实际是字符串`, `按 ${param.type} 类型传值`);
    }
    value = Number(text);
  } else {
    return fail(`${nameOf(param)}必须是${isInteger ? "整数" : "数字"}，实际是${describeType(raw)}`, `按 ${param.type} 类型传值`);
  }
  if (!Number.isFinite(value)) return fail(`${nameOf(param)}必须是有限${isInteger ? "整数" : "数字"}`);
  if (isInteger && !Number.isInteger(value)) {
    return fail(`${nameOf(param)}必须是整数，实际是 ${value}`, "去掉小数部分，或把入参类型改成 number");
  }
  if (isInteger && !Number.isSafeInteger(value)) return fail(`${nameOf(param)}超出支持的整数范围`, "整数的绝对值不能超过 2 的 53 次方");
  const bounds = parseBounds(param.range);
  if ((bounds.lo !== undefined && value < bounds.lo) || (bounds.hi !== undefined && value > bounds.hi)) {
    return fail(`${nameOf(param)}超出取值范围 ${showBounds(bounds)}，实际是 ${value}`, `传 ${showBounds(bounds)} 之间的值`);
  }
  return ok(value);
}

function checkBoolean(param: InputParamPlan, raw: unknown): Check {
  if (typeof raw === "boolean") return ok(raw);
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if (value === "true" || value === "1") return ok(true);
    if (value === "false" || value === "0") return ok(false);
  }
  return fail(`${nameOf(param)}必须是布尔值，实际是${describeType(raw)}`, "传 true 或 false");
}

function checkDate(param: InputParamPlan, raw: unknown): Check {
  if (typeof raw !== "string") return fail(`${nameOf(param)}必须是日期字符串，实际是${describeType(raw)}`, "格式为 YYYY-MM-DD");
  if (parseDate(raw) === undefined) return fail(`${nameOf(param)}不是有效的日期「${raw}」`, "格式为 YYYY-MM-DD，且是真实存在的日期");
  return ok(raw);
}

function checkDateRange(param: InputParamPlan, raw: unknown, today: DateParts): Check {
  if (typeof raw !== "string") return fail(`${nameOf(param)}必须是日期范围字符串，实际是${describeType(raw)}`);
  const range = parseDateRange(raw, today);
  if (range === undefined) return fail(`${nameOf(param)}不是有效的日期范围「${raw}」`, "格式为 YYYY-MM-DD,YYYY-MM-DD、last_N_days 或 last_N_months");
  if (range.start > range.end) return fail(`${nameOf(param)}的起始日期 ${range.start} 晚于结束日期 ${range.end}`, "起始日期不能晚于结束日期");
  return ok(range);
}

const FILE_NAME = /^[^/\\\x00]{1,200}$/;
const DATA_URL = /^data:([^;,]+)?(;base64)?,(.*)$/s;

/** 文件入参的三种给法：{ handle }（先 POST /dsp/files 上传）、{ name, media, base64 }、data: 开头的 data URL。 */
async function fileUploadOf(raw: unknown, options: ValidateOptions): Promise<{ upload: FileUpload } | { failure: Extract<Check, { ok: false }> }> {
  const no = (message: string, hint?: string): { failure: Extract<Check, { ok: false }> } => ({ failure: { ok: false, message, ...(hint === undefined ? {} : { hint }) } });
  const files = options.files;
  if (files === undefined) return no("文件入参未启用", "装配时接上文件解析端口（GatewayOptions.files）");
  if (typeof raw === "string" && raw.startsWith("data:")) {
    const match = DATA_URL.exec(raw);
    if (match === null || match[3] === undefined) return no("data URL 写得不对", "写成 data:text/csv;base64,… 或把文件先上传再给 { handle }");
    const media = (match[1] ?? "").trim().toLowerCase() || "text/plain";
    return { upload: { name: "data" + extensionOf(media), media, content: match[2] === undefined ? new TextEncoder().encode(decodeURIComponent(match[3])) : decodeBase64(match[3]) } };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return no("文件入参要给 { handle }（先 POST /dsp/files 上传）或 { name, media, base64 }", "上传：POST /dsp/files?name=文件名，请求体是文件内容；调用时把返回的 handle 填进来");
  const given = raw as Record<string, unknown>;
  if (typeof given.handle === "string" && given.handle !== "") {
    const upload = await files.load(given.handle);
    if (upload === undefined) return no(`上传的文件「${given.handle}」不存在或已过期`, "重新 POST /dsp/files 上传；句柄只对上传者与管理员有效");
    return { upload };
  }
  if (typeof given.base64 !== "string" || given.base64 === "") return no("文件入参要给 { handle } 或 { name, media, base64 }", "小文件可以直接把内容按 base64 放在请求里；大文件先 POST /dsp/files 上传");
  if (typeof given.media !== "string" || given.media === "") return no("文件入参给了 base64 却没给 media", "media 写文件的媒体类型，例如 text/csv");
  let content: Uint8Array;
  try {
    content = decodeBase64(given.base64);
  } catch {
    return no("文件入参的 base64 解不开", "把文件内容按标准 base64 编码，不要带 data: 前缀与换行");
  }
  const name = typeof given.name === "string" && given.name !== "" ? given.name : `upload${extensionOf(given.media)}`;
  if (!FILE_NAME.test(name)) return no(`文件名「${name.slice(0, 60)}」不合法`, "文件名不能含斜杠与空字符，最长 200");
  return { upload: { name, media: given.media.split(";")[0]?.trim().toLowerCase() ?? "", content } };
}

const extensionOf = (media: string): string =>
  ({ "text/csv": ".csv", "text/tab-separated-values": ".tsv", "application/json": ".json", "text/plain": ".txt" } as Record<string, string>)[media.split(";")[0]?.trim().toLowerCase() ?? ""] ?? ".bin";

function decodeBase64(text: string): Uint8Array {
  const compact = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) throw new Error("bad base64");
  return Uint8Array.from(atob(compact), (char) => char.charCodeAt(0));
}

async function checkFile(param: InputParamPlan, raw: unknown, options: ValidateOptions): Promise<Check> {
  const files = options.files;
  if (files === undefined) return fail(`${nameOf(param)}是文件入参，文件入参未启用`, "装配时接上文件解析端口（GatewayOptions.files）");
  const outcome = await fileUploadOf(raw, options);
  if ("failure" in outcome) return fail(`${nameOf(param)}：${outcome.failure.message}`, outcome.failure.hint);
  const { upload } = outcome;
  const media = upload.media.split(";")[0]?.trim().toLowerCase() ?? "";
  const accept = param.accept ?? [];
  if (accept.length > 0 && !accept.some((type) => type.split(";")[0]?.trim().toLowerCase() === media)) {
    return fail(`${nameOf(param)}的文件类型「${upload.media}」不被接受`, `协议只接受：${accept.join("、")}`);
  }
  if (!files.parser.accepts().some((type) => type === media)) {
    return fail(`${nameOf(param)}的文件类型「${upload.media}」解析器不支持`, `解析器支持：${files.parser.accepts().join("、")}`);
  }
  if (upload.content.byteLength > files.maxBytes) {
    throw new DspError({
      code: "LIMIT",
      message: `${nameOf(param)}的文件「${upload.name}」有 ${upload.content.byteLength} 字节，超过 ${files.maxBytes} 字节的上限`,
      hint: "把文件拆成几份分别调用，或只保留需要的行",
      detail: { bytes: upload.content.byteLength, maxBytes: files.maxBytes },
    });
  }
  try {
    return ok(await files.parser.parse({ name: upload.name, media, content: upload.content, fields: param.fields, maxRows: FILE_MAX_ROWS }));
  } catch (err) {
    if (err instanceof DspError && err.code === "LIMIT") throw err;
    if (err instanceof DspError) return fail(`${nameOf(param)}：${err.message}`, err.hint ?? "检查文件内容");
    throw err;
  }
}

/** 文件入参解析成表格后的行数上限（与平台单次读入内存的行数上限一致）。 */
export const FILE_MAX_ROWS = 10_000;

async function checkScalar(param: InputParamPlan, raw: unknown, options: ValidateOptions): Promise<Check> {
  switch (param.type) {
    case "integer":
    case "number":
      return checkNumber(param, raw);
    case "boolean":
      return checkBoolean(param, raw);
    case "date":
      return checkDate(param, raw);
    case "daterange":
      return checkDateRange(param, raw, localDate((options.now ?? (() => new Date()))(), options.timeZone));
    case "string":
    case "dimension":
    case "enum": {
      if (typeof raw !== "string") return fail(`${nameOf(param)}必须是字符串，实际是${describeType(raw)}`);
      const text = checkText(param, raw);
      if (!text.ok || param.type !== "enum" || param.source === undefined || options.enumValues === undefined) return text;
      const candidates = await options.enumValues(param.source);
      // 拿不到候选值：放行，上面已经做了字符集与长度校验。
      if (candidates === undefined) return text;
      if (!candidates.includes(raw)) {
        const shown = candidates.slice(0, 20).join("、");
        return fail(`${nameOf(param)}的取值「${raw}」不在候选值里`, `候选值：${shown}${candidates.length > 20 ? " 等" : ""}`);
      }
      return text;
    }
    case "file":
      return checkFile(param, raw, options);
    default:
      return fail(`${nameOf(param)}的类型「${String(param.type)}」不受支持`);
  }
}

async function coerce(param: InputParamPlan, raw: unknown, options: ValidateOptions): Promise<Check> {
  if (param.type === "file") return checkScalar(param, raw, options);
  if (param.multiple) {
    const list = Array.isArray(raw) ? raw : [raw];
    if (list.length > MAX_MULTI_VALUES) return fail(`${nameOf(param)}最多传 ${MAX_MULTI_VALUES} 个值，实际 ${list.length} 个`);
    const values: unknown[] = [];
    for (const item of list) {
      if (isMissing(item)) return fail(`${nameOf(param)}的列表里有空值`);
      const checked = await checkScalar(param, item, options);
      if (!checked.ok) return checked;
      values.push(checked.value);
    }
    return ok(values);
  }
  if (Array.isArray(raw)) return fail(`${nameOf(param)}只接受一个值，实际收到了 ${raw.length} 个`, "多次传值时在协议里声明 multiple");
  return checkScalar(param, raw, options);
}

const pathOf = (name: string): string => `inputs/param[@name='${name}']`;

/** 校验全部入参。通过时返回交给引擎的入参（含默认值），否则返回问题列表。 */
export async function validateInputs(
  params: readonly InputParamPlan[],
  raw: Record<string, unknown>,
  options: ValidateOptions = {},
): Promise<ValidationOutcome> {
  const issues: Issue[] = [];
  const values: Record<string, unknown> = {};
  const declared = new Set(params.map((param) => param.name));

  if (options.rejectUnknown !== false) {
    for (const key of Object.keys(raw)) {
      if (!declared.has(key)) {
        issues.push({ code: "INPUT", message: `未声明的入参「${key}」`, hint: "只传协议里声明的入参", path: "inputs" });
      }
    }
  }

  for (const param of params) {
    const present = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
    if (!isMissing(present)) {
      const checked = await coerce(param, present, options);
      if (checked.ok) values[param.name] = checked.value;
      else issues.push({ code: "INPUT", message: checked.message, hint: checked.hint, path: pathOf(param.name) });
      continue;
    }
    if (param.defaultValue !== undefined && param.defaultValue !== "") {
      const fallback = await coerce(param, param.defaultValue, options);
      if (fallback.ok) values[param.name] = fallback.value;
      else issues.push({ code: "INPUT", message: `${nameOf(param)}的默认值不合法：${fallback.message}`, hint: fallback.hint, path: pathOf(param.name) });
    } else if (param.required) {
      issues.push({ code: "INPUT", message: `${nameOf(param)}必填`, hint: param.label === undefined ? `传入 ${param.type} 类型的值` : `传入${param.label}（${param.type}）`, path: pathOf(param.name) });
    }
  }

  return issues.length === 0 ? { ok: true, values } : { ok: false, issues };
}
