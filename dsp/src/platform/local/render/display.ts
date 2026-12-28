// display.ts — 绘图指令：图表引擎排出来的图由这些指令组成，svg 与 png 两个写出器各画一遍，排版结果只有一份。
import { measure } from "./pdf.ts";

export interface Point {
  x: number;
  y: number;
}

export interface Shape {
  kind: "poly" | "circle" | "text";
  /** poly：折线的顶点；circle 不用。 */
  points?: readonly Point[];
  /** poly：是否闭合（闭合就是多边形，否则是折线）。 */
  closed?: boolean;
  /** circle 的圆心与半径。 */
  cx?: number;
  cy?: number;
  r?: number;
  /** text：基线位置、内容、字号。 */
  x?: number;
  y?: number;
  text?: string;
  size?: number;
  anchor?: "start" | "middle" | "end";
  weight?: "normal" | "bold";
  /** 颜色都是 #RRGGBB；不画的那一项不填。 */
  fill?: string;
  /** 0 到 1。 */
  fillOpacity?: number;
  stroke?: string;
  strokeWidth?: number;
}

export interface Display {
  width: number;
  height: number;
  /** 底色；不给就是透明。 */
  background?: string;
  shapes: Shape[];
}

/** ECharts 的默认配色。 */
export const PALETTE: readonly string[] = ["#5470c6", "#91cc75", "#fac858", "#ee6666", "#73c0de", "#3ba272", "#fc8452", "#9a60b4", "#ea7ccc"];

/** 文字的宽度（近似：西文按 Helvetica 的字宽，汉字一字一em）。 */
export const textWidth = (text: string, size: number): number => measure(text, { size, bold: false, code: false, color: "000000" });

/** #RGB 或 #RRGGBB 转成 0 到 255 的三个分量；认不出返回 undefined。 */
export function parseColor(color: string | undefined): [number, number, number] | undefined {
  if (color === undefined) return undefined;
  const hex = color.startsWith("#") ? color.slice(1) : color;
  const full = hex.length === 3 ? hex.split("").map((char) => char + char).join("") : hex;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return undefined;
  return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as [number, number, number];
}

export function polygon(points: readonly Point[], fill?: string, stroke?: string, strokeWidth?: number, fillOpacity?: number): Shape {
  return { kind: "poly", points, closed: true, fill, stroke, strokeWidth, fillOpacity };
}

export function polyline(points: readonly Point[], stroke: string, strokeWidth: number): Shape {
  return { kind: "poly", points, closed: false, stroke, strokeWidth };
}

export function circle(cx: number, cy: number, r: number, fill?: string, stroke?: string, strokeWidth?: number, fillOpacity?: number): Shape {
  return { kind: "circle", cx, cy, r, fill, stroke, strokeWidth, fillOpacity };
}

export function text(x: number, y: number, content: string, size: number, fill?: string, anchor: "start" | "middle" | "end" = "start", weight: "normal" | "bold" = "normal"): Shape {
  return { kind: "text", x, y, text: content, size, fill, anchor, weight };
}

/** 圆（或圆弧）的顶点：从角度 a0 到 a1（度，12 点方向为 0，顺时针）。 */
export function arcPoints(cx: number, cy: number, r: number, a0: number, a1: number, segments = Math.max(8, Math.ceil(Math.abs(a1 - a0) / 4))): Point[] {
  const out: Point[] = [];
  for (let index = 0; index <= segments; index += 1) {
    const angle = ((a0 + ((a1 - a0) * index) / segments) * Math.PI) / 180;
    out.push({ x: cx + r * Math.sin(angle), y: cy - r * Math.cos(angle) });
  }
  return out;
}
