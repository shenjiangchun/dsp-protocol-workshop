import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tableFromRows } from "../src/core/table.ts";
import type { FileRef } from "../src/core/types.ts";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { compileTemplate } from "../src/template/index.ts";
import { createRenderTextTool, TEXT_MEDIA } from "../src/tools/render/text.ts";
import { createRenderTool } from "../src/tools/render/index.ts";
import { createTools } from "../src/tools/registry.ts";
import {
  FakeArtifactStore,
  assertLocated,
  callerPrincipal,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  type RuntimeOptions,
} from "./tools-helpers.ts";

type RenderBody = Extract<BodyPlan, { kind: "render" }>;

const fileRef: FileRef = { handle: "chart-1", name: "trend.png", media: "image/png", size: 2048 };

function renderStep(body: Partial<RenderBody>, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("render", { kind: "render", to: "md", options: {}, ...body }, extra);
}

function setup(options: RuntimeOptions = {}) {
  const artifacts = new FakeArtifactStore();
  const rt = makeRuntime({ ...options, ports: { artifacts, ...(options.ports ?? {}) } });
  return { artifacts, rt };
}

const rows = [
  { region_code: "华东", amount: 1200.5 },
  { region_code: "华北", amount: 900 },
];

describe("render 的文本目标：md、html、txt", () => {
  test("用计划里编译好的模板渲染；依赖的表格在作用域里是行数组", async () => {
    const { rt } = setup();
    const template = ["{{#each base}}", "- {{ region_code }}：{{ num(amount) }}", "{{/each}}"].join("\n");
    const step = renderStep({ to: "md", renderTemplate: compileTemplate(template, { target: "md" }) }, { from: ["base"] });
    const result = await createRenderTextTool().run(makeCall(step, { rt, bindings: { base: rows } }));
    assert.equal(result.products.out, "- 华东：1,200.5\n- 华北：900\n");
  });

  test("计划里只带原始模板文本时，在这里按装配选项编译（循环里只编译一次）", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "md", template: "![图]({{ image(trend) }})" }, { from: ["trend"] });
    const tool = createRenderTextTool({ fileUrl: (ref) => `/files/${ref.name}` });
    const call = makeCall(step, { rt, bindings: { trend: fileRef } });
    assert.deepEqual(
      [await tool.run(call), await tool.run(call)],
      [{ products: { out: "![图](/files/trend.png)" } }, { products: { out: "![图](/files/trend.png)" } }],
    );
  });

  test("平台登记的版式分片替换默认版式", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "html", template: '{{> layout title="季报" }}\n<p>{{ inputs.m }}</p>' }, { ins: [] });
    const tool = createRenderTextTool({ partials: { layout: "<page title=\"{{ title }}\">{{ content }}</page>" } });
    const result = await tool.run(makeCall(step, { rt, scope: { inputs: { m: 7 } } }));
    assert.equal(result.products.out, '<page title="季报"><p>7</p></page>');
  });

  test("声明为 file 的产物存进产物库，带媒体类型与 7 天保留期", async () => {
    const { rt, artifacts } = setup();
    const step = renderStep(
      { to: "html", template: "<b>{{ inputs.m }}</b>" },
      { outs: [out("page", "file", "text/html; charset=utf-8")] },
    );
    const result = await createRenderTextTool().run(makeCall(step, { rt, scope: { inputs: { m: "<x>" } } }));
    const stored = result.products.page;
    assert.ok(typeof stored === "object" && stored !== null && "handle" in stored, "应得到文件引用");
    assert.equal(artifacts.puts.length, 1);
    assert.deepEqual(
      { name: artifacts.puts[0]?.name, media: artifacts.puts[0]?.media, content: artifacts.puts[0]?.content, ttl: artifacts.puts[0]?.ttlMs },
      { name: "renderStep.page.html", media: "text/html; charset=utf-8", content: "<b>&lt;x&gt;</b>", ttl: 7 * 24 * 60 * 60 * 1000 },
    );
  });

  test("html 目标：数据被转义；模板里有脚本时编译期就报错，错误带步骤与路径", async () => {
    const { rt } = setup();
    const clean = renderStep({ to: "html", template: "<p>{{ inputs.m }}</p>" });
    const result = await createRenderTextTool().run(makeCall(clean, { rt, scope: { inputs: { m: '<img src=x onerror="alert(1)">' } } }));
    assert.equal(result.products.out, "<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>");

    const evil = renderStep({ to: "html", template: "<script>x</script>" }, { path: "flow/step[@id='renderStep']" });
    const error = await expectDsp(() => createRenderTextTool().run(makeCall(evil, { rt })), "EXPR", (e) => {
      assert.match(e.message, /不能有脚本/);
    });
    assertLocated(error, evil);
  });

  test("模板语法错误：带步骤标识、协议路径与模板里的行列", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "md", template: "x\n{{ 1 + }}" }, { path: "flow/step[@id='renderStep']" });
    await expectDsp(() => createRenderTextTool().run(makeCall(step, { rt })), "EXPR", (error) => {
      assert.equal(error.stepId, "renderStep");
      assert.equal(error.line, 2);
      assert.equal(error.column, 1);
      assert.equal(error.toIssue().line, 2);
    });
  });

  test("运行期出错归成 TOOL，带修复提示", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "txt", template: "{{ num(inputs.m) }}" });
    await expectDsp(() => createRenderTextTool().run(makeCall(step, { rt, scope: { inputs: { m: "不是数值" } } })), "TOOL", (error) => {
      assert.match(error.message, /模板渲染失败/);
    });
  });

  test("没有模板正文时报 TOOL，并提示怎么写", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "md" });
    await expectDsp(() => createRenderTextTool().run(makeCall(step, { rt })), "TOOL", (error) => {
      assert.match(error.message, /需要模板正文/);
    });
  });

  test("声明为 file 但产物库未启用时报 TOOL", async () => {
    const rt = makeRuntime({ ports: { artifacts: null } });
    const step = renderStep({ to: "md", template: "x" }, { outs: [out("doc", "file")] });
    await expectDsp(() => createRenderTextTool().run(makeCall(step, { rt })), "TOOL", (error) => {
      assert.match(error.message, /产物库未启用/);
    });
  });

  test("媒体类型与扩展名", () => {
    assert.deepEqual(TEXT_MEDIA.csv, { media: "text/csv", extension: ".csv" });
    assert.equal(TEXT_MEDIA.md?.media, "text/markdown");
    assert.equal(TEXT_MEDIA.jsonl?.media, "application/x-ndjson");
  });

  test("登记表默认带文本渲染：createTools() 不传参就能渲染 md、html、txt", async () => {
    const { rt } = setup({ principal: callerPrincipal });
    const tools = createTools();
    const tool = tools.get("render");
    assert.ok(tool !== undefined);
    const step = renderStep({ to: "txt", template: "合计 {{ sumBy(base, \"amount\") }}" }, { from: ["base"] });
    const result = await tool.run(makeCall(step, { rt, bindings: { base: rows } }));
    assert.equal(result.products.out, "合计 2100.5");
    assert.equal(createRenderTool().name, "render");
  });
});

describe("render 的表格序列化目标：csv、jsonl", () => {
  const render = createTools().get("render");

  test("csv：BOM、CRLF、表头；取 from 里第一个表格", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "csv" }, { from: ["base"] });
    const result = await render?.run(makeCall(step, { rt, bindings: { base: tableFromRows(rows) } }));
    assert.equal(result?.products.out, "\uFEFFregion_code,amount\r\n华东,1200.5\r\n华北,900\r\n");
  });

  test("csv 选项：分隔符、不输出表头、不带 BOM", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "csv", options: { delimiter: ";", header: "false", bom: "false" } }, { from: ["base"] });
    const result = await render?.run(makeCall(step, { rt, bindings: { base: tableFromRows(rows) } }));
    assert.equal(result?.products.out, "华东;1200.5\r\n华北;900\r\n");
  });

  test("csv 选项：制表符分隔", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "csv", options: { delimiter: "tab", header: "false", bom: "false" } }, { from: ["base"] });
    const result = await render?.run(makeCall(step, { rt, bindings: { base: tableFromRows(rows) } }));
    assert.equal(result?.products.out, "华东\t1200.5\r\n华北\t900\r\n");
  });

  test("csv：需要时加引号并转义引号；防公式注入，数值不受影响", async () => {
    const { rt } = setup();
    const table = tableFromRows([
      { name: 'a,b"c', note: "=1+1", delta: -5, text: "-华东", t: "\t=cmd" },
    ]);
    const step = renderStep({ to: "csv", options: { bom: "false" } }, { from: ["t"] });
    const result = await render?.run(makeCall(step, { rt, bindings: { t: table } }));
    assert.equal(result?.products.out, 'name,note,delta,text,t\r\n"a,b""c",\'=1+1,-5,\'-华东,\'\t=cmd\r\n');
  });

  test("csv：分隔符不合法时报 INPUT", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "csv", options: { delimiter: "||" } }, { from: ["base"] });
    await expectDsp(() => render?.run(makeCall(step, { rt, bindings: { base: tableFromRows(rows) } })), "INPUT", (error) => {
      assert.match(error.message, /分隔符/);
    });
  });

  test("csv 声明为 file 时存成 text/csv", async () => {
    const { rt, artifacts } = setup();
    const step = renderStep({ to: "csv" }, { from: ["base"], outs: [out("sheet", "file")] });
    const result = await render?.run(makeCall(step, { rt, bindings: { base: tableFromRows(rows) } }));
    assert.ok(typeof result?.products.sheet === "object");
    assert.equal(artifacts.puts[0]?.name, "renderStep.sheet.csv");
    assert.equal(artifacts.puts[0]?.media, "text/csv");
  });

  test("jsonl：一行一个对象，按声明的列输出，十进制数转成 number", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "jsonl" }, { from: ["base"] });
    const result = await render?.run(makeCall(step, { rt, bindings: { base: tableFromRows([{ a: 1 }, { a: null, b: "x" }]) } }));
    assert.equal(result?.products.out, '{"a":1,"b":null}\n{"a":null,"b":"x"}');
  });

  test("from 里没有表格产物时报 TOOL，并提示怎么改", async () => {
    const { rt } = setup();
    const step = renderStep({ to: "csv" }, { from: ["doc"] });
    await expectDsp(() => render?.run(makeCall(step, { rt, bindings: { doc: "文本" } })), "TOOL", (error) => {
      assert.match(error.message, /csv 目标需要一个表格产物/);
    });
  });
});
