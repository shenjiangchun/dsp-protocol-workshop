/**
 * 控制台的整装：运行期、对接层、演示数据装在一起之后，端口有没有真的接到位。
 * 每一条都是曾经断过的接线，在这里守着。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { OWNER } from "../src/adapters/console/seed.ts";
import type { FileRef, Product } from "../src/core/types.ts";

const FIXTURE = new URL("./fixtures/protocols/01-json-api.dsp.xml", import.meta.url);

test("运行期把产物库接进工具端口：声明成文件的文本产物存进了产物库，不再报“产物库未启用”", async () => {
  const state = await createConsoleState({ history: false });
  try {
    const xml = readFileSync(FIXTURE, "utf8")
      .replace("  </flow>", '    <step id="report" tool="render" to="csv" from="summary"><out name="report" type="file" media="text/csv"/></step>\n  </flow>')
      .replace('<output name="items" from="summary"/>', '<output name="items" from="summary"/>\n    <output name="report" from="report"/>');
    const result = await state.runtime.runDebug({ xml });
    assert.equal(result.status, "ok", result.issues.map((issue) => `${issue.code}：${issue.message}`).join("；"));
    const report = result.outputs.report as Product;
    assert.equal(report.type, "file", "声明成文件的产物是文件引用");
    const ref = report.value as FileRef;
    assert.equal(typeof ref.handle, "string");
    assert.ok(ref.handle.length > 0);
    // 存进去的内容经运行期的产物库取 得回来：是一份 CSV 文本
    const stored = await state.runtime.ports.artifacts.get(ref);
    assert.match(typeof stored === "string" ? stored : "", /region_code/);
  } finally {
    await state.platform.close();
  }
});
