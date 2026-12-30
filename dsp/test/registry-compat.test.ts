import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { InputParamPlan, OutputPlan, Plan } from "../src/protocol/plan.ts";
import { compare, isRequired } from "../src/registry/compat.ts";
import { api, makeParam, makePlan, makeStep, mcp } from "./runtime-helpers.ts";

const output = (over: Partial<OutputPlan> = {}): OutputPlan => ({ name: "items", from: "rows", as: "inline", ...over });

/** 一个基线计划：一个可选入参、一个必填入参、一个表格输出、一个带 returns 的接口。 */
function baseline(over: Partial<Plan> = {}): Plan {
  return makePlan({
    inputs: [makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { required: true })],
    outputs: [output()],
    expose: [api("/v1/sales", { returns: "items" })],
    ...over,
  });
}

const withInputs = (inputs: InputParamPlan[], over: Partial<Plan> = {}): Plan => baseline({ inputs, ...over });

describe("兼容性：入参", () => {
  test("入参与输出都没变：兼容", () => {
    const result = compare(baseline(), baseline());
    assert.equal(result.compatible, true);
    assert.deepEqual(result.breaking, []);
  });

  test("旧版的入参在新版里被移除：破坏性", () => {
    const result = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,24" })]));
    assert.equal(result.compatible, false);
    assert.deepEqual(result.breaking, ["入参「region」在新版中被移除"]);
  });

  test("入参类型改变：破坏性", () => {
    const result = compare(baseline(), withInputs([makeParam("months", "number", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { required: true })]));
    assert.equal(result.compatible, false);
    assert.match(result.breaking.join(), /入参「months」的类型由 integer 改为 number/);
  });

  test("可选改成必填：破坏性", () => {
    const result = compare(baseline(), withInputs([makeParam("months", "integer", { required: true, range: "1,24" }), makeParam("region", "enum", { required: true })]));
    assert.equal(result.compatible, false);
    assert.match(result.breaking.join(), /入参「months」由可选改为必填/);
  });

  test("必填改成可选：兼容", () => {
    const result = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum")]));
    assert.equal(result.compatible, true);
  });

  test("默认值改变或被去掉：破坏性", () => {
    const changed = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "6", range: "1,24" }), makeParam("region", "enum", { required: true })]));
    assert.deepEqual(changed.breaking, ["入参「months」的默认值由「12」改为「6」（不传 months 的调用方结果会变）"]);
    const removed = compare(baseline(), withInputs([makeParam("months", "integer", { range: "1,24" }), makeParam("region", "enum", { required: true })]));
    assert.deepEqual(removed.breaking, ["入参「months」的默认值由「12」改为未设置（不传 months 的调用方结果会变）"]);
  });

  test("新版新增必填入参：破坏性；新增可选入参：兼容", () => {
    const breaking = withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { required: true }), makeParam("bizDate", "date", { required: true })]);
    assert.deepEqual(compare(baseline(), breaking).breaking, ["新版新增了必填入参「bizDate」"]);
    const fine = withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { required: true }), makeParam("bizDate", "date")]);
    assert.equal(compare(baseline(), fine).compatible, true);
  });

  test("带默认值的必填入参按可选看待", () => {
    assert.equal(isRequired(makeParam("a", "integer", { required: true, defaultValue: "3" })), false);
    assert.equal(isRequired(makeParam("a", "integer", { required: true })), true);
    const next = withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,24" }), makeParam("region", "enum", { required: true }), makeParam("limit", "integer", { required: true, defaultValue: "100" })]);
    assert.equal(compare(baseline(), next).compatible, true);
  });

  test("取值范围收紧：破坏性", () => {
    const lo = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "12", range: "2,24" }), makeParam("region", "enum", { required: true })]));
    const hi = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,12" }), makeParam("region", "enum", { required: true })]));
    const unbounded = compare(withInputs([makeParam("months", "integer", { defaultValue: "12" }), makeParam("region", "enum", { required: true })]), baseline());
    for (const result of [lo, hi, unbounded]) {
      assert.equal(result.compatible, false);
      assert.match(result.breaking.join(), /入参「months」的取值范围收紧/);
    }
  });

  test("取值范围放宽或不变：兼容", () => {
    const widen = withInputs([makeParam("months", "integer", { defaultValue: "12", range: "1,36" }), makeParam("region", "enum", { required: true })]);
    const drop = withInputs([makeParam("months", "integer", { defaultValue: "12" }), makeParam("region", "enum", { required: true })]);
    assert.equal(compare(baseline(), widen).compatible, true);
    assert.equal(compare(baseline(), drop).compatible, true);
  });

  test("多值属性与枚举来源改变：破坏性", () => {
    const months = makeParam("months", "integer", { defaultValue: "12", range: "1,24" });
    const multiple = compare(baseline(), withInputs([months, makeParam("region", "enum", { required: true, multiple: true })]));
    assert.match(multiple.breaking.join(), /入参「region」的单值改成了多值/);
    const source = compare(
      withInputs([months, makeParam("region", "enum", { required: true, source: "d.region.code" })]),
      withInputs([months, makeParam("region", "enum", { required: true, source: "d.region.code.v2" })]),
    );
    assert.equal(source.compatible, false);
    assert.match(source.breaking.join(), /入参「region」的来源由「d.region.code」改为「d.region.code.v2」/);
  });

  test("一次列出全部破坏性变更；去掉取值范围是放宽，不算破坏", () => {
    const result = compare(baseline(), withInputs([makeParam("months", "string", { required: true }), makeParam("limit", "integer", { required: true })]));
    assert.deepEqual(result.breaking, [
      "入参「months」的类型由 integer 改为 string",
      "入参「months」由可选改为必填",
      "入参「months」的默认值由「12」改为未设置（不传 months 的调用方结果会变）",
      "入参「region」在新版中被移除",
      "新版新增了必填入参「limit」",
    ]);
    const rewritten = compare(baseline(), withInputs([makeParam("months", "integer", { defaultValue: "12", range: "最近一年" }), makeParam("region", "enum", { required: true })]));
    assert.deepEqual(rewritten.breaking, ["入参「months」的取值范围被改写（1,24 改为 最近一年）"]);
  });
});

describe("兼容性：输出", () => {
  test("旧版的输出在新版里被移除：破坏性，接口的 returns 也跟着断掉", () => {
    const result = compare(baseline(), baseline({ outputs: [output({ name: "rows2", from: "rows" })], expose: [api("/v1/sales", { returns: "items" })] }));
    assert.equal(result.compatible, false);
    assert.deepEqual(result.breaking, ["输出「items」在新版中被移除", "接口 GET /v1/sales 的 returns 指向的输出「items」在新版中不存在"]);
  });

  test("交付方式改变：破坏性", () => {
    const result = compare(baseline(), baseline({ outputs: [output({ as: "content" })], expose: [api("/v1/sales", { returns: "items" })] }));
    assert.deepEqual(result.breaking, ["输出「items」的交付方式由 inline 改为 content"]);
  });

  test("产物类型改变：破坏性", () => {
    const next = baseline({ nodes: [makeStep("rows", "expr")], outputs: [output()], expose: [api("/v1/sales", { returns: "items" })] });
    const result = compare(baseline(), next);
    assert.equal(result.compatible, false);
    assert.match(result.breaking.join(), /输出「items」的产物类型由 table 改为 json/);
  });

  test("产物类型没变：兼容；声明的 out 类型优先于按工具推断", () => {
    const next = baseline({ nodes: [makeStep("rows", "formula")], outputs: [output()], expose: [api("/v1/sales", { returns: "items" })] });
    assert.equal(compare(baseline(), next).compatible, true);
    const declared = makeStep("rows", "expr", { outs: [{ name: "out", type: "table" }] });
    assert.equal(compare(baseline(), baseline({ nodes: [declared], outputs: [output({ from: "rows.out" })], expose: [api("/v1/sales", { returns: "items" })] })).compatible, true);
  });

  test("媒体类型改变：破坏性", () => {
    const page = (media: string): Plan =>
      baseline({
        nodes: [makeStep("page", "render", { outs: [{ name: "out", type: "text", media }] })],
        outputs: [output({ from: "page.out", as: "content" })],
        expose: [api("/v1/sales", { returns: "items" })],
      });
    const result = compare(page("text/markdown"), page("text/html"));
    assert.deepEqual(result.breaking, ["输出「items」的媒体类型由 text/markdown 改为 text/html"]);
    assert.equal(compare(page("text/html"), page("text/html")).compatible, true);
  });

  test("新增输出：兼容", () => {
    const next = baseline({ outputs: [output(), output({ name: "extra", from: "rows" })] });
    assert.equal(compare(baseline(), next).compatible, true);
  });

  test("接口的 returns 指向的输出必须仍然存在", () => {
    const result = compare(baseline(), baseline({ outputs: [output({ name: "rows2" })], expose: [api("/v1/sales", { returns: "items" })] }));
    assert.equal(result.compatible, false);
    assert.match(result.breaking.join(), /接口 GET \/v1\/sales 的 returns 指向的输出「items」在新版中不存在/);
    const kept = baseline({ outputs: [output(), output({ name: "extra" })], expose: [api("/v1/sales", { returns: "items" })] });
    assert.equal(compare(baseline(), kept).compatible, true);
  });

  test("没有 returns 的接口与 MCP 暴露不参与比较", () => {
    const next = baseline({ expose: [api("/v1/sales"), mcp("sales")] });
    assert.equal(compare(baseline(), next).compatible, true);
  });
});

describe("兼容性：输出字段与调用入口（决策 D169）", () => {
  const rowsWith = (fields: string | undefined) => makeStep("rows", "sql", { outs: [{ name: "rows", ...(fields === undefined ? {} : { fields }) }] });

  test("输出声明字段被删除、改名或改类型：破坏性", () => {
    const before = baseline({ nodes: [rowsWith("amount:decimal,region:string")] });
    const removed = baseline({ nodes: [rowsWith("region:string")] });
    assert.deepEqual(compare(before, removed).breaking, ["输出「items」删除了字段「amount」"]);
    const renamed = baseline({ nodes: [rowsWith("revenue:decimal,region:string")] });
    assert.deepEqual(compare(before, renamed).breaking, ["输出「items」删除了字段「amount」"]);
    const retyped = baseline({ nodes: [rowsWith("amount:string,region:string")] });
    assert.deepEqual(compare(before, retyped).breaking, ["输出「items」的字段「amount」类型由 decimal 改为 string"]);
  });

  test("输出新增可选字段：兼容", () => {
    const before = baseline({ nodes: [rowsWith("amount:decimal")] });
    const after = baseline({ nodes: [rowsWith("amount:decimal,attainment:decimal")] });
    assert.equal(compare(before, after).compatible, true);
  });

  test("两边都没声明字段：不比，兼容", () => {
    const before = baseline({ nodes: [rowsWith(undefined)] });
    const after = baseline({ nodes: [rowsWith(undefined)] });
    assert.equal(compare(before, after).compatible, true);
  });

  test("旧版 API 的方法或路径改动：破坏性，并列出入口", () => {
    const before = baseline();
    const renamed = baseline({ expose: [api("/v1/sales-v2", { returns: "items" })] });
    assert.deepEqual(compare(before, renamed).breaking, ["接口 GET /v1/sales 在新版中被移除或改动了路径"]);
    const methodChanged = baseline({ expose: [{ ...api("/v1/sales", { returns: "items" }), method: "POST" }] });
    assert.deepEqual(compare(before, methodChanged).breaking, ["接口 GET /v1/sales 在新版中被移除或改动了路径"]);
  });

  test("新版新增 API：兼容（旧调用方不受影响）", () => {
    const before = baseline();
    const after = baseline({ expose: [api("/v1/sales", { returns: "items" }), api("/v1/sales/latest", { returns: "items" })] });
    assert.equal(compare(before, after).compatible, true);
  });

  test("MCP 工具名改动：破坏性", () => {
    const before = baseline({ expose: [api("/v1/sales", { returns: "items" }), mcp("sales_summary")] });
    const renamed = baseline({ expose: [api("/v1/sales", { returns: "items" }), mcp("sales_summary_v2")] });
    assert.deepEqual(compare(before, renamed).breaking, ["MCP 工具「sales_summary」在新版中被移除或改名"]);
    const kept = baseline({ expose: [api("/v1/sales", { returns: "items" }), mcp("sales_summary")] });
    assert.equal(compare(before, kept).compatible, true);
  });
});
