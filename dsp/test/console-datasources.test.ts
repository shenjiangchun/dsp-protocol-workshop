// 控制台数据源清单的数据源：内网读语义平台的精确目录，本机返回 undefined 走演示目录（决策 D178）。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { intranetDatasources } from "../src/adapters/console/datasources.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { SemanticsPort } from "../src/platform/ports.ts";

function fakeState(mode: "local" | "intranet", semantics?: SemanticsPort): ConsoleState {
  return {
    platform: { mode, tools: semantics === undefined ? {} : { semantics } },
    env: {
      datasources: new Map([
        ["dw_sales", { dialect: "mysql", defaultRisk: "secret", forceReview: true }],
        ["dw_marketing", { dialect: "opengauss" }],
      ]),
    },
  } as unknown as ConsoleState;
}

const fakeSemantics: SemanticsPort = {
  describeTable: async () => undefined,
  listTables: async (datasourceId) =>
    datasourceId === "dw_sales" ? [{ id: "t1", table: "dws_sales_region_monthly", datasource: "dw_sales", registered: true }] : [],
  listColumns: async () => [
    { name: "region_code", type: "varchar" },
    { name: "sales_amt", type: "decimal", risk: "internal" },
  ],
  enumValues: async () => [],
  definitionsFingerprint: async () => "fp",
};

describe("控制台数据源清单：内网精确目录（决策 D178）", () => {
  test("内网模式且有语义端口：表与列来自语义目录，密级与默认密级带出来", async () => {
    const count = new Map<string, number>([["dw_sales", 3]]);
    const list = await intranetDatasources({ state: fakeState("intranet", fakeSemantics) }, count);
    assert.ok(list !== undefined);
    assert.equal(list.length, 2);
    const sales = list[0];
    assert.ok(sales !== undefined);
    assert.equal(sales.id, "dw_sales");
    assert.equal(sales.dialect, "mysql");
    assert.equal(sales.defaultRisk, "secret");
    assert.equal(sales.forceReview, true);
    assert.equal(sales.serviceCount, 3);
    assert.equal(sales.description, "来自语义建模平台的精确目录");
    assert.deepEqual(sales.tables, [
      {
        name: "dws_sales_region_monthly",
        comment: "",
        columns: [
          { name: "region_code", type: "varchar", comment: "" },
          { name: "sales_amt", type: "decimal", risk: "internal", comment: "" },
        ],
      },
    ]);
    const marketing = list[1];
    assert.ok(marketing !== undefined);
    assert.equal(marketing.defaultRisk, "secret", "没有默认密级时按秘密处理");
    assert.equal(marketing.forceReview, false);
    assert.deepEqual(marketing.tables, []);
  });

  test("本机模式：返回 undefined，调用方用演示目录兜底", async () => {
    const list = await intranetDatasources({ state: fakeState("local", fakeSemantics) }, new Map());
    assert.equal(list, undefined);
  });

  test("内网模式但语义端口没接上：返回 undefined", async () => {
    const list = await intranetDatasources({ state: fakeState("intranet") }, new Map());
    assert.equal(list, undefined);
  });
});
