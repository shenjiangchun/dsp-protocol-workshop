// chart.ts — 内置图表引擎：把 ECharts 风格的选项（模板算出来的 JSON）排成绘图指令（Display）。
// 支持折线（可带面积）、柱状（分组与堆叠）、散点、饼图（含环形），以及标题、图例、类目轴、数值轴（可左右两根）、
// 分割线、数值标签。svg 与 png 两个写出器共用这里的排版结果。
import { arcPoints, circle, PALETTE, polygon, polyline, text, textWidth, type Display, type Point, type Shape } from "./display.ts";

interface Series {
  type: "line" | "bar" | "scatter" | "pie";
  name: string;
  color?: string;
  values: Array<number | null>;
  /** 每个点自带的名字（饼图用）。 */
  names: string[];
  stack?: string;
  area: boolean;
  label: boolean;
  /** 用第几根数值轴：0 左边，1 右边。 */
  axis: number;
  radius?: unknown;
  center?: unknown;
}

interface Axis {
  type?: string;
  data?: unknown;
  min?: unknown;
  max?: unknown;
  scale?: boolean;
  show?: boolean;
  splitLine?: { show?: boolean };
}

interface Option {
  title?: { text?: string; subtext?: string; left?: unknown };
  color?: unknown;
  legend?: { show?: boolean; top?: unknown; bottom?: unknown; right?: unknown; data?: unknown };
  grid?: { left?: unknown; right?: unknown; top?: unknown; bottom?: unknown };
  xAxis?: unknown;
  yAxis?: unknown;
  series?: unknown;
  backgroundColor?: string;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const AXIS_TEXT = "#6E7079";
const AXIS_LINE = "#333333";
const SPLIT_LINE = "#E0E6F1";
const TEXT = "#333333";
const TYPES: ReadonlySet<string> = new Set(["line", "bar", "scatter", "pie"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const num = (value: unknown, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
/** 像素数，或相对 base 的百分比（"60%"）。 */
const percent = (value: unknown, base: number, fallback: number): number =>
  typeof value === "string" && value.trim().endsWith("%") && value.trim() !== "" ? (parseFloat(value) / 100) * base : num(value, fallback);
const listOf = (value: unknown | undefined): Record<string, unknown>[] =>
  value === undefined ? [] : Array.isArray(value) ? value.filter(isRecord) : isRecord(value) ? [value] : [];
const round = (value: number): number => Number(value.toPrecision(12));
const grouped = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 解析模板算出来的选项文本：必须是带 series 数组的 JSON，排成 width × height 的一张图。 */
export function parseChartOption(source: string, width: number, height: number): Display {
  let option: unknown;
  try {
    option = JSON.parse(source);
  } catch (error) {
    throw new Error(`图表选项不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(option) || !Array.isArray(option.series)) throw new Error("图表选项要是一个对象，里面要有 series 数组");
  return layout(option as Option, Math.max(16, Math.floor(width)), Math.max(16, Math.floor(height)));
}

function normalizeSeries(raw: unknown, index: number): Series {
  if (!isRecord(raw)) throw new Error(`series 的第 ${index + 1} 项不是对象`);
  const type = typeof raw.type === "string" ? raw.type : "line";
  if (!TYPES.has(type)) throw new Error(`不支持的图表类型 ${type}（支持 line、bar、scatter、pie）`);
  const values: Array<number | null> = [];
  const names: string[] = [];
  for (const item of Array.isArray(raw.data) ? raw.data : []) {
    const record = isRecord(item) ? item : undefined;
    const value = record === undefined ? item : record.value;
    values.push(typeof value === "number" && Number.isFinite(value) ? value : null);
    names.push(record !== undefined && typeof record.name === "string" ? record.name : `第 ${values.length} 项`);
  }
  const itemStyle = isRecord(raw.itemStyle) ? raw.itemStyle : {};
  const lineStyle = isRecord(raw.lineStyle) ? raw.lineStyle : {};
  const color = [itemStyle.color, lineStyle.color, raw.color].find((candidate): candidate is string => typeof candidate === "string");
  return {
    type: type as Series["type"],
    name: typeof raw.name === "string" ? raw.name : `系列${index + 1}`,
    ...(color === undefined ? {} : { color }),
    values,
    names,
    ...(typeof raw.stack === "string" ? { stack: raw.stack } : {}),
    area: raw.areaStyle !== undefined && raw.areaStyle !== null,
    label: isRecord(raw.label) && raw.label.show === true,
    axis: Math.max(0, Math.floor(num(raw.yAxisIndex, 0))),
    radius: raw.radius,
    center: raw.center,
  };
}

// ───────────── 数值轴的刻度 ─────────────

/** 把一个大概的步长取整到 1、2、2.5、5、10 的量级。 */
function niceStep(raw: number): number {
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  const frac = raw / base;
  return (frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10) * base;
}

interface Domain {
  min: number;
  max: number;
  step: number;
  ticks: number[];
}

function niceDomain(min: number, max: number, count: number): Domain {
  if (min === max) {
    if (min >= 0) max = min + 1;
    else min = max - 1;
  }
  const step = niceStep((max - min) / count);
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks: number[] = [];
  for (let value = lo; value <= hi + step / 2; value += step) ticks.push(round(value));
  return { min: lo, max: hi, step, ticks };
}

/** 轴的刻度文字：大数用万、亿，小数按步长留位数，整数加千分位。 */
export function formatTick(value: number, step: number): string {
  const abs = Math.abs(value);
  // 小数位数跟着步长走：0.5 留 1 位，0.25 留 2 位，0.025 留 3 位
  let decimals = step < 1 ? Math.min(6, Math.max(0, -Math.floor(Math.log10(step) + 1e-9))) : 0;
  if (step < 1 && (step * 10 ** decimals) % 1 !== 0) decimals += 1;
  const short = (scaled: number): string => {
    const trimmed = Number(scaled.toFixed(2));
    return String(trimmed);
  };
  if (abs >= 1e8) return `${short(value / 1e8)}亿`;
  if (abs >= 1e5) return `${short(value / 1e4)}万`;
  const [whole, fraction] = value.toFixed(decimals).split(".");
  return fraction === undefined || fraction === "" ? grouped(whole ?? "0") : `${grouped(whole ?? "0")}.${fraction}`;
}

/** 数据标签上的数字：整数加千分位，小数最多留两位。 */
const formatValue = (value: number): string => formatTick(value, Number.isInteger(value) ? 1 : 0.01);

// ───────────── 排版 ─────────────

function layout(option: Option, width: number, height: number): Display {
  const shapes: Shape[] = [];
  const palette = Array.isArray(option.color) && option.color.length > 0 ? option.color.map(String) : PALETTE;
  const list = (option.series as unknown[]).map(normalizeSeries);
  if (list.length === 0) throw new Error("图表选项的 series 是空的");
  const background = option.backgroundColor === "transparent" ? undefined : (option.backgroundColor ?? "#ffffff");
  let top = 0;

  if (typeof option.title?.text === "string" && option.title.text !== "") {
    const centered = option.title.left === "center";
    shapes.push(text(centered ? width / 2 : 12, 28, option.title.text, 18, TEXT, centered ? "middle" : "start", "bold"));
    top += 36;
    if (typeof option.title.subtext === "string" && option.title.subtext !== "") {
      shapes.push(text(centered ? width / 2 : 12, top + 8, option.title.subtext, 13, "#666666", centered ? "middle" : "start"));
      top += 22;
    }
  }

  // 图例：只在写了 legend 时出现。给了 right 放右边竖排，给了 bottom 放底部，其余放顶部。
  const legend = option.legend;
  const showLegend = legend !== undefined && legend.show !== false;
  const pie = list.every((item) => item.type === "pie");
  const names = pie ? [...new Set(list.flatMap((item) => item.names))] : list.map((item) => item.name);
  const legendNames = Array.isArray(legend?.data) ? legend.data.map(String) : names;
  const atRight = showLegend && legend?.right !== undefined;
  const atBottom = showLegend && !atRight && legend?.bottom !== undefined;
  const itemWidths = legendNames.map((name) => 18 + textWidth(name, 12));
  const legendWidth = itemWidths.reduce((sum, item) => sum + item + 12, 0);
  const swatch = (x: number, y: number, index: number): void => {
    shapes.push(polygon([{ x, y: y - 7 }, { x: x + 12, y: y - 7 }, { x: x + 12, y: y + 5 }, { x, y: y + 5 }], palette[index % palette.length] ?? "#999999"));
  };
  const rowHeight = 24;

  const grid = option.grid ?? {};
  const plotLeft = num(grid.left, 64);
  let plotRight = width - num(grid.right, 24);
  let plotTop = num(grid.top, top + 12);
  let plotBottom = height - num(grid.bottom, 46);
  if (showLegend && !atRight && !atBottom) {
    if (grid.top === undefined) plotTop += rowHeight;
    let x = Math.max(8, (width - legendWidth + 12) / 2);
    legendNames.forEach((name, index) => {
      swatch(x, top + 15, index);
      shapes.push(text(x + 17, top + 19, name, 12, TEXT));
      x += (itemWidths[index] ?? 0) + 12;
    });
  } else if (atBottom) {
    if (grid.bottom === undefined) plotBottom -= rowHeight;
    let x = Math.max(8, (width - legendWidth + 12) / 2);
    legendNames.forEach((name, index) => {
      swatch(x, height - 10, index);
      shapes.push(text(x + 17, height - 6, name, 12, TEXT));
      x += (itemWidths[index] ?? 0) + 12;
    });
  } else if (atRight) {
    const column = Math.max(...itemWidths) + 32;
    if (grid.right === undefined) plotRight -= column;
    let y = plotTop + 16;
    legendNames.forEach((name, index) => {
      swatch(width - column + 12, y, index);
      shapes.push(text(width - column + 29, y + 4, name, 12, TEXT));
      y += 22;
    });
  }

  const box: Box = { x: plotLeft, y: plotTop, w: Math.max(10, plotRight - plotLeft), h: Math.max(10, plotBottom - plotTop) };
  const cartesian = list.filter((item) => item.type !== "pie");
  if (cartesian.length === 0) {
    drawPie(shapes, list[0] as Series, box, palette);
    return { width, height, background, shapes };
  }

  // 数值轴：第一根画在左边，第二根画在右边（系列的 yAxisIndex 挑轴）。
  const yAxes = listOf(option.yAxis);
  const axisCount = Math.min(2, Math.max(1, yAxes.length));
  const axisOf = (item: Series): number => Math.min(item.axis, axisCount - 1);
  const scales = new Map<number, (value: number) => number>();
  const bottom = box.y + box.h;
  for (let index = 0; index < axisCount; index += 1) {
    const axis: Axis = yAxes[index] ?? {};
    const members = cartesian.filter((item) => axisOf(item) === index);
    if (index > 0 && members.length === 0) continue;
    const domain = domainOf(members, axis);
    const scale = (value: number): number => bottom - ((value - domain.min) / (domain.max - domain.min || 1)) * box.h;
    scales.set(index, scale);
    const onRight = index > 0;
    for (const tick of domain.ticks) {
      const y = scale(tick);
      if (axis.show === false) continue;
      if (!onRight && axis.splitLine?.show !== false) shapes.push(polyline([{ x: box.x, y }, { x: box.x + box.w, y }], SPLIT_LINE, 1));
      shapes.push(text(onRight ? box.x + box.w + 8 : box.x - 8, y + 4, formatTick(tick, domain.step), 12, AXIS_TEXT, onRight ? "start" : "end"));
    }
    if (onRight && axis.show !== false) shapes.push(polyline([{ x: box.x + box.w, y: box.y }, { x: box.x + box.w, y: bottom }], AXIS_LINE, 1));
  }
  const fallback = (value: number): number => bottom - value * box.h;
  const yAt = (axis: number): ((value: number) => number) => scales.get(axis) ?? fallback;

  // 类目轴：底线、刻度、文字；挤不下时隔几个画一个。
  const xAxis: Axis = listOf(option.xAxis)[0] ?? {};
  const categories = categoriesOf(xAxis, cartesian);
  const band = box.w / categories.length;
  const xAt = (index: number): number => box.x + band * (index + 0.5);
  if (xAxis.show !== false) {
    shapes.push(polyline([{ x: box.x, y: bottom }, { x: box.x + box.w, y: bottom }], AXIS_LINE, 1));
    const widest = Math.max(...categories.map((label) => textWidth(label, 12)));
    const every = Math.max(1, Math.ceil(widest / Math.max(1, band)));
    categories.forEach((label, index) => {
      if (index % every !== 0) return;
      shapes.push(polyline([{ x: xAt(index), y: bottom }, { x: xAt(index), y: bottom + 5 }], AXIS_LINE, 1));
      shapes.push(text(xAt(index), bottom + 18, truncate(label, band * every * 0.95), 12, AXIS_TEXT, "middle"));
    });
  }

  drawCartesian(shapes, list, { count: categories.length, band, xAt, yAt }, palette);
  return { width, height, background, shapes };
}

function categoriesOf(xAxis: Axis, list: Series[]): string[] {
  const declared = Array.isArray(xAxis.data) ? xAxis.data.map((item) => String(isRecord(item) ? (item.value ?? "") : (item ?? ""))) : [];
  const longest = Math.max(0, ...list.map((item) => item.values.length));
  const out = declared.slice(0, Math.max(declared.length, longest));
  for (let index = declared.length; index < longest; index += 1) out.push(`${index + 1}`);
  return out.length > 0 ? out : ["1"];
}

function truncate(label: string, width: number): string {
  if (textWidth(label, 12) <= width) return label;
  let out = label;
  while (out.length > 1 && textWidth(`${out}…`, 12) > width) out = out.slice(0, -1);
  return `${out}…`;
}

/** 轴的取值范围：系列里的值（柱状默认含 0），再用轴上给的 min、max 覆盖。 */
function domainOf(members: Series[], axis: Axis): Domain {
  let lo = Infinity;
  let hi = -Infinity;
  for (const item of members) {
    for (const value of item.values) {
      if (value === null) continue;
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0;
    hi = 1;
  }
  if (axis.scale !== true && !members.every((item) => item.type === "scatter")) lo = Math.min(lo, 0);
  if (typeof axis.min === "number") lo = axis.min;
  if (typeof axis.max === "number") hi = axis.max;
  return niceDomain(lo, hi, 5);
}

interface Frame {
  count: number;
  band: number;
  xAt: (index: number) => number;
  yAt: (axis: number) => (value: number) => number;
}

function rect(shapes: Shape[], x: number, w: number, y0: number, y1: number, color: string | undefined): number {
  const top = Math.min(y0, y1);
  const h = Math.abs(y1 - y0);
  shapes.push(polygon([{ x, y: top }, { x: x + w, y: top }, { x: x + w, y: top + h }, { x, y: top + h }], color ?? "#999999"));
  return h;
}

/** 连成一段的折线：空值把线断开。start 是这一段在数据里的起始下标。 */
interface Run {
  start: number;
  points: Point[];
}

function runs(item: Series, frame: Frame, scale: (value: number) => number): Run[] {
  const out: Run[] = [];
  let current: Run = { start: 0, points: [] };
  item.values.forEach((value, index) => {
    if (value === null) {
      if (current.points.length > 0) out.push(current);
      current = { start: index + 1, points: [] };
      return;
    }
    current.points.push({ x: frame.xAt(index), y: scale(value) });
  });
  if (current.points.length > 0) out.push(current);
  return out;
}

/** 画折线、柱状、散点：柱子与面积先画，线和点后画。 */
function drawCartesian(shapes: Shape[], list: Series[], frame: Frame, palette: readonly string[]): void {
  const colorOf = (item: Series): string => item.color ?? palette[list.indexOf(item) % palette.length] ?? "#999999";
  // 柱子的分组：有 stack 的系列共用一列，没有的各占一列
  const units: string[] = [];
  const unitOf = (item: Series): number => {
    const key = item.stack ?? `#${list.indexOf(item)}`;
    if (!units.includes(key)) units.push(key);
    return units.indexOf(key);
  };
  list.forEach(unitOf);
  const slot = (frame.band * 0.7) / units.length;
  const barWidth = units.length === 1 ? frame.band * 0.5 : slot * 0.86;
  const centerOf = (item: Series, index: number): number => frame.xAt(index) + (unitOf(item) - (units.length - 1) / 2) * slot;

  for (const item of list) {
    const scale = frame.yAt(Math.min(item.axis, 1));
    if (item.type === "bar" && item.stack === undefined) {
      item.values.forEach((value, index) => {
        if (value === null) return;
        const x = centerOf(item, index) - barWidth / 2;
        rect(shapes, x, barWidth, scale(0), scale(value), colorOf(item));
        if (item.label) shapes.push(text(x + barWidth / 2, Math.min(scale(0), scale(value)) - 5, formatValue(value), 11, TEXT, "middle"));
      });
    } else if (item.type === "line" && item.area) {
      for (const run of runs(item, frame, scale)) {
        const first = run.points[0];
        const last = run.points.at(-1);
        if (first === undefined || last === undefined) continue;
        shapes.push(polygon([...run.points, { x: last.x, y: scale(0) }, { x: first.x, y: scale(0) }], colorOf(item), undefined, undefined, 0.15));
      }
    }
  }

  // 堆叠的柱子：同一个 stack 的系列按先后摞起来，正负各自累计
  const stacks = units.filter((key) => !key.startsWith("#"));
  for (const key of stacks) {
    const members = list.filter((item) => item.stack === key);
    const up = new Map<number, number>();
    const down = new Map<number, number>();
    for (const item of members) {
      const scale = frame.yAt(Math.min(item.axis, 1));
      item.values.forEach((value, index) => {
        if (value === null) return;
        const base = value >= 0 ? (up.get(index) ?? 0) : (down.get(index) ?? 0);
        if (value >= 0) up.set(index, base + value);
        else down.set(index, base + value);
        const cx = centerOf(item, index);
        const height = rect(shapes, cx - barWidth / 2, barWidth, scale(base), scale(base + value), colorOf(item));
        if (item.label && height >= 14) shapes.push(text(cx, (scale(base) + scale(base + value)) / 2 + 4, formatValue(value), 11, "#ffffff", "middle"));
      });
    }
  }

  for (const item of list) {
    const scale = frame.yAt(Math.min(item.axis, 1));
    if (item.type === "line") {
      for (const run of runs(item, frame, scale)) {
        if (run.points.length >= 2) shapes.push(polyline(run.points, colorOf(item), 2));
        if (run.points.length <= 400) for (const point of run.points) shapes.push(circle(point.x, point.y, 3.5, "#ffffff", colorOf(item), 1.5));
        if (item.label) run.points.forEach((point, at) => shapes.push(text(point.x, point.y - 8, formatValue(item.values[run.start + at] ?? 0), 11, TEXT, "middle")));
      }
    } else if (item.type === "scatter") {
      item.values.forEach((value, index) => {
        if (value !== null) shapes.push(circle(frame.xAt(index), scale(value), 5, colorOf(item), undefined, undefined, 0.75));
      });
    }
  }
}

function drawPie(shapes: Shape[], series: Series, box: Box, palette: readonly string[]): void {
  const items = series.values.map((value, index) => ({ value: value ?? 0, name: series.names[index] ?? `第 ${index + 1} 项` })).filter((item) => item.value > 0);
  const total = items.reduce((sum, item) => sum + item.value, 0);
  const limit = Math.min(box.w, box.h) / 2 - 36;
  const center = Array.isArray(series.center) ? series.center : [];
  const cx = box.x + percent(center[0], box.w, box.w / 2);
  const cy = box.y + percent(center[1], box.h, box.h / 2);
  const radius = Array.isArray(series.radius) ? series.radius : [0, series.radius];
  const base = Math.min(box.w, box.h) / 2;
  const r1 = Math.max(4, percent(radius[1] ?? radius[0], base, limit * 0.8));
  const r0 = Math.max(0, Math.min(r1 - 2, percent(radius[0], base, 0)));
  if (total <= 0) {
    shapes.push(text(cx, cy + 4, "无数据", 13, AXIS_TEXT, "middle"));
    return;
  }
  let angle = 0;
  items.forEach((item, index) => {
    const sweep = (item.value / total) * 360;
    const outer = arcPoints(cx, cy, r1, angle, angle + sweep);
    const inner = r0 > 0 ? arcPoints(cx, cy, r0, angle + sweep, angle) : [{ x: cx, y: cy }];
    shapes.push(polygon([...outer, ...inner], palette[index % palette.length] ?? "#999999", "#ffffff", 2));
    const mid = ((angle + sweep / 2) * Math.PI) / 180;
    const side = Math.sin(mid);
    const anchor: "start" | "middle" | "end" = side > 0.15 ? "start" : side < -0.15 ? "end" : "middle";
    const lx = cx + (r1 + 12) * side;
    const ly = cy - (r1 + 12) * Math.cos(mid);
    shapes.push(polyline([{ x: cx + (r1 + 2) * side, y: cy - (r1 + 2) * Math.cos(mid) }, { x: lx, y: ly }], AXIS_LINE, 1));
    shapes.push(text(lx + (anchor === "start" ? 4 : anchor === "end" ? -4 : 0), ly + 4, `${item.name} ${((item.value / total) * 100).toFixed(1)}%`, 12, TEXT, anchor));
    angle += sweep;
  });
}
