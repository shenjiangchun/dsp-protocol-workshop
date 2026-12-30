import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { BodyPlan, PlanStep } from "../src/protocol/plan.ts";
import { DEFAULT_ARTIFACT_TTL_MS, fileName, renderFilesTool } from "../src/tools/render/files.ts";
import {
  FakeArtifactStore,
  FakeRenderPort,
  assertLocated,
  callerPrincipal,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  ordersTable,
  timeoutError,
  type RuntimeOptions,
} from "./tools-helpers.ts";

type RenderBody = Extract<BodyPlan, { kind: "render" }>;

const DAY = 24 * 60 * 60 * 1000;
const XLSX_MEDIA = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const HTML = "<html><body>报告</body></html>";

function renderStep(body: Partial<RenderBody>, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("render", { kind: "render", to: "xlsx", options: { orientation: "portrait" }, ...body }, extra);
}

/** 渲染端口与产物库齐全的一套假实现；ports 里写 null 可以去掉某个端口。 */
function setup({ ports, ...rest }: RuntimeOptions = {}) {
  const render = new FakeRenderPort();
  const artifacts = new FakeArtifactStore();
  const rt = makeRuntime({ ...rest, ports: { render, artifacts, ...ports } });
  return { render, artifacts, rt };
}

function xlsxStep(extra: Partial<PlanStep> = {}): PlanStep {
  return renderStep(
    {
      to: "xlsx",
      sheets: [
        { name: "汇总", from: "base.items", columns: "region_code:大区,amount:销售额,yoy", formats: "amount:#,##0,target:#,##0,yoy:0.0%" },
        { name: "明细", from: "detail" },
      ],
    },
    { from: ["base", "detail"], ...extra },
  );
}

describe("render 文件目标：能力未启用", () => {
  test("没有渲染端口时报 TOOL：渲染目标未启用：xlsx", async () => {
    const { render, rt } = setup({ ports: { render: null } });
    const step = renderStep({ to: "xlsx" });
    const error = await expectDsp(() => renderFilesTool.run(makeCall(step, { rt })), "TOOL", (e) => {
      assert.equal(e.message, "渲染目标未启用：xlsx");
      assert.match(e.hint ?? "", /xlsx/);
    });
    assert.equal(render.calls.length, 0);
    assertLocated(error, step);
  });
  test("端口没有登记该目标时报 TOOL，说明是哪个目标", async () => {
    const { render, artifacts, rt } = setup();
    render.targetsList = ["pdf"];
    await expectDsp(() => renderFilesTool.run(makeCall(renderStep({ to: "docx" }), { rt })), "TOOL", (e) =>
      assert.equal(e.message, "渲染目标未启用：docx"),
    );
    await expectDsp(() => renderFilesTool.run(makeCall(renderStep({ to: "pptx" }), { rt })), "TOOL", (e) =>
      assert.equal(e.message, "渲染目标未启用：pptx"),
    );
    assert.equal(render.calls.length, 0);
    assert.equal(artifacts.puts.length, 0);
  });

  test("端口的目标列表不合规时视为没有登记", async () => {
    const { render, rt } = setup();
    render.targetsList = undefined as never;
    await expectDsp(() => renderFilesTool.run(makeCall(renderStep({ to: "png" }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /渲染目标未启用：png/),
    );
  });

  test("目标名不分大小写、忽略首尾空白", async () => {
    const { render, rt } = setup();
    await renderFilesTool.run(makeCall(renderStep({ to: " PDF " }, { from: ["page"] }), { rt, refs: { page: HTML } }));
    assert.equal(render.calls[0]?.target, "pdf");
  });

  test("没有产物库端口时报 TOOL，且不调用渲染端口", async () => {
    const { render, rt } = setup({ ports: { artifacts: null } });
    const step = renderStep({ to: "pdf" }, { from: ["page"] });
    const error = await expectDsp(() => renderFilesTool.run(makeCall(step, { rt, refs: { page: HTML } })), "TOOL", (e) =>
      assert.match(e.message, /产物库未启用/),
    );
    assert.equal(render.calls.length, 0);
    assertLocated(error, step);
  });
});

describe("render 文件目标：xlsx", () => {
  test("声明了 sheets：每个工作表的 from 解析成行数组，放进 inputs 与 sheets", async () => {
    const { render, rt } = setup();
    const detail = ordersTable;
    const summary = { columns: [{ name: "region", type: "string" }], rows: [{ region: "east" }] };
    const step = xlsxStep();
    const call = makeCall(step, {
      rt,
      resolve: (ref) => {
        if (ref === "base.items") return { value: summary, truncated: false };
        if (ref === "detail") return { value: detail, truncated: false };
        return undefined;
      },
    });

    await renderFilesTool.run(call);

    assert.equal(render.calls.length, 1);
    assert.deepEqual(render.calls[0], {
      target: "xlsx",
      inputs: { "base.items": summary.rows, detail: detail.rows },
      sheets: [
        {
          name: "汇总",
          from: "base.items",
          columns: [{ name: "region_code", label: "大区" }, { name: "amount", label: "销售额" }, { name: "yoy" }],
          formats: { amount: "#,##0", target: "#,##0", yoy: "0.0%" },
        },
        { name: "明细", from: "detail" },
      ],
      options: { orientation: "portrait" },
      context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal },
    });
    assert.equal(Object.hasOwn(render.calls[0] ?? {}, "template"), false);
  });

  test("columns 与 formats 的解析：值里可以含逗号与冒号，只有名字的列没有表头", async () => {
    const { render, rt } = setup();
    const step = renderStep(
      {
        to: "xlsx",
        sheets: [{ name: "s", from: "data", columns: "amount:销售额（元,含税）,id,when:时间:点", formats: "amount:#,##0.00,when:hh:mm,id:" }],
      },
      { from: ["data"] },
    );
    await renderFilesTool.run(makeCall(step, { rt, bindings: { data: ordersTable } }));
    assert.deepEqual(render.calls[0]?.sheets, [
      {
        name: "s",
        from: "data",
        columns: [{ name: "amount", label: "销售额（元,含税）" }, { name: "id" }, { name: "when", label: "时间:点" }],
        formats: { amount: "#,##0.00", when: "hh:mm", id: "" },
      },
    ]);
  });

  test("工作表引用的不是表格时报 TOOL，带位置", async () => {
    const { render, rt } = setup();
    const step = xlsxStep();
    const error = await expectDsp(
      () => renderFilesTool.run(makeCall(step, { rt, refs: { "base.items": { note: "不是表格" }, detail: ordersTable } })),
      "TOOL",
      (e) => assert.match(e.message, /工作表 "汇总" 引用的 "base.items" 不是表格产物/),
    );
    assert.equal(render.calls.length, 0);
    assertLocated(error, step);
  });

  test("工作表引用的产物不存在时报 TOOL", async () => {
    const { render, rt } = setup();
    const call = makeCall(xlsxStep(), { rt, resolve: () => undefined });
    await expectDsp(() => renderFilesTool.run(call), "TOOL", (e) => assert.match(e.message, /"base.items" 不是表格产物/));
    assert.equal(render.calls.length, 0);
  });

  test("渲染选项原样传给端口；被截断的表也能照常渲染（只用于展示）", async () => {
    const { render, rt } = setup({ truncated: ["detail"] });
    await renderFilesTool.run(makeCall(xlsxStep({ timeoutMs: 12_000 }), { rt, refs: { "base.items": ordersTable, detail: ordersTable } }));
    assert.deepEqual(render.calls[0]?.options, { orientation: "portrait" });
    assert.equal(render.calls[0]?.inputs.detail, ordersTable.rows);
  });
});

describe("render 文件目标：png、svg", () => {
  test("声明了模板：renderTemplate 的结果作为 template，依赖的表格作为行数组放进 inputs", async () => {
    const { render, rt } = setup();
    const step = renderStep(
      { to: "png", renderTemplate: (scope) => `{ "series": ${JSON.stringify((scope.trend as typeof ordersTable).rows)} }` },
      { from: ["trend"] },
    );
    const call = makeCall(step, { rt, bindings: { trend: ordersTable } });

    await renderFilesTool.run(call);

    assert.deepEqual(render.calls[0], {
      target: "png",
      inputs: { trend: ordersTable.rows },
      template: `{ "series": ${JSON.stringify(ordersTable.rows)} }`,
      options: { orientation: "portrait" },
      context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal },
    });
  });

  test("模板渲染抛错转成 TOOL，带位置", async () => {
    const { render, rt } = setup();
    const step = renderStep(
      {
        to: "svg",
        renderTemplate: () => {
          throw new Error("unknown helper seriesBy");
        },
      },
      { from: ["trend"] },
    );
    const error = await expectDsp(() => renderFilesTool.run(makeCall(step, { rt, bindings: { trend: ordersTable } })), "TOOL", (e) =>
      assert.match(e.message, /模板渲染失败：unknown helper seriesBy/),
    );
    assert.equal(render.calls.length, 0);
    assertLocated(error, step);
  });
});

describe("render 文件目标：pdf、docx", () => {
  test("没有模板与工作表：第一个依赖的文本作为输入，其余依赖照样放进 inputs", async () => {
    const { render, rt } = setup();
    const step = renderStep({ to: "pdf" }, { from: ["page", "data"] });
    const call = makeCall(step, { rt, refs: { page: HTML, data: ordersTable } });

    await renderFilesTool.run(call);

    assert.deepEqual(render.calls[0], {
      target: "pdf",
      inputs: { page: HTML, data: ordersTable.rows },
      template: HTML,
      options: { orientation: "portrait" },
      context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal },
    });
  });

  test("没有任何文本依赖时报 TOOL，提示先渲染文本", async () => {
    const { render, rt } = setup();
    const step = renderStep({ to: "docx" }, { from: ["data"] });
    const error = await expectDsp(() => renderFilesTool.run(makeCall(step, { rt, bindings: { data: ordersTable } })), "TOOL", (e) => {
      assert.match(e.message, /docx 目标需要一个文本产物作为输入/);
      assert.match(e.hint ?? "", /先渲染 html 或 md/);
    });
    assert.equal(render.calls.length, 0);
    assertLocated(error, step);
  });
});

describe("render 文件目标：产物", () => {
  const bytes = new Uint8Array([1, 2, 3]);

  test("渲染结果存进产物库，产出 FileRef（产物名 out）", async () => {
    const { render, artifacts, rt } = setup();
    render.output = { media: "application/octet-stream", bytes };
    const step = renderStep({ to: "pdf" }, { from: ["page"] });

    const result = await renderFilesTool.run(makeCall(step, { rt, refs: { page: HTML } }));

    assert.deepEqual(artifacts.puts, [{ name: "renderStep.out.pdf", media: "application/pdf", content: bytes, ttlMs: DEFAULT_ARTIFACT_TTL_MS }]);
    assert.equal(DEFAULT_ARTIFACT_TTL_MS, 7 * DAY);
    assert.deepEqual(result, { products: { out: { handle: "handle-1", name: "renderStep.out.pdf", media: "application/pdf", size: 3 } } });
  });

  test("媒体类型：out 上声明的优先，其次端口给的，最后按目标推断", async () => {
    const declared = setup();
    declared.render.output = { media: "application/x-custom", bytes };
    const withMedia = renderStep({ to: "pdf" }, { from: ["page"], outs: [out("out", "file", "image/declared")] });
    await renderFilesTool.run(makeCall(withMedia, { rt: declared.rt, refs: { page: HTML } }));
    assert.equal(declared.artifacts.puts[0]?.media, "image/declared");

    const fromPort = setup();
    fromPort.render.output = { media: "application/x-custom", bytes };
    await renderFilesTool.run(makeCall(renderStep({ to: "png" }, { from: ["page"] }), { rt: fromPort.rt, refs: { page: HTML } }));
    assert.equal(fromPort.artifacts.puts[0]?.media, "application/x-custom");

    const inferred = setup();
    await renderFilesTool.run(makeCall(renderStep({ to: "xlsx", sheets: [{ name: "s", from: "data" }] }, { from: ["data"] }), { rt: inferred.rt, bindings: { data: ordersTable } }));
    assert.equal(inferred.artifacts.puts[0]?.media, XLSX_MEDIA);
    assert.equal(inferred.artifacts.puts[0]?.name, "renderStep.out.xlsx");

    const unknownTarget = setup();
    unknownTarget.render.targetsList = ["weird"];
    await renderFilesTool.run(makeCall(renderStep({ to: "weird" }, { from: ["page"] }), { rt: unknownTarget.rt, refs: { page: HTML } }));
    assert.equal(unknownTarget.artifacts.puts[0]?.media, "application/octet-stream");
    assert.equal(unknownTarget.artifacts.puts[0]?.name, "renderStep.out.weird");
  });

  test("只声明了一个 out 时，产物用它的名字与媒体类型", async () => {
    const { artifacts, rt } = setup();
    const step = renderStep({ to: "png" }, { from: ["page"], outs: [out("workbook", "file", "image/custom")] });
    const result = await renderFilesTool.run(makeCall(step, { rt, refs: { page: HTML } }));
    assert.equal(artifacts.puts[0]?.name, "renderStep.workbook.png");
    assert.equal(artifacts.puts[0]?.media, "image/custom");
    assert.deepEqual(Object.keys(result.products), ["workbook"]);
  });

  test("端口返回的内容不是文本也不是字节、或没有返回结果时报 TOOL", async () => {
    const { render, artifacts, rt } = setup();
    const step = renderStep({ to: "pdf" }, { from: ["page"] });
    const call = makeCall(step, { rt, refs: { page: HTML } });
    render.output = { media: "application/pdf", bytes: 42 } as never;
    await expectDsp(() => renderFilesTool.run(call), "TOOL", (e) => assert.match(e.message, /内容不是文本也不是字节/));
    render.output = undefined as never;
    await expectDsp(() => renderFilesTool.run(call), "TOOL", (e) => assert.match(e.message, /没有返回 pdf 的结果/));
    assert.equal(artifacts.puts.length, 0);
  });

  test("产物库返回的不是文件引用时报 TOOL；存放失败转成 TOOL", async () => {
    const bad = setup();
    bad.artifacts.override = "not a ref";
    const step = renderStep({ to: "pdf" }, { from: ["page"] });
    await expectDsp(() => renderFilesTool.run(makeCall(step, { rt: bad.rt, refs: { page: HTML } })), "TOOL", (e) =>
      assert.match(e.message, /没有返回文件引用/),
    );

    const failing = setup();
    failing.artifacts.failure = new Error("disk full");
    await expectDsp(() => renderFilesTool.run(makeCall(step, { rt: failing.rt, refs: { page: HTML } })), "TOOL", (e) =>
      assert.match(e.message, /存放渲染结果失败：disk full/),
    );
  });

  test("渲染端口抛错转成 TOOL；超时转成 TIMEOUT", async () => {
    const { render, rt } = setup();
    const step = renderStep({ to: "pdf" }, { from: ["page"], timeoutMs: 10_000 });
    const call = makeCall(step, { rt, refs: { page: HTML } });
    render.failure = new Error("chromium crashed");
    const error = await expectDsp(() => renderFilesTool.run(call), "TOOL", (e) => assert.match(e.message, /渲染 pdf 失败：chromium crashed/));
    assertLocated(error, step);
    render.failure = timeoutError();
    await expectDsp(() => renderFilesTool.run(call), "TIMEOUT", (e) => assert.deepEqual(e.detail, { retryable: ["timeout"] }));
  });

  test("步骤正文不是 render 时报 TOOL", async () => {
    const step = makeStep("render", { kind: "sql", renderSql: () => "SELECT 1", dialect: "mysql", datasource: "dw", maxRows: 1, onTruncate: "error", tables: [], columns: {} });
    await expectDsp(() => renderFilesTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 render，而是 sql/);
      assert.equal(e.path, "flow/step[@id='renderStep']");
    });
  });
});

test("产物文件名：步骤名与产物名相同时只留一段（report.report.xlsx → report.xlsx）", () => {
  assert.equal(fileName("report", "report", "xlsx"), "report.xlsx");
  assert.equal(fileName("export", "report", "xlsx"), "export.report.xlsx");
  assert.equal(fileName("report", "out", "pdf"), "report.out.pdf");
});
