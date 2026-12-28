// image.ts — 图表的两张脸：同一份绘图指令，svg 写成文本，png 画成像素。
import { parseChartOption } from "./chart.ts";
import type { Display } from "./display.ts";
import { loadChartFont, type FontSource } from "./fonts.ts";
import { encodePng } from "./png.ts";
import { rasterize } from "./raster.ts";
import { buildSvg } from "./svg.ts";

export interface ChartOptions {
  width?: number;
  height?: number;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 640;

/** 模板算出来的 ECharts 风格选项 → 绘图指令。尺寸不给就是 1280 × 640。 */
export function chartFromOption(source: string, options: ChartOptions = {}): Display {
  return parseChartOption(source, options.width ?? DEFAULT_WIDTH, options.height ?? DEFAULT_HEIGHT);
}

/** 图表 SVG 文本。 */
export function chartSvg(source: string, options: ChartOptions = {}): string {
  return buildSvg(chartFromOption(source, options));
}

/** 图表 PNG 字节。字体不给就按常见位置找（找不到时文字画成方框）。 */
export function chartPng(optionText: string, options: ChartOptions = {}, font?: FontSource): { bytes: Uint8Array; fontPath: string | undefined } {
  const display = chartFromOption(optionText, options);
  const loaded = font ?? loadChartFont();
  const raster = rasterize(display, loaded?.font);
  return { bytes: encodePng(display.width, display.height, new Uint8Array(raster.data.buffer)), fontPath: loaded?.path };
}
