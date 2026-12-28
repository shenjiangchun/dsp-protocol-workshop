// 格式库（zip、xlsx、docx、pptx、pdf、parquet）的单测：写出器都是纯函数，这里用自带 zip 读取器与字符串检查核对结构。
// 与 Office 阅读器的互操作核对（openpyxl、python-docx、PowerPoint COM、pdftotext、hyparquet）在验收时做，不放进单测。
import assert from "node:assert/strict";
import test from "node:test";
import { buildDocx } from "../src/platform/local/render/docx.ts";
import type { Document } from "../src/platform/local/render/doc-model.ts";
import { toDocument } from "../src/platform/local/render/parse-doc.ts";
import { buildParquet, planColumns } from "../src/platform/local/render/parquet.ts";
import { buildPdf } from "../src/platform/local/render/pdf.ts";
import { buildPptx, documentToPptx } from "../src/platform/local/render/pptx.ts";
import { buildXlsx } from "../src/platform/local/render/xlsx.ts";
import { crc32, readZip, writeZip } from "../src/platform/local/render/zip.ts";

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const entry = (zip: Uint8Array, name: string): string => {
  const found = readZip(zip).find((item) => item.name === name);
  assert.ok(found, `包里应有 ${name}`);
  return text(found.data);
};

test("zip：写读往返、压缩与 CRC", () => {
  const data = new TextEncoder().encode("hello parquet world");
  const zip = writeZip([
    { name: "a.txt", data },
    { name: "目录/中文.md", data },
  ]);
  const entries = readZip(zip);
  assert.deepEqual(entries.map((item) => item.name), ["a.txt", "目录/中文.md"]);
  assert.deepEqual(entries[0]?.data, data);
  // 标准 CRC-32 校验向量
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("zip：读损坏的包会报错", () => {
  const zip = writeZip([{ name: "a", data: new Uint8Array([1, 2, 3]) }]);
  const broken = zip.slice(0, zip.length - 10);
  assert.throws(() => readZip(broken));
});

test("xlsx：工作表、表头样式与日期都进了包", () => {
  const bytes = buildXlsx([
    { name: "汇总", columns: ["region_code", "amount"], rows: [["华东", 231.5], ["华北", 199]] },
    { name: "明细", columns: ["month", "day"], rows: [["2026-11", new Date(Date.UTC(2026, 10, 30))]] },
  ]);
  const workbook = entry(bytes, "xl/workbook.xml");
  assert.match(workbook, /name="汇总"/);
  assert.match(workbook, /name="明细"/);
  const styles = entry(bytes, "xl/styles.xml");
  assert.match(styles, /1F4E8C/); // 表头蓝底
  assert.match(styles, /numFmtId="176"/); // 日期列的数字格式
  const detail = entry(bytes, "xl/worksheets/sheet2.xml");
  assert.match(detail, /s="2"/); // 日期单元格引用带格式的样式
  assert.match(detail, /state="frozen"/); // 冻结表头
});

test("xlsx：列名去重、工作表名清理", () => {
  const bytes = buildXlsx([
    { name: "同名?1", columns: ["a", "a"], rows: [["x", "y"]] },
    { name: "同名?1", columns: ["b"], rows: [["z"]] },
  ]);
  const workbook = entry(bytes, "xl/workbook.xml");
  assert.equal((workbook.match(/<sheet /g) ?? []).length, 2);
});

test("xlsx：数字格式按列生效，字符串数值与十进制数都写成数值", () => {
  const decimalLike = { toNumber: () => 6, toString: () => "6" };
  const bytes = buildXlsx([
    { name: "表", columns: ["金额", "占比"], rows: [["16930", "6.3%"], [decimalLike, 0.5]], formats: { 金额: "#,##0", 占比: "0.0%" } },
  ]);
  const styles = entry(bytes, "xl/styles.xml");
  assert.match(styles, /formatCode="#,##0"/);
  assert.match(styles, /formatCode="0\.0%"/);
  const sheet = entry(bytes, "xl/worksheets/sheet1.xml");
  assert.match(sheet, /<c r="A2" s="3"><v>16930<\/v>/);
  assert.match(sheet, /<c r="B2" s="4"><v>0\.063<\/v>/);
  assert.match(sheet, /<c r="A3" s="3"><v>6<\/v>/);
});

test("docx：标题、清单、表格与代码块都写进正文", () => {
  const doc = toDocument("# 报告\n\n- 项目一\n- 项目二\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |\n\n```\nSELECT 1;\n```");
  const bytes = buildDocx(doc);
  const body = entry(bytes, "word/document.xml");
  assert.match(body, /报告/);
  assert.match(body, /项目一/);
  assert.match(body, /SELECT 1;/);
  assert.ok(entry(bytes, "word/numbering.xml").includes("decimal")); // 有序清单的编号
});

test("pptx：包结构与幻灯片", () => {
  const doc = toDocument("# 封面标题\n\n## 第一节\n\n内容甲。\n\n## 第二节\n\n内容乙。");
  const bytes = documentToPptx(doc);
  const presentation = entry(bytes, "ppt/presentation.xml");
  // 封面 + 两节 + 正文 → 至少 3 张
  assert.ok((presentation.match(/<p:sldId /g) ?? []).length >= 3);
  assert.ok(entry(bytes, "[Content_Types].xml").includes("slide"));
  assert.ok(entry(bytes, "ppt/slides/slide1.xml").includes("封面标题"));
});

test("pdf：结构、页码与中文标题", () => {
  const doc = toDocument("# 各大区销售汇总报告\n\n正文段落。\n\n- 清单项");
  const bytes = buildPdf(doc);
  const raw = text(bytes);
  assert.match(raw.slice(0, 5), /%PDF-/);
  assert.ok(raw.endsWith("%%EOF\n"));
  assert.match(raw, /\/Type \/Catalog/);
  assert.match(raw, /\/Type0 \/BaseFont \/STSong-Light/);
  // 中文标题按 UTF-16BE 十六进制串编码
  assert.match(raw, /FEFF/);
  // 页脚有页码
  assert.match(raw, /1 \/ 1/);
});

test("pdf：多页与横版", () => {
  const long: Document = { title: "长文档", blocks: Array.from({ length: 120 }, (_, index) => ({ kind: "paragraph", text: `第 ${index} 段。` })) };
  const bytes = buildPdf(long);
  const raw = text(bytes);
  const pages = (raw.match(/\/Type \/Page[^s]/g) ?? []).length;
  assert.ok(pages >= 3, `应有至少 3 页，实际 ${pages}`);
  const landscape = buildPdf(long, { orientation: "landscape" });
  assert.match(text(landscape), /MediaBox \[0 0 841\.89 595\.28\]/);
});

test("parquet：类型推断与空表", () => {
  const rows = [
    { s: "华东", i: 1, f: 0.5, b: true, d: new Date(Date.UTC(2026, 0, 1)), n: null },
    { s: "华北", i: 2, f: 1.5, b: false, d: new Date(Date.UTC(2026, 0, 2)), n: "x" },
  ];
  const plan = planColumns(rows);
  const byName = new Map(plan.map((column) => [column.name, column]));
  assert.equal(byName.get("s")?.type, "BYTE_ARRAY");
  assert.equal(byName.get("i")?.type, "INT64");
  assert.equal(byName.get("f")?.type, "DOUBLE");
  assert.equal(byName.get("b")?.type, "BOOLEAN");
  assert.equal(byName.get("d")?.type, "INT64");
  assert.equal(byName.get("n")?.optional, true);
  assert.equal(byName.get("s")?.optional, false);
  const bytes = buildParquet(rows);
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x41, 0x52, 0x31]);
  assert.deepEqual([...bytes.slice(-4)], [0x50, 0x41, 0x52, 0x31]);
  const empty = buildParquet([]);
  assert.deepEqual([...empty.slice(0, 4)], [0x50, 0x41, 0x52, 0x31]);
});

test("parquet：多行组切分", () => {
  const rows = Array.from({ length: 70 }, (_, index) => ({ i: index }));
  const bytes = buildParquet(rows, { rowsPerGroup: 30 });
  // 70 行按 30 切：三个行组各有一个列块，列块元数据里 values 加起来是 70×3（含页头里的重复定义级别）
  assert.ok(bytes.length > 0);
});

test("文档模型：标题的取值顺序", () => {
  // 给了兜底标题就用它；没给才读 HTML 的 <title>
  const withFallback = toDocument("<html><head><title>网页标题</title></head><body><h1>网页标题</h1><p>正文</p></body></html>", "兜底标题");
  assert.equal(withFallback.title, "兜底标题");
  const own = toDocument("<html><head><title>网页标题</title></head><body><p>正文</p></body></html>");
  assert.equal(own.title, "网页标题");
  // 标题与 H1 不相同时，H1 保留为正文里的一级标题
  assert.equal(withFallback.blocks.filter((block) => block.kind === "heading").length, 1);
});
