// raster.ts — 把绘图指令画成 RGBA 像素。多边形按非零环绕填充；抗锯齿：横向按覆盖长度算，纵向 3 倍超采样；
// 文字用 TrueType 字形的轮廓来填（没有字体时画成方框）。
import { arcPoints, parseColor, type Display, type Point, type Shape } from "./display.ts";
import type { TrueTypeFont } from "./ttf.ts";

const SUB = 3;
type Rgb = [number, number, number];

export class Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  /** 当前行每个像素被覆盖的长度（按子采样行累计）。 */
  private readonly coverage: Float32Array;
  private readonly xs: number[] = [];
  private readonly dirs: number[] = [];

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    this.coverage = new Float32Array(width);
  }

  /** 整张铺一个底色。 */
  fill(color: string): void {
    const rgb = parseColor(color);
    if (rgb === undefined) return;
    for (let at = 0; at < this.data.length; at += 4) {
      this.data[at] = rgb[0];
      this.data[at + 1] = rgb[1];
      this.data[at + 2] = rgb[2];
      this.data[at + 3] = 255;
    }
  }

  /** 填一组环：环绕方向相反的环相互抵消（字里的洞、圆环）。 */
  fillRings(rings: readonly (readonly Point[])[], rgb: Rgb, alpha = 1): void {
    const x0: number[] = [];
    const y0: number[] = [];
    const x1: number[] = [];
    const y1: number[] = [];
    const dir: number[] = [];
    let top = Infinity;
    let bottom = -Infinity;
    for (const ring of rings) {
      const count = ring.length;
      for (let index = 0; index < count; index += 1) {
        const from = ring[index];
        const to = ring[(index + 1) % count];
        if (from === undefined || to === undefined || from.y === to.y) continue;
        const upward = from.y < to.y;
        x0.push(from.x);
        y0.push(from.y);
        x1.push(to.x);
        y1.push(to.y);
        dir.push(upward ? 1 : -1);
        top = Math.min(top, from.y, to.y);
        bottom = Math.max(bottom, from.y, to.y);      }
    }
    if (x0.length === 0) return;
    const first = Math.max(0, Math.floor(top));
    const last = Math.min(this.height, Math.ceil(bottom));
    for (let row = first; row < last; row += 1) {
      this.coverage.fill(0);
      for (let sub = 0; sub < SUB; sub += 1) {
        const y = row + (sub + 0.5) / SUB;
        this.xs.length = 0;
        this.dirs.length = 0;
        for (let edge = 0; edge < x0.length; edge += 1) {
          const start = y0[edge];
          const end = y1[edge];
          if (start === undefined || end === undefined) continue;
          // 边覆盖的 y 区间是 [min, max)，无论朝上还是朝下
          if (y < Math.min(start, end) || y >= Math.max(start, end)) continue;
          const ax = x0[edge];
          const bx = x1[edge];
          if (ax === undefined || bx === undefined) continue;
          this.xs.push(ax + ((y - start) * (bx - ax)) / (end - start));
          this.dirs.push(dir[edge] ?? 0);
        }
        if (this.xs.length === 0) continue;
        const order = this.xs.map((_, index) => index).sort((a, b) => (this.xs[a] ?? 0) - (this.xs[b] ?? 0));
        let winding = 0;
        let openAt = 0;
        for (const index of order) {
          const before = winding;
          winding += this.dirs[index] ?? 0;
          if (before === 0 && winding !== 0) openAt = this.xs[index] ?? 0;
          else if (before !== 0 && winding === 0) this.span(openAt, this.xs[index] ?? 0);
        }
      }
      this.blend(row, rgb, alpha);
    }
  }

  /** 一段扫描线 [from, to) 落在每个像素上的长度。 */
  private span(from: number, to: number): void {
    const start = Math.max(0, Math.min(from, to));
    const end = Math.min(this.width, Math.max(from, to));
    if (end <= start) return;
    let pixel = Math.floor(start);
    let cursor = start;
    while (cursor < end && pixel < this.width) {
      const next = Math.min(end, pixel + 1);
      this.coverage[pixel] = (this.coverage[pixel] ?? 0) + next - cursor;
      cursor = next;
      pixel += 1;
    }
  }

  /** 把当行的覆盖变成颜色，按“源盖目标”合成（底色透明时结果也带透明度）。 */
  private blend(row: number, rgb: Rgb, alpha: number): void {
    const base = row * this.width * 4;
    for (let pixel = 0; pixel < this.width; pixel += 1) {
      const covered = this.coverage[pixel] ?? 0;
      if (covered <= 0) continue;
      const a = Math.min(1, (Math.min(1, covered / SUB)) * alpha);
      const at = base + pixel * 4;
      const dstA = (this.data[at + 3] ?? 0) / 255;
      const outA = a + dstA * (1 - a);
      if (outA > 0) {
        for (let channel = 0; channel < 3; channel += 1) {
          const dst = this.data[at + channel] ?? 0;
          this.data[at + channel] = ((rgb[channel] ?? 0) * a + dst * dstA * (1 - a)) / outA;
        }
      }
      this.data[at + 3] = outA * 255;
    }
  }

  /** 描一条线：每段一个四边形，顶点处补圆当圆角。 */
  strokePath(points: readonly Point[], closed: boolean, rgb: Rgb, width: number): void {
    const count = points.length;
    if (count < 2) return;
    const half = Math.max(0.1, width / 2);
    const segments = closed ? count : count - 1;
    for (let index = 0; index < segments; index += 1) {
      const from = points[index];
      const to = points[(index + 1) % count];
      if (from === undefined || to === undefined) continue;
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (length === 0) continue;
      const nx = ((-dy / length) * half);
      const ny = ((dx / length) * half);
      this.fillRings([[{ x: from.x + nx, y: from.y + ny }, { x: to.x + nx, y: to.y + ny }, { x: to.x - nx, y: to.y - ny }, { x: from.x - nx, y: from.y - ny }]], rgb);
    }
    for (const point of points) this.fillRings([arcPoints(point.x, point.y, half, 0, 360, Math.max(6, Math.ceil(half) * 4))], rgb);
  }

  /** 画一行文字（可含换行）。 */
  drawText(shape: Shape, font: TrueTypeFont | undefined): void {
    const size = shape.size ?? 12;
    const rgb = parseColor(shape.fill ?? "#000000") ?? [0, 0, 0];
    const content = shape.text ?? "";
    const anchor = shape.anchor ?? "start";
    const width = font === undefined ? content.length * size * 0.6 : font.measure(content, size);
    const left = (shape.x ?? 0) - (anchor === "middle" ? width / 2 : anchor === "end" ? width : 0);
    const lines = content.split("\n");
    lines.forEach((line, row) => {
      const baseline = (shape.y ?? 0) + row * size * 1.25;
      let x = left;
      const lineWidth = font === undefined ? line.length * size * 0.6 : font.measure(line, size);
      if (lines.length > 1) x = (shape.x ?? 0) - (anchor === "middle" ? lineWidth / 2 : anchor === "end" ? lineWidth : 0);
      for (const char of line) {
        if (font === undefined) {
          const box = [{ x: x + 1, y: baseline - size * 0.8 }, { x: x + size * 0.55, y: baseline - size * 0.8 }, { x: x + size * 0.55, y: baseline }, { x: x + 1, y: baseline }];
          this.strokePath(box, true, rgb, 1);
          x += size * 0.65;
          continue;
        }
        const glyph = font.glyph(char.codePointAt(0) ?? 0);
        const scale = size / font.unitsPerEm;
        const contours = glyph.contours.map((ring) => ring.map((point) => ({ x: x + point.x * scale, y: baseline - point.y * scale })));
        // 小字号笔画细，覆盖度不到 1，字会显得发灰；乘一个增益让半覆盖的笔画接近实色
        this.fillRings(contours, rgb, 1.8);
        if (shape.weight === "bold") for (const ring of contours) this.strokePath(ring, true, rgb, size * 0.04);
        x += glyph.advance * scale;
      }
    });
  }
}

/** 把一张图的绘图指令画成像素。 */
export function rasterize(display: Display, font: TrueTypeFont | undefined): Raster {
  const raster = new Raster(display.width, display.height);
  if (display.background !== undefined) raster.fill(display.background);
  for (const shape of display.shapes) {
    if (shape.kind === "text") {
      raster.drawText(shape, font);
      continue;
    }
    const fill = shape.fill === undefined ? undefined : parseColor(shape.fill);
    const stroke = shape.stroke === undefined ? undefined : parseColor(shape.stroke);
    const strokeWidth = shape.strokeWidth ?? 1;
    if (shape.kind === "circle") {
      const r = Math.max(0, shape.r ?? 0);
      const cx = shape.cx ?? 0;
      const cy = shape.cy ?? 0;
      if (fill !== undefined) raster.fillRings([arcPoints(cx, cy, r, 0, 360)], fill, shape.fillOpacity ?? 1);
      if (stroke !== undefined && strokeWidth > 0) {
        const inner = arcPoints(cx, cy, Math.max(0, r - strokeWidth / 2), 360, 0);
        raster.fillRings([arcPoints(cx, cy, r + strokeWidth / 2, 0, 360), inner], stroke);
      }
      continue;
    }
    const points = shape.points ?? [];
    if (points.length === 0) continue;
    if (shape.closed && fill !== undefined) raster.fillRings([points], fill, shape.fillOpacity ?? 1);
    if (stroke !== undefined && points.length >= 2) raster.strokePath(points, shape.closed === true, stroke, strokeWidth);
  }
  return raster;
}
