// 文件类渲染的端到端：用样例协议 02（xlsx）、03（md/html/pdf）、04（png）在演示运行期里真跑，
// 核对产物库里的文件确实是能打开的格式（ZIP 包、PDF 头、PNG 头与尺寸）。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createDemoRuntime, deployDemos } from "../src/adapters/demo.ts";
import type { FileRef } from "../src/core/types.ts";
import { readZip } from "../src/platform/local/render/zip.ts";

const fixtures = join(import.meta.dirname, "fixtures", "protocols");
const xml = (name: string): string => readFileSync(join(fixtures, name), "utf8");

const isFileRef = (value: unknown): value is FileRef =>
  typeof value === "object" && value !== null && typeof (value as FileRef).handle === "string" && typeof (value as FileRef).name === "string";

test("样例 02/03/04：文件类渲染端到端", async (t) => {
  const runtime = createDemoRuntime();
  await deployDemos(runtime);

  await t.test("02：Excel 导出两个工作表", async () => {
    const run = await runtime.runDebug({ xml: xml("02-excel-export.dsp.xml"), inputs: { months: 12 } });
    assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
    const ref = run.outputs.file?.value;
    assert.ok(isFileRef(ref), "file 输出应是文件引用");
    const content = await runtime.ports.artifacts.get(ref);
    assert.ok(content instanceof Uint8Array);
    assert.deepEqual([...content.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04], "xlsx 是 ZIP 包");
    const names = readZip(content).map((entry) => entry.name);
    assert.ok(names.includes("xl/workbook.xml"));
    assert.match(new TextDecoder().decode(readZip(content).find((entry) => entry.name === "xl/workbook.xml")?.data), /汇总/);
    assert.equal(ref.media, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  });

  await t.test("03：Markdown、HTML 与 PDF 一条流水线", async () => {
    const run = await runtime.runDebug({ xml: xml("03-report-md-html-pdf.dsp.xml"), inputs: { months: 12 } });
    assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
    assert.match(String(run.outputs.report?.value), /各大区销售汇总/);
    assert.match(String(run.outputs.page?.value), /<h1>/);
    const ref = run.outputs.pdf?.value;
    assert.ok(isFileRef(ref));
    const content = await runtime.ports.artifacts.get(ref);
    assert.ok(content instanceof Uint8Array);
    const head = new TextDecoder("latin1").decode(content.slice(0, 8));
    assert.match(head, /^%PDF-/);
    assert.ok(content.length > 1000, "PDF 不应该是空壳");
  });

  await t.test("04：图表 PNG（带模板与宽高）", async () => {
    const run = await runtime.runDebug({ xml: xml("04-chart-png.dsp.xml"), inputs: { months: 12 } });
    assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
    const ref = run.outputs.chart?.value;
    assert.ok(isFileRef(ref));
    const content = await runtime.ports.artifacts.get(ref);
    assert.ok(content instanceof Uint8Array);
    assert.deepEqual([...content.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
    assert.equal(view.getUint32(16), 1280, "按 <opt width=1280> 出图");
    assert.equal(view.getUint32(20), 640, "按 <opt height=640> 出图");
  });
});
