// zip.ts — 最小 ZIP 写入器（xlsx、docx、pptx 这些开放式文档包都靠它打包）。
// 本地文件头 + 中央目录 + 结尾记录；条目内容先试 deflate，压不小就原样存。只用 Node 自带的 zlib，不引第三方库。
import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** 包内路径，一律用正斜杠，例如 xl/workbook.xml。 */
  name: string;
  data: Uint8Array;
}

interface Part {
  name: Uint8Array;
  flags: number;
  method: number;
  body: Uint8Array;
  crc: number;
  rawSize: number;
  offset: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** 标准 CRC-32（多项式 0xEDB88320，初值与结果都取反）。 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) crc = (CRC_TABLE[(crc ^ (data[index] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** DOS 日期与时间各两个字节；ZIP 规定不能全为零。固定写 2026-01-01 00:00，产物因此可重现。 */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** 打包一组条目，包内的顺序就是传入的顺序。 */
export function writeZip(entries: readonly ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Part[] = entries.map((entry) => {
    const raw = entry.data;
    const packed = deflateRawSync(raw);
    const useDeflate = packed.length < raw.length;
    // 标志位 11 表示文件名是 UTF-8；全 ASCII 的名字不置位，与 Office 自己写出的一致
    const flags = /[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0;
    return { name: encoder.encode(entry.name), flags, method: useDeflate ? 8 : 0, body: useDeflate ? packed : raw, crc: crc32(raw), rawSize: raw.length, offset: 0 };
  });
  const localSize = parts.reduce((sum, part) => sum + 30 + part.name.length + part.body.length, 0);
  const centralSize = parts.reduce((sum, part) => sum + 46 + part.name.length, 0);
  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  let at = 0;
  const u16 = (value: number) => { view.setUint16(at, value, true); at += 2; };
  const u32 = (value: number) => { view.setUint32(at, value, true); at += 4; };
  const bytes = (data: Uint8Array) => { out.set(data, at); at += data.length; };

  for (const part of parts) {
    part.offset = at;
    u32(0x04034b50); // 本地文件头
    u16(20); // 解开所需的版本
    u16(part.flags);
    u16(part.method);
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(part.crc);
    u32(part.body.length);
    u32(part.rawSize);
    u16(part.name.length);
    u16(0); // 扩展字段
    bytes(part.name);
    bytes(part.body);
  }

  const centralAt = at;
  for (const part of parts) {
    u32(0x02014b50); // 中央目录里的文件头
    u16(20); // 生成方的版本
    u16(20); // 解开所需的版本
    u16(part.flags);
    u16(part.method);
    u16(DOS_TIME);
    u16(DOS_DATE);
    u32(part.crc);
    u32(part.body.length);
    u32(part.rawSize);
    u16(part.name.length);
    u16(0); // 扩展字段
    u16(0); // 注释
    u16(0); // 起始磁盘号
    u16(0); // 内部属性
    u32(0); // 外部属性
    u32(part.offset);
    bytes(part.name);
  }

  const centralEnd = at;
  u32(0x06054b50); // 结尾记录
  u16(0);
  u16(0);
  u16(parts.length);
  u16(parts.length);
  u32(centralEnd - centralAt);
  u32(centralAt);
  u16(0);
  return out;
}

/** 解开一个 ZIP 包（测试与自检用）：按中央目录逐个取出条目、解压并核对长度与 CRC。 */
export function readZip(zip: Uint8Array): ZipEntry[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let at = zip.length - 22; at >= 0; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Error("不是 ZIP：找不到结尾记录");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("中央目录损坏");
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const packedSize = view.getUint32(at + 20, true);
    const rawSize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const body = zip.subarray(start, start + packedSize);
    const data = method === 8 ? inflateRawSync(body) : body;
    if (crc32(data) !== crc || data.length !== rawSize) throw new Error(`条目 ${name} 解开之后校验不过`);
    entries.push({ name, data });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
