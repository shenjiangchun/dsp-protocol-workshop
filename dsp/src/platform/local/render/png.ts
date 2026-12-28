// png.ts — PNG 编码器（RGBA、8 位、不隔行）。每一行在五种滤波器里选压缩后字节最小的那种，再用 Node 自带的 zlib 压缩。
import { deflateSync } from "node:zlib";
import { crc32 } from "./zip.ts";

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BYTES_PER_PIXEL = 4;

function chunk(out: Uint8Array[], type: string, data: Uint8Array): void {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, data.length);
  const body = new Uint8Array(4 + data.length);
  body.set(new TextEncoder().encode(type), 0);
  body.set(data, 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body));
  out.push(length, body, crc);
}

const paeth = (left: number, up: number, corner: number): number => {
  const estimate = left + up - corner;
  const dl = Math.abs(estimate - left);
  const du = Math.abs(estimate - up);
  const dc = Math.abs(estimate - corner);
  return dl <= du && dl <= dc ? left : du <= dc ? up : corner;
};

/** 给一行套上滤波器（0 到 4），结果写进 out；返回“看起来像随机的程度”，越小越容易压缩。 */
function filterRow(type: number, raw: Uint8Array, prev: Uint8Array, out: Uint8Array): number {
  let score = 0;
  for (let at = 0; at < raw.length; at += 1) {
    const left = at >= BYTES_PER_PIXEL ? (raw[at - BYTES_PER_PIXEL] ?? 0) : 0;
    const up = prev[at] ?? 0;
    const corner = at >= BYTES_PER_PIXEL ? (prev[at - BYTES_PER_PIXEL] ?? 0) : 0;
    const value = raw[at] ?? 0;
    let predicted = 0;
    if (type === 1) predicted = left;
    else if (type === 2) predicted = up;
    else if (type === 3) predicted = (left + up) >> 1;
    else if (type === 4) predicted = paeth(left, up, corner);
    const filtered = (value - predicted) & 0xff;
    out[at] = filtered;
    score += filtered < 128 ? filtered : 256 - filtered;
  }
  return score;
}

/** 编码成 PNG。rgba 的长度必须是 width × height × 4。 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (rgba.length !== width * height * BYTES_PER_PIXEL) throw new Error(`像素数据长度不对：期望 ${width * height * BYTES_PER_PIXEL}，实际 ${rgba.length}`);
  const stride = width * BYTES_PER_PIXEL;
  const filtered = new Uint8Array((stride + 1) * height);
  let prev = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  const candidate = new Uint8Array(stride);
  for (let row = 0; row < height; row += 1) {
    const raw = rgba.subarray(row * stride, (row + 1) * stride);
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type <= 4; type += 1) {
      const score = filterRow(type, raw, prev, candidate);
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best.set(candidate);
      }
    }
    filtered[row * (stride + 1)] = bestType;
    filtered.set(best, row * (stride + 1) + 1);
    prev = raw.slice();
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // 位深
  header[9] = 6; // 颜色类型：RGBA
  const out: Uint8Array[] = [SIGNATURE];
  chunk(out, "IHDR", header);
  chunk(out, "IDAT", deflateSync(filtered, { level: 6 }));
  chunk(out, "IEND", new Uint8Array(0));
  const total = out.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const part of out) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
