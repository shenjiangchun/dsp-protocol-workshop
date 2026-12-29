// 验收写隔离（决策 D168）：验收期间的 write 步骤走替身（记录而不外发），真实提交恒为 0。
// 评审 P0-06：验收运行器曾同时传 debug 与 allowWrites，接上支持写入的适配器后激活前就可能产生真实业务动作。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createPlanCatalog } from "../src/adapters/plan-catalog.ts";
import { createTestRunner } from "../src/adapters/acceptance.ts";
import { createExecutor } from "../src/adapters/runtime.ts";
import type { ToolPorts } from "../src/platform/ports.ts";
import { createTools } from "../src/tools/registry.ts";
import type { ExecutionRequest, Executor } from "../src/runtime-contract.ts";
import { makePlan, makeStep } from "./runtime-helpers.ts";

const WRITE_BODY = "{\"amount\":42}";

/** 一个含 http 写步骤的计划：向 ERP 报表接口回写。 */
const writePlan = () =>
  makePlan({
    protocolId: "erp.writeback",
    inputs: [],
    nodes: [
      makeStep("post", "http", {
        body: {
          kind: "http",
          render: () => ({
            method: "POST",
            url: "https://erp.example.com/api/reports",
            headers: { "content-type": "application/json" },
            body: { media: "application/json", text: WRITE_BODY },
            effect: "write",
          }),
          effect: "write",
        },
      }),
    ],
    outputs: [{ name: "done", from: "post", as: "inline" }],
    expose: [],
  });

/** 计数端口：记下真实外发的次数。 */
function countingParts(): { ports: ToolPorts; sent: () => number } {
  let sent = 0;
  const ports: ToolPorts = {
    outbound: { check: () => ({ allowed: true }) },
    http: {
      send: async (req) => {
        sent += 1;
        return { status: 201, headers: { "content-type": "application/json" }, body: JSON.stringify({ done: true, echoed: req.body?.text ?? "" }) };
      },
    },
  };
  return { ports, sent: () => sent };
}

function makeExecutor(ports: ToolPorts): Executor {
  const catalog = createPlanCatalog({ listServices: async () => [], listVersions: async () => [] });
  return createExecutor({
    tools: createTools(),
    ports,
    policy: { anonymousAllowed: false },
    catalog,
    now: () => new Date("2026-12-29T00:00:00.000Z"),
    registerFile: () => undefined,
    downloadTtlMs: 86_400_000,
  });
}

const request = (stubWrites: boolean): ExecutionRequest => ({
  plan: writePlan(),
  inputs: {},
  principal: { kind: "owner", ownerId: "alice" },
  trigger: "debug",
  runId: "run-1",
  debug: true,
  allowWrites: true,
  stubWrites,
});

describe("验收写隔离（决策 D168）", () => {
  test("stubWrites 打开：write 请求记进轨迹，真实端口一次都没收到", async () => {
    const { ports, sent } = countingParts();
    const executor = makeExecutor(ports);
    const result = await executor(request(true));
    assert.equal(result.trace.status, "ok");
    assert.equal(sent(), 0);
    assert.deepEqual(result.trace.stubbedWrites, [{ method: "POST", url: "https://erp.example.com/api/reports", body: WRITE_BODY }]);
  });

  test("stubWrites 关闭：write 请求真实外发（对照）", async () => {
    const { ports, sent } = countingParts();
    const executor = makeExecutor(ports);
    const result = await executor(request(false));
    assert.equal(result.trace.status, "ok");
    assert.equal(sent(), 1);
    assert.equal(result.trace.stubbedWrites, undefined);
  });

  test("验收运行器内部用替身：跑验收用例时真实提交为 0，用例照常通过", async () => {
    const { ports, sent } = countingParts();
    const executor = makeExecutor(ports);
    const runner = createTestRunner({ executor });
    const report = await runner(writePlan(), { serviceId: "erp.writeback", version: 1, ownerId: "alice" });
    assert.equal(report.ok, true);
    assert.equal(sent(), 0, "验收期间真实端口不应收到任何请求");
  });
});
