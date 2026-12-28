// parquet.ts — 最小 Parquet 写出器（自带 Thrift 紧凑编码，不引第三方库）。
// 一列一个列块、一个数据页，PLAIN 编码、不压缩。类型按列推断：布尔 → BOOLEAN，整数 → INT64，小数 → DOUBLE，
// 日期 → INT64 时间戳（毫秒），其余 → UTF-8 字符串。含空值的列写成 OPTIONAL，定义级别用 RLE 编码。
import { utf8 } from "./xml.ts";

export interface ParquetOptions {
  /** schema 根节点的名字，默认 dsp。 */
  name?: string;
  /** 每个行组的最大行数，默认 50000。 */
  rowsPerGroup?: number;
}

type Physical = "BOOLEAN" | "INT64" | "DOUBLE" | "BYTE_ARRAY";

/** Parquet 的 Type 枚举值。 */
const PHYSICAL_CODE: Record<Physical, number> = { BOOLEAN: 0, INT64: 2, DOUBLE: 5, BYTE_ARRAY: 6 };
/** Parquet 的 ConvertedType 枚举值。 */
const UTF8 = 0;
const TIMESTAMP_MILLIS = 9;
const INT_64 = 18;

const MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]); // "PAR1"

const zigzag = (value: number): number => (value >= 0 ? value * 2 : -value * 2 - 1);

function pushVarint(out: number[], value: number): void {
  let rest = value;
  // 超过 32 位不能用位运算右移，先按除法降到 32 位以内
  while (rest > 0x7fffffff) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  while (rest > 0x7f) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);
}

/** Thrift 紧凑协议的写出器：只覆盖 Parquet 元数据用到的那些类型。 */
class Thrift {
  private readonly out: number[] = [];
  /** 每一层结构里最后写过的字段号。 */
  private readonly last: number[] = [0];

  private header(id: number, type: number): void {
    const top = this.last.length - 1;
    const delta = id - (this.last[top] ?? 0);
    if (delta > 0 && delta <= 15) this.out.push((delta << 4) | type);
    else {
      this.out.push(type);
      pushVarint(this.out, zigzag(id));
    }
    this.last[top] = id;
  }

  /** 开始一个结构：最外层的结构，或列表里的元素。 */
  begin(): void {
    this.last.push(0);
  }

  /** 结构里的子结构字段。 */
  struct(id: number): void {
    this.header(id, 12);
    this.last.push(0);
  }

  /** 结束当前结构（写停止字节）。 */
  end(): void {
    this.out.push(0);
    this.last.pop();
  }

  i32(id: number, value: number): void {
    this.header(id, 5);
    pushVarint(this.out, zigzag(value));
  }

  i64(id: number, value: number): void {
    this.header(id, 6);
    pushVarint(this.out, zigzag(value));
  }

  binary(id: number, text: string): void {
    this.header(id, 8);
    this.stringItem(text);
  }

  /** 不带字段头的字符串（列表元素）。 */
  stringItem(text: string): void {
    const data = utf8(text);
    pushVarint(this.out, data.length);
    for (const byte of data) this.out.push(byte);
  }

  /** 列表头：元素类型与个数。 */
  list(id: number, type: number, size: number): void {
    this.header(id, 9);
    if (size <= 14) this.out.push((size << 4) | type);
    else {
      this.out.push(0xf0 | type);
      pushVarint(this.out, size);
    }
  }

  /** i32 枚举的列表（紧凑协议里元素类型是 5）。 */
  enums(id: number, values: readonly number[]): void {
    this.list(id, 5, values.length);
    for (const value of values) pushVarint(this.out, zigzag(value));
  }

  bytes(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

interface ColumnPlan {
  name: string;
  type: Physical;
  converted?: number;
  /** REQUIRED（没有空值）或 OPTIONAL。 */
  optional: boolean;
  /** 每行一个：空值是 undefined。 */
  raw: unknown[];
  /** 值转成物理类型用的换算。 */
  convert: (value: unknown) => unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNull = (value: unknown): boolean => value === undefined || value === null;

/** 列名：按第一次出现的顺序。 */
function columnNames(rows: readonly unknown[]): string[] {
  const names: string[] = [];
  for (const row of rows) {
    if (!isObject(row)) continue;
    for (const key of Object.keys(row)) if (!names.includes(key)) names.push(key);
  }
  return names;
}

const asText = (value: unknown): string => String(value);

/** 一列的物理类型与换算：按这一列里实际出现的值推断。 */
function typeOf(present: readonly unknown[]): Pick<ColumnPlan, "type" | "converted" | "convert"> {
  const numeric = (value: unknown): boolean => typeof value === "bigint" || typeof value === "number";
  if (present.every((value) => typeof value === "boolean")) return { type: "BOOLEAN", convert: (value) => value };
  if (present.every(numeric) && present.every((value) => typeof value === "bigint" || Number.isSafeInteger(value))) {
    return { type: "INT64", converted: INT_64, convert: (value) => value };
  }
  if (present.every(numeric)) return { type: "DOUBLE", convert: (value) => Number(value) };
  if (present.some((value) => value instanceof Date)) {
    return { type: "INT64", converted: TIMESTAMP_MILLIS, convert: (value) => (value instanceof Date ? value.getTime() : Number(value)) };
  }
  return { type: "BYTE_ARRAY", converted: UTF8, convert: asText };
}

/** 把一张表（行是对象）按列整理，并推断每列的类型。空表给一列空的字符串列，文件仍然有 schema。 */
export function planColumns(rows: readonly unknown[]): ColumnPlan[] {
  const names = columnNames(rows);
  if (names.length === 0) return [{ name: "empty", type: "BYTE_ARRAY", converted: UTF8, optional: false, raw: [], convert: asText }];
  return names.map((name) => {
    const raw = rows.map((row) => (isObject(row) ? row[name] : undefined));
    const present = raw.filter((value) => !isNull(value));
    const optional = present.length < raw.length;
    return { name, optional, raw, ...typeOf(present) };
  });
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 定义级别（最大值 1）用 RLE：每段同值一个游程；前面带四字节的长度。 */
function encodeLevels(levels: readonly number[]): Uint8Array {
  const out: number[] = [];
  let at = 0;
  while (at < levels.length) {
    const value = levels[at] ?? 0;
    let run = 1;
    while (at + run < levels.length && levels[at + run] === value) run += 1;
    pushVarint(out, run * 2);
    out.push(value);
    at += run;
  }
  const body = Uint8Array.from(out);
  const prefixed = new Uint8Array(4 + body.length);
  new DataView(prefixed.buffer).setUint32(0, body.length, true);
  prefixed.set(body, 4);
  return prefixed;
}

/** 值的 PLAIN 编码（只含有值的那些）。 */
function encodeValues(type: Physical, values: readonly unknown[]): Uint8Array {
  if (type === "BOOLEAN") {
    const out = new Uint8Array(Math.ceil(values.length / 8));
    values.forEach((value, index) => {
      if (value === true) out[index >> 3] = (out[index >> 3] ?? 0) | (1 << (index & 7));
    });
    return out;
  }
  if (type === "INT64") {
    const out = new Uint8Array(values.length * 8);
    const view = new DataView(out.buffer);
    values.forEach((value, index) => view.setBigInt64(index * 8, BigInt(value as string | number | bigint), true));
    return out;
  }
  if (type === "DOUBLE") {
    const out = new Uint8Array(values.length * 8);
    const view = new DataView(out.buffer);
    values.forEach((value, index) => view.setFloat64(index * 8, Number(value), true));
    return out;
  }
  const chunks: Uint8Array[] = [];
  for (const value of values) {
    const data = utf8(String(value));
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, data.length, true);
    chunks.push(length, data);
  }
  return concat(chunks);
}

/** 一个列块在一个行组里的那一段。 */
function columnChunk(column: ColumnPlan, from: number, to: number): { header: Uint8Array; body: Uint8Array } {
  const raw = column.raw.slice(from, to);
  const levels = raw.map((value) => (isNull(value) ? 0 : 1));
  const values = raw.filter((value) => !isNull(value)).map(column.convert);
  const body = column.optional ? concat([encodeLevels(levels), encodeValues(column.type, values)]) : encodeValues(column.type, values);
  const t = new Thrift();
  t.begin();
  t.i32(1, 0); // type = DATA_PAGE
  t.i32(2, body.length);
  t.i32(3, body.length);
  t.struct(5); // data_page_header
  t.i32(1, levels.length);
  t.i32(2, 0); // encoding = PLAIN
  t.i32(3, 3); // definition_level_encoding = RLE
  t.i32(4, 3); // repetition_level_encoding = RLE
  t.end();
  t.end();
  return { header: t.bytes(), body };
}

interface ChunkInfo {
  offset: number;
  size: number;
  values: number;
  column: ColumnPlan;
}

/** 把一张表写成 Parquet 文件。行是对象；超过 rowsPerGroup 行就分多个行组。 */
export function buildParquet(rows: readonly unknown[], options: ParquetOptions = {}): Uint8Array {
  const columns = planColumns(rows);
  const perGroup = Math.max(1, options.rowsPerGroup ?? 50000);
  const chunks: Uint8Array[] = [MAGIC];
  let offset = MAGIC.length;
  const groups: Array<{ rows: number; chunks: ChunkInfo[] }> = [];
  for (let at = 0; at < rows.length; at += perGroup) {
    const to = Math.min(rows.length, at + perGroup);
    const written: ChunkInfo[] = columns.map((column) => {
      const { header, body } = columnChunk(column, at, to);
      chunks.push(header, body);
      offset += header.length + body.length;
      return { offset: offset - header.length - body.length, size: header.length + body.length, values: to - at, column };
    });
    groups.push({ rows: to - at, chunks: written });
  }

  const t = new Thrift();
  t.begin(); // FileMetaData
  t.i32(1, 1); // version
  t.list(2, 12, columns.length + 1); // schema
  t.begin();
  t.binary(4, options.name ?? "dsp");
  t.i32(5, columns.length);
  t.end();
  for (const column of columns) {
    t.begin();
    t.i32(1, PHYSICAL_CODE[column.type]);
    t.i32(3, column.optional ? 1 : 0);
    t.binary(4, column.name);
    if (column.converted !== undefined) t.i32(6, column.converted);
    t.end();
  }
  t.i64(3, rows.length);
  t.list(4, 12, groups.length); // row_groups
  for (const group of groups) {
    t.begin();
    t.list(1, 12, group.chunks.length);
    for (const chunk of group.chunks) {
      t.begin();
      t.i64(2, chunk.offset); // file_offset
      t.struct(3); // meta_data
      t.i32(1, PHYSICAL_CODE[chunk.column.type]);
      t.enums(2, [0, 3]); // encodings：PLAIN、RLE
      t.list(3, 8, 1); // path_in_schema
      t.stringItem(chunk.column.name);
      t.i32(4, 0); // codec = UNCOMPRESSED
      t.i64(5, chunk.values);
      t.i64(6, chunk.size);
      t.i64(7, chunk.size);
      t.i64(9, chunk.offset); // data_page_offset
      t.end();
      t.end();
    }
    t.i64(2, group.chunks.reduce((sum, chunk) => sum + chunk.size, 0));
    t.i64(3, group.rows);
    t.end();
  }
  t.binary(6, "protocol workshop dsp");
  t.end();
  const footer = t.bytes();
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, footer.length, true);
  return concat([concat(chunks), footer, length, MAGIC]);
}
