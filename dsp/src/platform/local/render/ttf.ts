// ttf.ts — TrueType 字体解析：读 cmap、loca、glyf、hmtx，把字形轮廓拍平成多边形（二次贝塞尔按步取点），复合字形递归展开。
// 只认 TrueType 轮廓（glyf 表）；CFF 轮廓的 OTF 返回 undefined。可变字体取默认实例的字形。
import type { Point } from "./display.ts";

/** 一个字：前进宽度与拍平后的轮廓（字体单位，y 向上）。 */
export interface Glyph {
  advance: number;
  contours: Point[][];
}

export interface TrueTypeFont {
  unitsPerEm: number;
  ascender: number;
  descender: number;
  /** 按码点取字；字体里没有的字给 .notdef（通常是空的或一个方框）。 */
  glyph(codePoint: number): Glyph;
  /** 一段文字的宽度（像素）。 */
  measure(text: string, size: number): number;
}

/** 带在线标记的轮廓点。 */
interface RawPoint {
  x: number;
  y: number;
  on: boolean;
}

/** 每一段二次贝塞尔取几个点。 */
const STEPS = 8;
/** 复合字形的展开层数上限。 */
const MAX_DEPTH = 8;

const mid = (a: RawPoint, b: RawPoint): RawPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });

/** 每两个离线点之间补一个隐含的在线点（中点），让轮廓变成“在线、离线、在线、离线……”交替。 */
function expand(points: readonly RawPoint[]): RawPoint[] {
  const count = points.length;
  const out: RawPoint[] = [];
  if (points.every((point) => !point.on)) {
    const first = points[0];
    if (first === undefined) return [];
    for (let index = 0; index < count; index += 1) out.push(mid(points[(index + count - 1) % count] ?? first, points[index] ?? first), points[index] ?? first);
    return out;
  }
  const start = Math.max(0, points.findIndex((point) => point.on));
  const rotated = [...points.slice(start), ...points.slice(0, start)];
  rotated.forEach((point, index) => {
    out.push(point);
    const next = rotated[(index + 1) % count];
    if (next !== undefined && !point.on && !next.on) out.push(mid(point, next));
  });
  return out;
}

/** 把交替的在线、离线点拍平成多边形顶点。 */
function flatten(points: readonly RawPoint[]): Point[] {
  const list = expand(points);
  const count = list.length;
  const out: Point[] = [];
  for (let index = 0; index < count; index += 1) {
    const from = list[index];
    if (from === undefined || !from.on) continue;
    const control = list[(index + 1) % count];
    if (control === undefined || control.on) {
      out.push({ x: from.x, y: from.y });
      continue;
    }
    const to = list[(index + 2) % count] ?? from;
    for (let step = 0; step <= STEPS; step += 1) {
      const t = step / STEPS;
      const u = 1 - t;
      out.push({ x: u * u * from.x + 2 * u * t * control.x + t * t * to.x, y: u * u * from.y + 2 * u * t * control.y + t * t * to.y });
    }
  }
  return out;
}

type Lookup = (codePoint: number) => number;

/** cmap 里的一个子表：格式 4（基本多文种平面）或格式 12（全 Unicode）。 */
function readCmap(view: DataView, at: number): Lookup {
  const count = view.getUint16(at + 2);
  let best: Lookup = () => 0;
  let bestScore = -1;
  for (let index = 0; index < count; index += 1) {
    const base = at + 4 + index * 8;
    const platform = view.getUint16(base);
    const encoding = view.getUint16(base + 2);
    const sub = at + view.getUint32(base + 4);
    const format = view.getUint16(sub);
    if (format !== 4 && format !== 12) continue;
    const score = (platform === 3 && (encoding === 10 || encoding === 1)) || platform === 0 ? 4 : platform === 3 ? 1 : 0;
    if (score <= bestScore) continue;
    best = format === 4 ? cmapFormat4(view, sub) : cmapFormat12(view, sub);
    bestScore = score;
  }
  return best;
}

function cmapFormat4(view: DataView, sub: number): Lookup {
  const segments = view.getUint16(sub + 6) / 2;
  const endCode = sub + 14;
  const startCode = endCode + segments * 2 + 2;
  const idDelta = startCode + segments * 2;
  const rangeOffset = idDelta + segments * 2;
  return (codePoint: number): number => {
    for (let index = 0; index < segments; index += 1) {
      const end = view.getUint16(endCode + index * 2);
      if (codePoint > end) continue;
      const start = view.getUint16(startCode + index * 2);
      if (codePoint < start) return 0;
      const delta = view.getInt16(idDelta + index * 2);
      const offset = view.getUint16(rangeOffset + index * 2);
      if (offset === 0) return (codePoint + delta) & 0xffff;
      const glyph = view.getUint16(rangeOffset + index * 2 + offset + (codePoint - start) * 2);
      return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
    }
    return 0;
  };
}

function cmapFormat12(view: DataView, sub: number): Lookup {
  const groups = view.getUint32(sub + 12);
  return (codePoint: number): number => {
    let lo = 0;
    let hi = groups - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const base = sub + 16 + mid * 12;
      const start = view.getUint32(base);
      const end = view.getUint32(base + 4);
      if (codePoint < start) hi = mid - 1;
      else if (codePoint > end) lo = mid + 1;
      else return view.getUint32(base + 8) + codePoint - start;
    }
    return 0;
  };
}

const tagOf = (view: DataView, at: number): string => String.fromCharCode(view.getUint8(at) ?? 0, view.getUint8(at + 1) ?? 0, view.getUint8(at + 2) ?? 0, view.getUint8(at + 3) ?? 0);

/** 解析一个 TrueType 字体文件（.ttf，或 .ttc 集合里的第一个）。没有 glyf 表（例如 CFF 轮廓）返回 undefined。 */
export function parseTrueType(bytes: Uint8Array): TrueTypeFont | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12) return undefined;
  const base = view.getUint32(0) === 0x74746366 ? view.getUint32(12) : 0; // ttcf：集合，取第一个字体
  if (base + 12 > bytes.length) return undefined;
  const numTables = view.getUint16(base + 4);
  const table = (tag: string): number | undefined => {
    for (let index = 0; index < numTables; index += 1) {
      const at = base + 12 + index * 16;
      if (tagOf(view, at) === tag) return view.getUint32(at + 8);
    }
    return undefined;
  };
  const head = table("head");
  const maxp = table("maxp");
  const cmap = table("cmap");
  const hmtx = table("hmtx");
  const hhea = table("hhea");
  const loca = table("loca");
  const glyf = table("glyf");
  if (head === undefined || maxp === undefined || cmap === undefined || hmtx === undefined || hhea === undefined || loca === undefined || glyf === undefined) return undefined;
  const unitsPerEm = view.getUint16(head + 18);
  const longLoca = view.getUint16(head + 50) !== 0;
  const numGlyphs = view.getUint16(maxp + 4);
  const ascender = view.getInt16(hhea + 4);
  const descender = view.getInt16(hhea + 6);
  const numMetrics = Math.max(1, view.getUint16(hhea + 34));
  const lookup = readCmap(view, cmap);
  const glyphOffset = (id: number): number => (longLoca ? view.getUint32(loca + id * 4) : view.getUint16(loca + id * 2) * 2);

  /** 字形的原始轮廓点；复合字形按部件展开（部件做缩放与平移）。 */
  const rawOutline = (id: number, depth: number): RawPoint[][] => {
    const start = glyphOffset(id);
    if (start === glyphOffset(id + 1) || depth > MAX_DEPTH) return [];
    const at = glyf + start;
    const contours = view.getInt16(at);
    if (contours >= 0) return simpleGlyph(view, at, contours);
    let cursor = at + 10;
    const out: RawPoint[][] = [];
    for (;;) {
      const flags = view.getUint16(cursor);
      const part = view.getUint16(cursor + 2);
      cursor += 4;
      let dx = 0;
      let dy = 0;
      if (flags & 0x0001) {
        dx = view.getInt16(cursor);
        dy = view.getInt16(cursor + 2);
        cursor += 4;
      } else {
        dx = view.getInt8(cursor);
        dy = view.getInt8(cursor + 1);
        cursor += 2;
      }
      let a = 1;
      let b = 0;
      let c = 0;
      let d = 1;
      const f2dot14 = (offset: number): number => view.getInt16(offset) / 16384;
      if (flags & 0x0008) {
        a = f2dot14(cursor);
        d = a;
        cursor += 2;
      } else if (flags & 0x0040) {
        a = f2dot14(cursor);
        d = f2dot14(cursor + 2);
        cursor += 4;
      } else if (flags & 0x0080) {
        a = f2dot14(cursor);
        b = f2dot14(cursor + 2);
        c = f2dot14(cursor + 4);
        d = f2dot14(cursor + 6);
        cursor += 8;
      }
      if (!(flags & 0x0002)) {
        dx = 0;
        dy = 0; // 按点号对齐的部件很少见，按不平移处理
      }
      for (const contour of rawOutline(part, depth + 1)) {
        out.push(contour.map((point) => ({ x: a * point.x + c * point.y + dx, y: b * point.x + d * point.y + dy, on: point.on })));
      }
      if (!(flags & 0x0020)) break;
    }
    return out;
  };

  const cache = new Map<number, Glyph>();
  const glyphOf = (id: number): Glyph => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    const advance = view.getUint16(hmtx + Math.min(id, numMetrics - 1) * 4);
    const contours = rawOutline(id, 0).map(flatten);
    const glyph: Glyph = { advance, contours };
    cache.set(id, glyph);
    return glyph;
  };
  const codeCache = new Map<number, number>();
  return {
    unitsPerEm,
    ascender,
    descender,
    glyph: (codePoint: number): Glyph => {
      let id = codeCache.get(codePoint);
      if (id === undefined) {
        id = lookup(codePoint);
        codeCache.set(codePoint, id);
      }
      return glyphOf(id);
    },
    measure: (textValue: string, size: number): number => {
      let units = 0;
      for (const char of textValue) units += glyphOf(lookup(char.codePointAt(0) ?? 0)).advance;
      return (units / unitsPerEm) * size;
    },
  };
}

/** 简单字形：读终点、标志、x 坐标、y 坐标，按轮廓切开。 */
function simpleGlyph(view: DataView, at: number, contours: number): RawPoint[][] {
  const ends: number[] = [];
  for (let index = 0; index < contours; index += 1) ends.push(view.getUint16(at + 10 + index * 2));
  const count = (ends.at(-1) ?? -1) + 1;
  const instructionLength = view.getUint16(at + 10 + contours * 2);
  let cursor = at + 10 + contours * 2 + 2 + instructionLength;
  const flags: number[] = [];
  while (flags.length < count) {
    const flag = view.getUint8(cursor++);
    flags.push(flag);
    if (flag & 0x08) {
      const repeat = view.getUint8(cursor++);
      for (let index = 0; index < repeat; index += 1) flags.push(flag);
    }
  }
  const xs: number[] = [];
  let x = 0;
  for (let index = 0; index < count; index += 1) {
    const flag = flags[index] ?? 0;
    if (flag & 0x02) x += flag & 0x10 ? view.getUint8(cursor++) : -view.getUint8(cursor++);
    else if (!(flag & 0x10)) x += view.getInt16(cursor);
    if (!(flag & 0x02) && !(flag & 0x10)) cursor += 2;
    xs.push(x);
  }
  const ys: number[] = [];
  let y = 0;
  for (let index = 0; index < count; index += 1) {
    const flag = flags[index] ?? 0;
    if (flag & 0x04) y += flag & 0x20 ? view.getUint8(cursor++) : -view.getUint8(cursor++);
    else if (!(flag & 0x20)) y += view.getInt16(cursor);
    if (!(flag & 0x04) && !(flag & 0x20)) cursor += 2;
    ys.push(y);
  }
  const out: RawPoint[][] = [];
  let start = 0;
  for (const end of ends) {
    const points: RawPoint[] = [];
    for (let index = start; index <= end; index += 1) points.push({ x: xs[index] ?? 0, y: ys[index] ?? 0, on: ((flags[index] ?? 0) & 0x01) === 1 });
    out.push(points);
    start = end + 1;
  }
  return out;
}
