import assert from "node:assert/strict";
import { test } from "node:test";
import { RunRegistry } from "../src/run/registry.ts";
import { currentRunScope, requireRunScope, runWithScope } from "../src/run/scope.ts";
import { hasCode } from "./helpers.ts";

const subject = { subjectId: "u1", tenantId: "t1", roles: [] };

test("运行注册表：同一会话同一时刻最多一个运行", () => {
  const runs = new RunRegistry();
  const first = runs.begin({ runId: "a", sessionId: "s", commandId: "c1", subject, now: 1 });
  assert.equal(runs.activeOf("s"), first);
  assert.throws(() => runs.begin({ runId: "b", sessionId: "s", commandId: "c2", subject }), hasCode("SESSION_BUSY"));
  // 另一个会话不受影响。
  runs.begin({ runId: "c", sessionId: "other", commandId: "c3", subject });
  assert.equal(runs.size(), 2);

  assert.equal(runs.finish("a"), first);
  assert.equal(runs.activeOf("s"), undefined);
  assert.equal(runs.finish("a"), undefined, "重复结算是空操作");
  const second = runs.begin({ runId: "b", sessionId: "s", commandId: "c2", subject });
  assert.equal(second.generation, 0);
});

test("中止代数：被中止的运行迟到的回写被拒绝", () => {
  const runs = new RunRegistry();
  const handle = runs.begin({ runId: "a", sessionId: "s", commandId: "c1", subject });
  assert.equal(runs.isCurrent("a"), true);
  assert.equal(runs.abortGeneration("s"), 1);
  assert.equal(runs.isCurrent("a"), false, "旧运行不再有效");
  assert.equal(runs.activeOf("s"), undefined);

  const next = runs.begin({ runId: "b", sessionId: "s", commandId: "c2", subject });
  assert.equal(next.generation, 1);
  assert.equal(runs.isCurrent("b"), true);
  assert.equal(runs.isCurrent("a"), false);
  assert.equal(runs.get("a"), handle, "已结束的运行仍可查到");
});

test("全部释放：推进每个会话的代数，返回全部活动运行", () => {
  const runs = new RunRegistry();
  runs.begin({ runId: "a", sessionId: "s", commandId: "c1", subject });
  runs.begin({ runId: "b", sessionId: "other", commandId: "c2", subject });
  const released = runs.releaseAll();
  assert.deepEqual(released.map((handle) => handle.runId).sort(), ["a", "b"]);
  assert.equal(runs.size(), 0);
  assert.equal(runs.isCurrent("a"), false);
  assert.equal(runs.generationOf("s"), 1);
});

test("运行作用域：运行之内可见并跨 await 传递；之外取不到，工具在运行之外被拒绝", async () => {
  assert.equal(currentRunScope(), undefined);
  assert.throws(() => requireRunScope(), /不在任何运行之内/);

  const scope = { runId: "a", commandId: "c1", sessionId: "s", subject, tenantId: "t1", mode: "dry_run" as const };
  const seen = await runWithScope(scope, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return [currentRunScope(), requireRunScope()];
  });
  assert.deepEqual(seen, [scope, scope]);
  assert.equal(currentRunScope(), undefined);

  // 并发的两个运行各看到自己的作用域。
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
  const [x, y] = await Promise.all([
    runWithScope({ ...scope, runId: "x" }, async () => {
      await pause();
      return currentRunScope()?.runId;
    }),
    runWithScope({ ...scope, runId: "y" }, async () => {
      await pause();
      return currentRunScope()?.runId;
    }),
  ]);
  assert.deepEqual([x, y], ["x", "y"]);
});
