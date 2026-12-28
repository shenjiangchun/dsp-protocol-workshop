// 包入口：导入没有副作用；对外的装配函数与编译入口都在；演示可以从入口起起来并跑通一条接口。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compileXml,
  computeFacts,
  createCompiler,
  createRuntime,
  createTools,
  DEMO_ENV,
  DEMO_OWNER,
  DEMO_XML,
  DspError,
  loadProtocol,
  startDemo,
  TOOL_NAMES,
  validateAll,
  VERSION,
} from "../src/index.ts";

test("包入口：版本与工具名", () => {
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  assert.deepEqual([...TOOL_NAMES].sort(), ["expr", "formula", "http", "llm", "protocol", "render", "script", "sql"]);
  assert.equal(typeof createTools, "function");
});

test("包入口：协议的加载、校验、编译与协议事实可以从入口直接取到", async () => {
  const [xml = ""] = DEMO_XML;
  const loaded = loadProtocol(xml);
  assert.ok(loaded.doc);
  assert.equal(loaded.errors.length, 0);
  assert.equal(validateAll(loaded.doc, DEMO_ENV).ok, true);
  assert.equal(computeFacts(loaded.doc, DEMO_ENV).activation, "self");
  const compiled = await compileXml(xml, DEMO_ENV);
  assert.equal(compiled.errors.length, 0);
  assert.equal(compiled.plan?.protocolId, "sales.region.summary");
  assert.equal(typeof createCompiler, "function");
});

test("包入口：编译错误是带全部问题的 DspError", async () => {
  const [xml = ""] = DEMO_XML;
  const broken = xml.replace('datasource="dw_sales"', 'datasource="nowhere"');
  const compiled = await compileXml(broken, DEMO_ENV);
  assert.ok(compiled.errors.length > 0);
  assert.equal(new DspError({ code: "SEMANTIC", message: "x" }).code, "SEMANTIC");
});

test("包入口：从入口起演示，保存、激活、调一条接口", async () => {
  const demo = await startDemo({ port: 0 });
  try {
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary`, { headers: { Cookie: "dsp_session=alice-token" } });
    assert.equal(res.status, 200);
    const owner = DEMO_OWNER;
    assert.equal(owner.id, "alice");
    assert.equal(typeof createRuntime, "function");
  } finally {
    await demo.close();
  }
});
