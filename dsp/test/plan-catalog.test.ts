// 计划快照的候选覆盖（决策 D173）：依赖候选预跑期间，跟随生效版本的引用解析到候选版本；
// 固定版本与固定别名的引用不受影响。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPlanCatalog } from "../src/adapters/plan-catalog.ts";
import type { Plan } from "../src/protocol/plan.ts";
import { expectDspError, makePlan, makeService, makeVersion } from "./runtime-helpers.ts";

const planA = (): Plan => makePlan({ protocolId: "a", nodes: [], outputs: [{ name: "one", from: "rows", as: "inline" }] });
const planB = (): Plan => makePlan({ protocolId: "a", nodes: [], outputs: [{ name: "one", from: "rows", as: "inline" }, { name: "two", from: "rows", as: "inline" }] });

function fakeRegistry() {
  const services = [
    makeService({ id: "a", activeVersion: 1, alias: { pin: 1 } }),
    makeService({ id: "off", enabled: false, activeVersion: 1 }),
  ];
  const versions: Record<string, ReturnType<typeof makeVersion>[]> = {
    a: [
      makeVersion({ serviceId: "a", version: 1, state: "active", plan: planA() }),
      makeVersion({ serviceId: "a", version: 2, state: "retired", plan: planB() }),
    ],
    off: [makeVersion({ serviceId: "off", version: 1, state: "active", plan: planA() })],
  };
  return {
    listServices: async () => services,
    listVersions: async (id: string) => versions[id] ?? [],
  };
}

describe("计划快照的候选覆盖（决策 D173）", () => {
  test("跟随生效版本的引用解析到候选；固定版本与固定别名不受影响", async () => {
    const catalog = createPlanCatalog(fakeRegistry());
    await catalog.refresh();
    assert.equal(catalog.lookup({ id: "a" })?.version, 1);
    assert.equal(catalog.lookup({ id: "a", alias: "stable" })?.version, 1);

    const candidate = planB();
    catalog.setCandidate("a", candidate, 2);
    assert.equal(catalog.lookup({ id: "a" })?.version, 2, "缺省引用跟到候选");
    assert.equal(catalog.lookup({ id: "a", alias: "stable" })?.version, 2, "stable 跟到候选");
    assert.equal(catalog.lookup({ id: "a", version: 1 })?.version, 1, "固定版本不受影响");
    assert.equal(catalog.lookup({ id: "a", alias: "pin" })?.version, 1, "固定别名不受影响");

    catalog.clearCandidate("a");
    assert.equal(catalog.lookup({ id: "a" })?.version, 1, "清除后回到生效版本");
  });

  test("被禁用的服务仍然抛 CONFLICT", async () => {
    const catalog = createPlanCatalog(fakeRegistry());
    await catalog.refresh();
    await expectDspError(async () => catalog.lookup({ id: "off" }), "CONFLICT", /依赖已禁用/);
  });

  test("取不到时返回 undefined", async () => {
    const catalog = createPlanCatalog(fakeRegistry());
    await catalog.refresh();
    assert.equal(catalog.lookup({ id: "ghost" }), undefined);
  });
});
