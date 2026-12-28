// svg.ts — 把绘图指令写成 SVG（矢量图；文字不转轮廓，由阅读器用系统里的中文字体显示）。
import type { Display, Point, Shape } from "./display.ts";
import { esc } from "./xml.ts";

/** 阅读器逐个尝试的字体：Windows、macOS、Linux 上常见的中文黑体。 */
export const SVG_FONT_FAMILY = "Microsoft YaHei, PingFang SC, Noto Sans CJK SC, Source Han Sans SC, WenQuanYi Micro Hei, sans-serif";

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n';

const n = (value: number | undefined): string => {
  const fixed = (value ?? 0).toFixed(2);
  return fixed.endsWith(".00") ? fixed.slice(0, -3) : fixed;
};
const points = (list: readonly Point[] | undefined): string => (list ?? []).map((point) => `${n(point.x)},${n(point.y)}`).join(" ");

function shapeSvg(shape: Shape): string {
  const fill = shape.fill === undefined ? "" : ` fill="${shape.fill}"${shape.fillOpacity !== undefined && shape.fillOpacity < 1 ? ` fill-opacity="${shape.fillOpacity}"` : ""}`;
  const stroke = shape.stroke === undefined ? "" : ` stroke="${shape.stroke}" stroke-width="${n(shape.strokeWidth ?? 1)}"`;
  if (shape.kind === "text") {
    return `<text x="${n(shape.x)}" y="${n(shape.y)}" font-size="${n(shape.size)}"${shape.fill === undefined ? "" : ` fill="${shape.fill}"`} text-anchor="${shape.anchor ?? "start"}"${shape.weight === "bold" ? ' font-weight="bold"' : ""}>${esc(shape.text ?? "")}</text>`;
  }
  if (shape.kind === "circle") return `<circle cx="${n(shape.cx)}" cy="${n(shape.cy)}" r="${n(shape.r)}"${fill || ' fill="none"'}${stroke}/>`;
  const list = shape.points ?? [];
  if (list.length === 0) return "";
  if (shape.closed) return `<polygon points="${points(list)}"${fill || ' fill="none"'}${stroke}/>`;
  return `<polyline points="${points(list)}" fill="none"${stroke || ' stroke="#000000"'} stroke-linejoin="round" stroke-linecap="round"/>`;
}

/** 把一张图的绘图指令写成 SVG 文本。 */
export function buildSvg(display: Display): string {
  const head = `<svg xmlns="http://www.w3.org/2000/svg" width="${display.width}" height="${display.height}" viewBox="0 0 ${display.width} ${display.height}">`;
  const background = display.background === undefined ? "" : `<rect width="100%" height="100%" fill="${display.background}"/>`;
  return `${XML_HEAD}${head}${background}<g font-family="${SVG_FONT_FAMILY}">${display.shapes.map(shapeSvg).join("")}</g></svg>\n`;
}
