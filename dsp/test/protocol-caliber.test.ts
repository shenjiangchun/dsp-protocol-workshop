// 口径指纹与漂移巡检（protocol/caliber.ts）：口径的折算与规范化、指纹的稳定性、两份口径的差异、语义平台的状态判断。
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bindingsOf, caliberFingerprint, caliberOf, CALIBER_HASH_LENGTH, definitionState, diffCaliber, fingerprintOf, normalizeCaliber, tablesOf } from "../src/protocol/caliber.ts";
import type { Caliber } from "../src/protocol/caliber.ts";
import { loadProtocol } from "../src/protocol/load.ts";

const REGISTRY = new Map<string, string[]>([
  ["dw.sales", ["region_code", "month", "sales_amt"]],
  ["dim_target", ["region_code", "target_amt", "year"]],
  ["crm.activity", ["customer_code", "activity_type"]],
]);

/** 一份最小的协议：语义绑定、两个 sql 步骤（一个 <query>，一个手写 <sql>）。 */
function protocol(body: { id?: string; semantics?: string; flow: string; meta?: string }): ReturnType<typeof loadProtocol> {
  return loadProtocol(
    `<protocol xmlns="urn:dsp:protocol:2" id="${body.id ?? "sales.region.summary"}">\n` +
    `  ${body.meta ?? '<meta name="各大区销售汇总" description="按大区汇总销售额"/>'}\n` +
    `  <inputs/>\n` +
    (body.semantics === undefined ? "" : `  <semantics>${body.semantics}</semantics>\n`) +
    `  <flow>\n${body.flow}  </flow>\n` +
    `</protocol>\n`,
  );
}

const QUERY_STEP = `    <step id="monthly" tool="sql" datasource="dw">
      <query>
        <from table="dw.sales"/>
        <dim name="region_code"/>
        <agg func="sum" name="sales_amt"/>
      </query>
    </step>
`;
const SQL_STEP = `    <step id="target" tool="sql" datasource="dw">
      <sql><![CDATA[ SELECT t.region_code, t.target_amt FROM dw.dim_target t WHERE t.year = 2026 ]]></sql>
    </step>
`;

const base = (): Caliber => caliberOf(protocol({ flow: QUERY_STEP + SQL_STEP }).doc, { registry: REGISTRY });

describe("口径：折算与规范化", () => {
  it("语义绑定：取 kind、ref、alias、version，去掉位置信息，排序去重；没写 ref 的不算", () => {
    const bindings = bindingsOf(protocol({
      semantics: '<binding kind="term" ref="t.yoy"/><binding kind="metric" ref="m.sales_amt" alias="amount" version="3"/><binding kind="metric" ref="m.sales_amt" alias="amount" version="3"/><binding kind="dimension" ref="d.region"/>',
      flow: QUERY_STEP,
    }).doc);
    assert.deepEqual(bindings, [
      { kind: "dimension", ref: "d.region" },
      { kind: "metric", ref: "m.sales_amt", alias: "amount", version: "3" },
      { kind: "term", ref: "t.yoy" },
    ]);
    assert.deepEqual(bindingsOf(protocol({ semantics: '<binding kind="metric"/>', flow: QUERY_STEP }).doc), [], "没写 ref 的空绑定不算引用");
  });

  it("表列：<query> 与手写 <sql> 都提取，带数据源，表名按语句里的写法；同一个数据源的同名表合并，列排序去重", () => {
    const caliber = base();
    assert.deepEqual(caliber.tables, [
      { datasource: "dw", table: "dw.dim_target", columns: ["region_code", "target_amt", "year"] },
      { datasource: "dw", table: "dw.sales", columns: ["region_code", "sales_amt"] },
    ]);
    // 同一张表在两个步骤里各读一部分列：合并成一张
    const again = SQL_STEP.replace('id="target"', 'id="goal"').replace("SELECT t.region_code, t.target_amt FROM", "SELECT t.year FROM").replace("WHERE t.year = 2026", "WHERE t.region_code = 'east'");
    const twice = tablesOf(protocol({ flow: SQL_STEP + again }).doc, { registry: REGISTRY });
    assert.deepEqual(twice, [{ datasource: "dw", table: "dw.dim_target", columns: ["region_code", "target_amt", "year"] }]);
  });

  it("不给登记列：只认带限定的引用，<query> 转写出来的裸列认不出；不查表的协议是空口径", () => {
    const bare = tablesOf(protocol({ flow: QUERY_STEP + SQL_STEP }).doc);
    assert.deepEqual(bare.map((table) => [table.table, table.columns]), [["dw.dim_target", ["region_code", "target_amt", "year"]], ["dw.sales", []]]);
    const noSql = loadProtocol('<protocol xmlns="urn:dsp:protocol:2" id="calc.expr.one"><meta name="n"/><inputs/><flow><step id="e" tool="expr"><expr>1 + 1</expr></step></flow><outputs><output name="v" from="e"/></outputs></protocol>');
    assert.deepEqual(noSql.errors, []);
    assert.deepEqual(caliberOf(noSql.doc), { bindings: [], tables: [] });
    assert.deepEqual(caliberOf(undefined), { bindings: [], tables: [] });
  });
});

describe("口径：指纹", () => {
  it("同样的引用同样的指纹；步骤名、步骤顺序、协议 id、名称都不影响", () => {
    const a = fingerprintOf(protocol({ flow: QUERY_STEP + SQL_STEP }).doc, { registry: REGISTRY });
    const renamed = QUERY_STEP.replace('id="monthly"', 'id="detail"') + SQL_STEP.replace('id="target"', 'id="goal"');
    const swapped = fingerprintOf(protocol({ id: "sales.region.trend", meta: '<meta name="换个名字" description="别的描述"/>', flow: SQL_STEP.replace('id="target"', 'id="goal"') + QUERY_STEP.replace('id="monthly"', 'id="detail"') }).doc, { registry: REGISTRY });
    assert.equal(swapped, a);
    assert.equal(fingerprintOf(protocol({ flow: renamed }).doc, { registry: REGISTRY }), a);
    assert.match(a, /^[0-9a-f]{12}$/);
    assert.equal(a.length, CALIBER_HASH_LENGTH);
  });

  it("引用变一个字指纹就变：绑定、版本号、表、列、数据源", () => {
    const a = base();
    const fingerprint = caliberFingerprint(a);
    assert.notEqual(caliberFingerprint({ ...a, bindings: [{ kind: "metric", ref: "m.sales_amt", version: "2" }] }), fingerprint);
    const v2 = { ...a, bindings: [{ kind: "metric" as const, ref: "m.sales_amt", version: "2" }] };
    assert.notEqual(caliberFingerprint({ ...v2, bindings: [{ kind: "metric", ref: "m.sales_amt", version: "3" }] }), caliberFingerprint(v2));
    assert.notEqual(caliberFingerprint({ ...a, tables: a.tables.slice(0, 1) }), fingerprint);
    assert.notEqual(caliberFingerprint({ ...a, tables: [a.tables[0]!, { ...a.tables[1]!, columns: [...a.tables[1]!.columns, "note"] }] }), fingerprint);
    assert.notEqual(caliberFingerprint({ ...a, tables: a.tables.map((table) => ({ ...table, datasource: "dw_replica" })) }), fingerprint);
  });

  it("手工拼出来的口径先规范化再算：顺序、重复、表名大小写不影响指纹", () => {
    const canonical = base();
    const messy: Caliber = {
      bindings: [],
      tables: [
        { datasource: "dw", table: "dw.sales", columns: ["sales_amt", "region_code", "region_code"] },
        { datasource: "dw", table: "DW.DIM_TARGET", columns: ["year", "region_code", "target_amt"] },
      ],
    };
    assert.equal(caliberFingerprint(messy), caliberFingerprint(canonical));
    const normalized = normalizeCaliber(messy);
    assert.deepEqual(normalized.tables.map((table) => [table.datasource, table.columns]), canonical.tables.map((table) => [table.datasource, table.columns]));
    // 表名不分大小写算同一张表，规范化后保留给出的写法；排序不分大小写（dw.dim_target 排在 dw.sales 前面）
    assert.equal(normalized.tables[0]?.table, "DW.DIM_TARGET");
  });

  it("空口径也有确定的指纹，且与任何有引用的口径不同", () => {
    const empty = caliberFingerprint({ bindings: [], tables: [] });
    assert.match(empty, /^[0-9a-f]{12}$/);
    assert.notEqual(empty, caliberFingerprint(base()));
    assert.equal(fingerprintOf(undefined), empty);
  });
});

describe("口径：差异", () => {
  const previous: Caliber = {
    bindings: [{ kind: "metric", ref: "m.sales_amt", version: "2" }, { kind: "dimension", ref: "d.region" }, { kind: "term", ref: "t.old" }],
    tables: [
      { datasource: "dw", table: "dw.sales", columns: ["region_code", "sales_amt", "note"] },
      { datasource: "dw", table: "legacy.ledger", columns: ["id"] },
    ],
  };
  const current: Caliber = {
    bindings: [{ kind: "metric", ref: "m.sales_amt", version: "3" }, { kind: "dimension", ref: "d.region" }, { kind: "term", ref: "t.new", alias: "fresh" }],
    tables: [
      { datasource: "dw", table: "dw.sales", columns: ["region_code", "sales_amt", "order_cnt"] },
      { datasource: "crm", table: "crm.activity", columns: ["customer_code"] },
    ],
  };

  it("逐条列出：新增、删除、改了版本号的绑定，新增、删除的表，每张表新增、删除的列", () => {
    const changes = diffCaliber(previous, current);
    // 绑定按 kind、ref 的顺序过一遍，所以版本变化（m.sales_amt）排在新加的术语（t.new）前面
    assert.deepEqual(changes.map((change) => change.kind), [
      "binding-version", "binding-added", "binding-removed", "table-added", "table-removed", "column-added", "column-removed",
    ]);
    assert.deepEqual(changes.map((change) => change.text), [
      "指标 m.sales_amt 的版本从 2 改为 3",
      "新增引用 术语 t.new（别名 fresh）",
      "不再引用 术语 t.old",
      "新增读表 crm.crm.activity",
      "不再读表 dw.legacy.ledger",
      "表 dw.dw.sales 新增用列 order_cnt",
      "表 dw.dw.sales 不再用列 note",
    ]);
    assert.deepEqual(diffCaliber(previous, previous), []);
    // 反过来比：新增与删除对调，版本号从 3 改回 2
    const back = diffCaliber(current, previous);
    assert.deepEqual(back.slice(0, 3).map((change) => change.kind), ["binding-version", "binding-added", "binding-removed"]);
    assert.equal(back[0]?.text, "指标 m.sales_amt 的版本从 3 改为 2");
    assert.equal(back[1]?.text, "新增引用 术语 t.old");
    assert.equal(back[2]?.text, "不再引用 术语 t.new（别名 fresh）");
  });

  it("改了别名算换了一个引用；表换了数据源算换了一张表；新增的表不逐列列", () => {
    const a: Caliber = { bindings: [{ kind: "term", ref: "t.x", alias: "one" }], tables: [{ datasource: "dw", table: "t", columns: [] }] };
    const b: Caliber = { bindings: [{ kind: "term", ref: "t.x", alias: "two" }], tables: [{ datasource: "crm", table: "t", columns: ["c"] }] };
    assert.deepEqual(diffCaliber(a, b).map((change) => change.kind), ["binding-added", "binding-removed", "table-added", "table-removed"]);
  });
});

describe("口径：语义平台的状态", () => {
  it("协议引用的版本与平台当前的版本对不对得上", () => {
    const pinned = { kind: "metric" as const, ref: "m.sales_amt", version: "2" };
    assert.equal(definitionState(pinned, { version: "2", fingerprint: "f" }), "same");
    assert.equal(definitionState(pinned, { version: "3", fingerprint: "f" }), "changed");
    assert.equal(definitionState(pinned, { fingerprint: "f" }), "unpinned", "平台没给版本号");
    assert.equal(definitionState({ kind: "metric", ref: "m.sales_amt" }, { version: "3", fingerprint: "f" }), "unpinned", "协议没固定版本");
    assert.equal(definitionState(pinned, undefined), "missing");
  });
});
