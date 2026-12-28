// port.ts — 内置的文件类渲染（RenderPort）：xlsx、docx、pptx、pdf、parquet、svg、png。
// 纯 TypeScript 实现，不依赖外部服务：本机（local）与内网默认都用它；平台有自己的渲染服务时可以整个替换。
// 请求的形态见 tools/render/files.ts 的 buildRequest：sheets（xlsx）、template（图表选项或文档文本）、inputs（行数组或文本）。
import type { RenderOutput, RenderPort, RenderRequest, SheetSpec } from "../../ports.ts";
import { buildDocx } from "./docx.ts";
import { loadChartFont, type FontSource } from "./fonts.ts";
import { chartFromOption } from "./image.ts";
import { buildParquet } from "./parquet.ts";
import { buildPdf, type PdfOptions } from "./pdf.ts";
import { buildPptx, documentToPptx } from "./pptx.ts";
import { toDocument } from "./parse-doc.ts";
import { buildSvg } from "./svg.ts";
import { encodePng } from "./png.ts";
import { rasterize } from "./raster.ts";
import { buildXlsx, type SheetData } from "./xlsx.ts";

const MEDIA: Readonly<Record<string, string>> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  parquet: "application/vnd.apache.parquet",
  png: "image/png",
  svg: "image/svg+xml",
};

/** 内置渲染器支持的目标。 */
export const LOCAL_RENDER_TARGETS: readonly string[] = ["xlsx", "docx", "pptx", "pdf", "parquet", "svg", "png"];

/** 图表 PNG 用的字体（按常见位置找）。找不到时文字画成方框。 */
export function builtinFont(): FontSource | undefined {
  return loadChartFont();
}

/** 内置的文件类渲染端口。字体在第一次渲染 png 时才加载，之后复用。 */
export function createLocalRenderPort(): RenderPort {
  let font: FontSource | null | undefined;
  const fontOf = (): FontSource | undefined => {
    if (font === undefined) font = builtinFont() ?? null;
    return font ?? undefined;
  };
  return {
    targets: () => [...LOCAL_RENDER_TARGETS],
    async render(req: RenderRequest): Promise<RenderOutput> {
      const target = req.target.trim().toLowerCase();
      const output = renderTarget(target, req, fontOf());
      return { media: MEDIA[target] ?? "application/octet-stream", bytes: output };
    },
  };
}

function renderTarget(target: string, req: RenderRequest, font: FontSource | undefined): Uint8Array | string {
  const options = req.options ?? {};
  if (target === "xlsx") {
    const sheets = (req.sheets ?? []).map((spec) => sheetOf(req, spec));
    if (sheets.length === 0) throw new Error("xlsx 目标需要 <sheets> 声明（每个 sheet 的 from 指向产出行数组的步骤）");
    return buildXlsx(sheets);
  }
  if (target === "svg" || target === "png") {
    if (req.template === undefined) throw new Error(`${target} 目标需要 template（ECharts 风格的图表选项）`);
    const width = intOf(options.width, 1280);
    const height = intOf(options.height, 640);
    const display = chartFromOption(req.template, { width, height });
    if (target === "svg") return buildSvg(display);
    const raster = rasterize(display, font?.font);
    return encodePng(display.width, display.height, new Uint8Array(raster.data.buffer));
  }
  if (target === "parquet") {
    const rows = firstRows(req);
    if (rows === undefined) throw new Error("parquet 目标需要至少一个产出行数组的依赖（from 指向表格步骤）");
    return buildParquet(rows, { name: req.options?.name ?? "dsp" });
  }
  if (target === "pdf" || target === "docx" || target === "pptx") {
    const source = req.template ?? firstText(req);
    if (source === undefined) throw new Error(`${target} 目标需要一个文本产物作为输入（from 指向产出 md/html 的步骤）`);
    const doc = toDocument(source, options.title);
    if (target === "pdf") {
      const pdfOptions: PdfOptions = { pageSize: options.pageSize as PdfOptions["pageSize"], orientation: options.orientation as PdfOptions["orientation"] };
      if (pdfOptions.pageSize !== "A4" && pdfOptions.pageSize !== "A3" && pdfOptions.pageSize !== "letter") delete pdfOptions.pageSize;
      if (pdfOptions.orientation !== "landscape" && pdfOptions.orientation !== "portrait") delete pdfOptions.orientation;
      return buildPdf(doc, pdfOptions);
    }
    if (target === "docx") return buildDocx(doc);
    return documentToPptx(doc);
  }
  throw new Error(`不支持的目标：${target}（内置渲染器支持 ${LOCAL_RENDER_TARGETS.join("、")}）`);
}

/** 工作表：from 指向的 inputs 条目是行对象数组；columns 把列名换成标签，formats 给数值列格式。 */
function sheetOf(req: RenderRequest, spec: SheetSpec): SheetData {
  const input = req.inputs[spec.from];
  if (!Array.isArray(input)) throw new Error(`工作表 "${spec.name}" 引用的 "${spec.from}" 不是行数组`);
  const records = input.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row));
  const first = records[0];
  const names = spec.columns?.map((column) => column.name) ?? (first === undefined ? [] : Object.keys(first));
  const labels = new Map(spec.columns?.map((column) => [column.name, column.label ?? column.name]) ?? []);
  // 格式的键是列名（协议里的写法），这里换成标签，因为工作表里按标签找列
  const formats = Object.fromEntries(Object.entries(spec.formats ?? {}).map(([name, code]) => [labels.get(name) ?? name, code]));
  return {
    name: spec.name,
    columns: names.map((name) => labels.get(name) ?? name),
    rows: records.map((row) => names.map((name) => row[name])),
    ...(Object.keys(formats).length === 0 ? {} : { formats }),
  };
}

/** 第一个行数组依赖。 */
function firstRows(req: RenderRequest): readonly unknown[] | undefined {
  for (const value of Object.values(req.inputs)) {
    if (Array.isArray(value)) return value;
  }
  return undefined;
}

/** 第一个文本依赖。 */
function firstText(req: RenderRequest): string | undefined {
  for (const value of Object.values(req.inputs)) {
    if (typeof value === "string") return value;
  }
  return undefined;
}

function intOf(value: string | undefined, fallback: number): number {
  const parsed = value === undefined ? Number.NaN : Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
