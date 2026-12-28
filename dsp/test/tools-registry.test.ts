import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { tableFromRows } from "../src/core/table.ts";
import type { Tool, ToolCall } from "../src/engine/types.ts";
import type { PlanStep } from "../src/protocol/plan.ts";
import * as tools from "../src/tools/index.ts";
import { exprTool, productValue, validateProducts } from "../src/tools/expr.ts";
import { formulaTool } from "../src/tools/formula.ts";
import { httpTool } from "../src/tools/http.ts";
import { llmTool } from "../src/tools/llm.ts";
import { protocolTool } from "../src/tools/protocol.ts";
import { createTools, TOOL_NAMES } from "../src/tools/registry.ts";
import { renderFilesTool } from "../src/tools/render/files.ts";
import { createRenderTool, TEXT_RENDER_TARGETS } from "../src/tools/render/index.ts";
import { scriptTool } from "../src/tools/script.ts";
import { sqlTool } from "../src/tools/sql.ts";
import { expectDsp, FakeRenderPort, makeCall, makeRuntime, makeStep } from "./tools-helpers.ts";

const IMPLEMENTATIONS: Record<string, Tool> = {
  sql: sqlTool,
  formula: formulaTool,
  expr: exprTool,
  protocol: protocolTool,
  http: httpTool,
  script: scriptTool,
  llm: llmTool,
};

/** 一个会记录调用、返回固定结果的假文本渲染工具。 */
function fakeRenderText(): { tool: Tool; calls: ToolCall[] } {
  const calls: ToolCall[] = [];
  const tool: Tool = {
    name: "render",
    async run(call) {
      calls.push(call);
      const to = call.node.body.kind === "render" ? call.node.body.to : "";
      return { products: { out: `TEXT:${to}` } };
    },
  };
  return { tool, calls };
}

function renderStep(to: string, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("render", { kind: "render", to, options: {} }, extra);
}

describe("登记表", () => {
  test("登记八个工具，取到的工具的名字与登记名一致", () => {
    const lookup = createTools();
    assert.deepEqual([...TOOL_NAMES], ["sql", "formula", "expr", "protocol", "http", "script", "llm", "render"]);
    for (const name of TOOL_NAMES) {
      const tool = lookup.get(name);
      assert.ok(tool !== undefined, `应登记 ${name}`);
      assert.equal(tool.name, name);
      assert.equal(typeof tool.run, "function");
    }
  });

  test("登记的是各工具文件导出的同一批实现", () => {
    const lookup = createTools();
    for (const [name, tool] of Object.entries(IMPLEMENTATIONS)) {
      assert.equal(lookup.get(name), tool, `${name} 应是同一个实现`);
    }
  });

  test("未登记的名字返回 undefined", () => {
    const lookup = createTools();
    for (const name of ["nope", "", "SQL", "render.text", "__proto__", "constructor"]) {
      assert.equal(lookup.get(name), undefined, `${JSON.stringify(name)} 不应被登记`);
    }
  });

  test("每次调用 createTools 得到一张独立的登记表", () => {
    assert.notEqual(createTools(), createTools());
    assert.equal(createTools().get("sql"), createTools().get("sql"));
  });
});

describe("render：按 to 分发", () => {
  /** 交给文本渲染工具的目标；csv、jsonl 是表格序列化器，不交给它。 */
  const TEMPLATE_TARGETS: readonly string[] = ["md", "html", "txt"];

  test("md、html、txt 交给 options.renderText，原样返回它的结果", async () => {
    const text = fakeRenderText();
    const lookup = createTools({ renderText: text.tool });
    assert.deepEqual([...TEXT_RENDER_TARGETS], ["md", "html", "txt", "csv", "jsonl"]);
    for (const target of TEMPLATE_TARGETS) {
      const call = makeCall(renderStep(target));
      assert.deepEqual(await lookup.get("render")?.run(call), { products: { out: `TEXT:${target}` } }, `${target} 应交给文本渲染`);
      assert.equal(text.calls.at(-1), call, `${target} 应把同一个调用交给文本渲染`);
    }
    assert.equal(text.calls.length, TEMPLATE_TARGETS.length);
  });

  test("csv、jsonl 不交给 renderText：由登记表里的序列化器产出", async () => {
    const text = fakeRenderText();
    const render = createTools({ renderText: text.tool }).get("render");
    const call = makeCall(renderStep("csv", { from: ["rows"] }), { bindings: { rows: tableFromRows([{ a: 1 }]) } });
    assert.equal((await render?.run(call))?.products.out, "\uFEFFa\r\n1\r\n");
    assert.equal(text.calls.length, 0);
  });

  test("目标名不分大小写、忽略首尾空白", async () => {
    const text = fakeRenderText();
    const render = createTools({ renderText: text.tool }).get("render");
    assert.ok(render !== undefined);
    await render.run(makeCall(renderStep(" MD ")));
    assert.equal(text.calls.length, 1);
  });

  test("没有提供 renderText 时用内置的文本渲染：没有模板正文时报 TOOL，并提示怎么写", async () => {
    const render = createTools().get("render");
    assert.ok(render !== undefined);
    const step = renderStep("md");
    const error = await expectDsp(() => render.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /需要模板正文/);
      assert.match(e.hint ?? "", /<template>/);
    });
    assert.equal(error.stepId, step.id);
    assert.equal(error.path, step.path);
  });

  test("文件目标不交给 renderText：走渲染端口并存进产物库", async () => {
    const text = fakeRenderText();
    const render = new FakeRenderPort();
    const rt = makeRuntime({ ports: { render } });
    const result = await createTools({ renderText: text.tool }).get("render")?.run(
      makeCall(renderStep("pdf", { from: ["page"] }), { rt, refs: { page: "<p>hi</p>" } }),
    );
    assert.equal(text.calls.length, 0);
    assert.equal(render.calls[0]?.target, "pdf");
    assert.equal(typeof (result?.products.out as { handle: string }).handle, "string");
  });

  test("createRenderTool 可以单独使用；它的名字是 render", async () => {
    const text = fakeRenderText();
    const render = createRenderTool({ renderText: text.tool });
    assert.equal(render.name, "render");
    await render.run(makeCall(renderStep("html")));
    assert.equal(text.calls.length, 1);
  });

  test("步骤正文不是 render 时报 TOOL", async () => {
    const render = createRenderTool();
    const step = makeStep("render", { kind: "expr", expr: () => 1 });
    await expectDsp(() => render.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 render，而是 expr/);
      assert.equal(e.stepId, "renderStep");
    });
  });
});

describe("统一出口 index.ts", () => {
  test("导出登记表、八个工具与共用的校验函数", () => {
    assert.equal(tools.createTools, createTools);
    assert.equal(tools.TOOL_NAMES, TOOL_NAMES);
    assert.equal(tools.sqlTool, sqlTool);
    assert.equal(tools.formulaTool, formulaTool);
    assert.equal(tools.exprTool, exprTool);
    assert.equal(tools.protocolTool, protocolTool);
    assert.equal(tools.httpTool, httpTool);
    assert.equal(tools.scriptTool, scriptTool);
    assert.equal(tools.llmTool, llmTool);
    assert.equal(tools.renderFilesTool, renderFilesTool);
    assert.equal(tools.createRenderTool, createRenderTool);
    assert.equal(tools.TEXT_RENDER_TARGETS, TEXT_RENDER_TARGETS);
    assert.equal(tools.validateProducts, validateProducts);
    assert.equal(tools.productValue, productValue);
    assert.equal(typeof tools.isFileRef, "function");
    assert.equal(typeof tools.isTable, "function");
    assert.equal(typeof tools.isRecord, "function");
    assert.equal(typeof tools.shapeOf, "function");
  });
});
