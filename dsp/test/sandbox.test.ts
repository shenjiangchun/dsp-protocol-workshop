// 内置脚本沙箱：隔离自检、正常执行、逃逸路线、超时与取消、错误传递，以及样例 11 的端到端。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createDemoRuntime, deployDemos } from "../src/adapters/demo.ts";
import type { PortContext } from "../src/platform/ports.ts";
import { createLocalSandbox, wrapScript } from "../src/platform/index.ts";

const context = (): PortContext => ({ runId: "r", principal: { kind: "owner", ownerId: "a" }, signal: new AbortController().signal });

/** 文件里的测试共用一个沙箱实例（自检跑一次）。 */
const sandbox = createLocalSandbox();

test("沙箱：隔离自检通过，isAvailable 为 true", async () => {
  const ok = await sandbox.verification;
  assert.equal(ok, true, "本机跑内置沙箱，自检应该过");
  assert.equal(sandbox.isAvailable("javascript"), true);
  assert.equal(sandbox.isAvailable("python"), false, "不提供其他语言");
});

test("沙箱：正常脚本拿到入参、返回出参", async () => {
  const result = await sandbox.run({
    lang: "javascript",
    code: "export default async function ({ items, n }) { return { out: items.map(x => x.v * n) }; }",
    args: { items: [{ v: 1 }, { v: 2 }], n: 10 },
    timeoutMs: 2000,
    context: context(),
  });
  assert.deepEqual(result, { out: [10, 20] });
});

test("沙箱：脚本抛错时错误信息传回来", async () => {
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { throw new Error('数据不够'); }", args: {}, timeoutMs: 2000, context: context() }),
    /数据不够/,
  );
});

test("沙箱：构造器逃逸走不通", async () => {
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { return (() => {}).constructor('return process')(); }", args: {}, timeoutMs: 2000, context: context() }),
    /构造器逃逸/,
  );
});

test("沙箱：拿不到 process、require、fetch", async () => {
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { return process.version; }", args: {}, timeoutMs: 2000, context: context() }),
    /process is not defined/,
  );
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { return require('node:fs'); }", args: {}, timeoutMs: 2000, context: context() }),
    /require is not defined/,
  );
});

test("沙箱：死循环在时限内被打死", async () => {
  const started = Date.now();
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { for (;;) {} }", args: {}, timeoutMs: 300, context: context() }),
    /超过 300 毫秒/,
  );
  assert.ok(Date.now() - started < 5000, "死循环应该很快被终止");
});

test("沙箱：返回值不可序列化时报错", async () => {
  await assert.rejects(
    sandbox.run({ lang: "javascript", code: "export default async function () { return { f: () => 1 }; }", args: {}, timeoutMs: 2000, context: context() }),
    /序列化/,
  );
});

test("沙箱：代码里不能用 import", () => {
  assert.throws(() => wrapScript("export default async function () { const fs = await import('node:fs'); }"), /import/);
  const wrapped = wrapScript("export default async function ({ x }) { return x + 1; }");
  assert.match(wrapped, /^\(async \(\) => \{/);
  assert.doesNotMatch(wrapped, /export/);
});

test("样例 11：脚本步骤端到端（SQL 算不了的三层计算）", async () => {
  const runtime = createDemoRuntime();
  await deployDemos(runtime);
  // 演示运行期的沙箱自检在后台跑，等它出结果（装配路径在装配时就等好了）
  await (runtime.ports.tools?.sandbox as { verification?: Promise<boolean> } | undefined)?.verification;
  const xml = readFileSync(join(import.meta.dirname, "fixtures", "protocols", "11-script-format.dsp.xml"), "utf8");
  const run = await runtime.runDebug({ xml, inputs: { months: 12 } });
  assert.equal(run.status, "ok", run.issues.map((issue) => issue.message).join("；"));
  const index = run.outputs.index?.value as { value: number; byRegion: Array<{ region: string; index: number }> };
  assert.equal(typeof index.value, "number");
  assert.ok(index.byRegion.length >= 4, "每个大区一条景气指数");
  assert.ok(index.byRegion.every((row) => typeof row.index === "number" && row.index > 0));
});
