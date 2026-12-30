// 调试固化的关键值断言（决策 D171）：单行表格把全部列取值固化下来，公式改了数值就变，用例必失败。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fixTestCase } from "../src/adapters/console/agent/index.ts";
import { loadProtocol } from "../src/protocol/load.ts";

const BASE = `<protocol xmlns="urn:dsp:protocol:2" id="demo.region.summary">
  <meta name="演示"/>
  <inputs><param name="months" type="integer" default="6" range="1,24"/></inputs>
  <flow>
    <step id="summary" tool="sql" datasource="dw">
      <query><from table="t"/><dim name="region"/><agg func="sum" name="amount"/></query>
    </step>
  </flow>
  <outputs><output name="items" from="summary"/></outputs>
</protocol>`;

describe("调试固化（决策 D171）", () => {
  test("values 生成多列 equals 断言，行数断言保留", () => {
    const xml = fixTestCase(BASE, {
      inputs: {},
      label: "调试固化：默认入参",
      rowsMin: 1,
      rowsMax: 1,
      values: [
        { field: "region", equals: "east" },
        { field: "amount", equals: "8089" },
        { field: "attainment", equals: "1.0403" },
      ],
    });
    const result = loadProtocol(xml);
    assert.deepEqual(result.errors, []);
    const testCase = result.doc?.tests[0];
    assert.ok(testCase !== undefined);
    const first = testCase.expects[0];
    assert.ok(first !== undefined);
    assert.equal(first.rowsMin, 1);
    assert.equal(first.rowsMax, 1);
    assert.deepEqual(
      testCase.expects.slice(1).map((expect) => [expect.field, expect.equals]),
      [["region", "east"], ["amount", "8089"], ["attainment", "1.0403"]],
    );
  });

  test("单值 field/equals 仍然可用（向后兼容）", () => {
    const xml = fixTestCase(BASE, { inputs: {}, label: "旧写法", rowsMin: 1, rowsMax: 1, field: "region", equals: "east" });
    const result = loadProtocol(xml);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.doc?.tests[0]?.expects.slice(1).map((expect) => [expect.field, expect.equals]), [["region", "east"]]);
  });

  test("文件入参的调试值固化成 data URL，不是 [object Object]", () => {
    const xml = fixTestCase(BASE, {
      inputs: { roster: { name: "roster.csv", media: "text/csv", base64: "Y3VzdG9tZXJfY29kZQ==" }, months: 12 },
      label: "调试固化：roster=roster.csv",
      rowsMin: 1,
      rowsMax: 3,
    });
    const result = loadProtocol(xml);
    assert.deepEqual(result.errors, []);
    const withParams = result.doc?.tests[0]?.with ?? [];
    assert.deepEqual(withParams.map((item) => [item.name, item.value]), [
      ["roster", "data:text/csv;base64,Y3VzdG9tZXJfY29kZQ=="],
      ["months", "12"],
    ]);
    assert.equal(xml.includes("[object Object]"), false);
  });
});
