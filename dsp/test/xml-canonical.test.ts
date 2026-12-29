// 规范形式比较（决策 D175）：排版空白不参与比较，字符串与正文里的空白参与。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { canonicalXml } from "../src/xml/canonical.ts";

const BASE = `<protocol xmlns="urn:dsp:protocol:2" id="demo.region.summary">
  <meta name="演示"/>
  <inputs>
    <param name="months" type="integer" default="6"/>
  </inputs>
  <flow>
    <step id="s" tool="expr"><expr><![CDATA[ 'A  B' ]]></expr></step>
  </flow>
  <outputs><output name="items" from="s"/></outputs>
</protocol>`;

describe("规范形式（决策 D175）", () => {
  test("只有缩进、换行不同：规范形式相同", () => {
    const flat = `<protocol xmlns="urn:dsp:protocol:2" id="demo.region.summary"><meta name="演示"/><inputs><param name="months" type="integer" default="6"/></inputs><flow><step id="s" tool="expr"><expr><![CDATA[ 'A  B' ]]></expr></step></flow><outputs><output name="items" from="s"/></outputs></protocol>`;
    assert.equal(canonicalXml(flat), canonicalXml(BASE));
  });

  test("CDATA 里的空白变化：不同（'A  B' 改成 'A B' 要认得出来）", () => {
    const changed = BASE.replace("'A  B'", "'A B'");
    assert.notEqual(canonicalXml(changed), canonicalXml(BASE));
  });

  test("属性值里的空白变化：不同", () => {
    const changed = BASE.replace('name="演示"', 'name="演示 "');
    assert.notEqual(canonicalXml(changed), canonicalXml(BASE));
  });

  test("属性顺序变化：保守地按不同处理（与旧整篇折叠一致）", () => {
    const swapped = BASE.replace('name="months" type="integer"', 'type="integer" name="months"');
    assert.notEqual(canonicalXml(swapped), canonicalXml(BASE));
  });

  test("解析不了：返回 undefined", () => {
    assert.equal(canonicalXml("<protocol>"), undefined);
  });

  test("真改动（内容变了）能认出来", () => {
    const changed = BASE.replace("'A  B'", "'A C'");
    assert.notEqual(canonicalXml(changed), canonicalXml(BASE));
  });
});
