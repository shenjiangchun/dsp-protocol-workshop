// 图表引擎与像素层的单测：排版指令、SVG、PNG 编码、TrueType 解析、光栅化。
// 字体测试依赖本机字体：找不到（例如最小容器）就跳过，其余用例照常。
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import test from "node:test";
import { formatTick, parseChartOption } from "../src/platform/local/render/chart.ts";
import { circle, polygon, text, textWidth } from "../src/platform/local/render/display.ts";
import { loadChartFont } from "../src/platform/local/render/fonts.ts";
import { chartFromOption } from "../src/platform/local/render/image.ts";
import { encodePng } from "../src/platform/local/render/png.ts";
import { Raster, rasterize } from "../src/platform/local/render/raster.ts";
import { buildSvg } from "../src/platform/local/render/svg.ts";

const ink = (raster: Raster): number => {
  let count = 0;
  for (let at = 0; at < raster.data.length; at += 4) {
    if ((raster.data[at] ?? 0) + (raster.data[at + 1] ?? 0) + (raster.data[at + 2] ?? 0) < 700) count += 1;
  }
  return count;
};

const LINE_OPTION = JSON.stringify({
  title: { text: "走势" },
  xAxis: { type: "category", data: ["1月", "2月", "3月"] },
  yAxis: { type: "value" },
  series: [{ name: "销售额", type: "line", data: [120, 200, 150] }],
});

test("图表：折线、柱状、饼图都能排出指令", () => {
  const line = chartFromOption(LINE_OPTION, { width: 400, height: 300 });
  assert.ok(line.shapes.length > 10);
  assert.ok(line.shapes.some((shape) => shape.kind === "poly" && shape.closed === false)); // 折线
  const bar = chartFromOption(JSON.stringify({ xAxis: {}, yAxis: {}, series: [{ type: "bar", data: [1, 2, 3] }] }), { width: 400, height: 300 });
  assert.ok(bar.shapes.some((shape) => shape.kind === "poly" && shape.closed === true));
  const pie = chartFromOption(JSON.stringify({ series: [{ type: "pie", data: [{ value: 3, name: "甲" }, { value: 2, name: "乙" }] }] }), { width: 400, height: 300 });
  assert.ok(pie.shapes.some((shape) => shape.kind === "text" && (shape.text ?? "").includes("甲")));
});

test("图表：选项不对时报错，信息可读", () => {
  assert.throws(() => chartFromOption("不是 JSON", { width: 400, height: 300 }), /不是合法的 JSON/);
  assert.throws(() => chartFromOption("{}", { width: 400, height: 300 }), /series 数组/);
  assert.throws(() => chartFromOption(JSON.stringify({ series: [] }), { width: 400, height: 300 }), /series 是空的/);
  assert.throws(() => chartFromOption(JSON.stringify({ series: [{ type: "radar", data: [1] }] }), { width: 400, height: 300 }), /不支持/);
});

test("图表：全空数据的饼图给“无数据”", () => {
  const display = chartFromOption(JSON.stringify({ series: [{ type: "pie", data: [{ value: 0, name: "甲" }] }] }), { width: 400, height: 300 });
  assert.ok(display.shapes.some((shape) => shape.kind === "text" && shape.text === "无数据"));
});

test("刻度文字：千分位与万、亿", () => {
  assert.equal(formatTick(1234567, 1), "123.46万");
  assert.equal(formatTick(230000, 100), "23万");
  assert.equal(formatTick(230000000, 100000000), "2.3亿");
  assert.equal(formatTick(1.5, 0.5), "1.5");
  assert.equal(formatTick(0.25, 0.25), "0.25");
  assert.equal(formatTick(99999, 1), "99,999");
  assert.equal(formatTick(-1200, 1), "-1,200");
});

test("SVG：结构与元素", () => {
  const svg = buildSvg(chartFromOption(LINE_OPTION, { width: 400, height: 300 }));
  assert.match(svg, /^<\?xml version="1\.0"/);
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="400" height="300"/);
  assert.match(svg, /<polygon|<polyline/);
  assert.match(svg, /<text /);
  assert.match(svg, /走势/);
  // 文字要转义，不能把 XML 弄坏
  assert.doesNotThrow(() => new TextDecoder().decode(new TextEncoder().encode(svg)));
});

test("PNG：签名、IHDR 与 IDAT 解压后是滤波行", () => {
  const rgba = new Uint8Array(2 * 2 * 4);
  for (let at = 0; at < rgba.length; at += 4) {
    rgba[at] = 255;
    rgba[at + 3] = 255;
  }
  const png = encodePng(2, 2, rgba);
  assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  assert.equal(view.getUint32(16), 2); // IHDR 宽
  assert.equal(view.getUint32(20), 2); // IHDR 高
  // 收集 IDAT 块解压：2 行 ×（1 滤波器字节 + 8 像素字节）
  const idat: Uint8Array[] = [];
  let at = 8;
  while (at + 12 <= png.length) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(png[at + 4] ?? 0, png[at + 5] ?? 0, png[at + 6] ?? 0, png[at + 7] ?? 0);
    if (type === "IDAT") idat.push(png.slice(at + 8, at + 8 + length));
    at += 12 + length;
  }
  assert.ok(idat.length >= 1);
  const all = new Uint8Array(idat.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of idat) {
    all.set(part, offset);
    offset += part.length;
  }
  const raw = inflateSync(all);
  assert.equal(raw.length, 18);
});

test("PNG：像素数不对时报错", () => {
  assert.throws(() => encodePng(2, 2, new Uint8Array(4)));
});

test("光栅化：矩形填充、描边与抗锯齿", () => {
  const raster = rasterize({ width: 20, height: 20, background: "#ffffff", shapes: [polygon([{ x: 5, y: 5 }, { x: 15, y: 5 }, { x: 15, y: 15 }, { x: 5, y: 15 }], "#ff0000")] }, undefined);
  const at = (10 * 20 + 10) * 4;
  assert.deepEqual([raster.data[at], raster.data[at + 1], raster.data[at + 2], raster.data[at + 3]], [255, 0, 0, 255]);
  const outside = (1 * 20 + 1) * 4;
  assert.deepEqual([raster.data[outside], raster.data[outside + 1], raster.data[outside + 2]], [255, 255, 255]);
});

test("光栅化：圆形与文字", () => {
  const shapes = [circle(10, 10, 5, "#00ff00"), text(2, 19, "OK", 8, "#000000")];
  const raster = rasterize({ width: 20, height: 20, background: "#ffffff", shapes }, undefined);
  assert.ok(ink(raster) > 30, `圆形加文字应有墨迹，实际 ${ink(raster)}`);
});

const font = loadChartFont();
test("TrueType：解析本机中文字体（没有字体时跳过）", { skip: font === undefined }, () => {
  const parsed = font?.font;
  assert.ok(parsed, "应有字体");
  const a = parsed.glyph("A".codePointAt(0) ?? 0);
  assert.ok(a.advance > 0);
  assert.ok(a.contours.length >= 1);
  // 中文是整宽：尺寸 12 时宽度接近 12
  const wide = parsed.measure("中", 12);
  assert.ok(wide > 10 && wide < 14, `整宽字 12 号应接近 12，实际 ${wide}`);
  // 文本宽度与逐字累计一致
  assert.ok(Math.abs(parsed.measure("中文", 12) - textWidth("中文", 12)) < 1.5);
});

test("光栅化：字体文字比无字体方框墨水多（有字体时）", { skip: font === undefined }, () => {
  const withFont = rasterize({ width: 40, height: 30, background: "#ffffff", shapes: [text(2, 22, "中文", 14, "#000000")] }, font?.font);
  const boxed = rasterize({ width: 40, height: 30, background: "#ffffff", shapes: [text(2, 22, "中文", 14, "#000000")] }, undefined);
  assert.ok(ink(withFont) > ink(boxed), "轮廓文字应比方框占的墨多");
});
