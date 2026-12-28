import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import { makeRecord } from "../src/command/record.ts";
import type { CommandStore } from "../src/command/store.ts";
import type { CommandRecord, CommandStatus, DeliveryMode } from "../src/command/types.ts";
import { cmd, hasCode, read, setup, until } from "./helpers.ts";

const contents = (prompts: Array<{ content: string }>): string[] => prompts.map((prompt) => prompt.content);

interface Seed {
  id: string;
  delivery?: DeliveryMode;
  source?: "user" | "api" | "system";
  acceptedAt?: number;
  /** 依次经过的状态。 */
  path?: CommandStatus[];
  /** 随状态写入的字段。 */
  patch?: Partial<CommandRecord>;
}

/** 直接往存储里造一条命令，不经过路由：用来模拟重启前留下的账本。 */
async function seed(store: CommandStore, spec: Seed): Promise<void> {
  const base = makeRecord(cmd("s", spec.id, { source: spec.source }), spec.delivery ?? "next_turn", spec.id, spec.acceptedAt ?? 0);
  await store.appendCommand(base);
  let current = base;
  for (const status of spec.path ?? []) {
    current = (await store.appendStatus(spec.id, { status, expectedRevision: current.revision, patch: spec.patch, event: { timestamp: 0 } })).record;
  }
}

const LIVE = "run-live";

/** 重启前的账本：每种未结束的形态各一条。 */
async function seedMixed(store: CommandStore): Promise<void> {
  await seed(store, { id: "r0", acceptedAt: 0, path: ["queued", "dispatching", "running"], patch: { runId: LIVE } });
  await seed(store, { id: "r1", acceptedAt: 1, path: ["queued", "dispatching", "running"], patch: { runId: "run-dead" } });
  await seed(store, { id: "r2", acceptedAt: 2, delivery: "steer", path: ["dispatching", "delivered"], patch: { attachedRunId: "run-dead" } });
  await seed(store, { id: "r3", acceptedAt: 3, delivery: "follow_up", path: ["dispatching"], patch: { attachedRunId: "run-dead" } });
  await seed(store, { id: "r4", acceptedAt: 4, source: "system", path: ["queued", "dispatching"], patch: { runId: "run-x" } });
  await seed(store, { id: "r5", acceptedAt: 5, path: ["queued", "dispatching"], patch: { runId: "run-y" } });
  await seed(store, { id: "r7", acceptedAt: 6, path: ["queued"] });
  await seed(store, { id: "r6", acceptedAt: 7 });
}

test("恢复规则：存活的运行保持；没有持有者的运行中断且不重放；等待的命令按接受顺序重新入队", async () => {
  const store = new MemoryCommandStore();
  await seedMixed(store);
  const { router, session } = setup({ store, isRunLive: async (runId) => runId === LIVE });

  // 只读视图只读存储，不触发恢复。
  const untouched = await router.state("s");
  assert.equal(untouched.queueLength, 0);
  assert.equal((await read(router, "r1")).status, "running");

  await router.restore("s");
  const statusOf = async (id: string) => (await read(router, id)).status;
  assert.equal(await statusOf("r0"), "running", "本进程仍持有这个运行：保持");
  for (const id of ["r1", "r2", "r3", "r4"]) assert.equal(await statusOf(id), "interrupted", id);
  assert.equal((await read(router, "r1")).errorCode, "RUN_INTERRUPTED");
  assert.equal((await read(router, "r4")).errorMessage?.includes("副作用"), true, "系统命令的分发没有被证实时要提示检查副作用");
  assert.equal(await statusOf("r5"), "queued", "分发中的下一轮命令退回队列");
  assert.equal(await statusOf("r6"), "accepted");
  assert.equal((await router.state("s")).queueLength, 3);

  void router.drain("s").catch(() => undefined);
  await until(() => session.prompts.length === 1);
  await session.finish(0);
  await until(() => session.prompts.length === 2);
  await session.finish(1);
  await until(() => session.prompts.length === 3);
  await session.finish(2);
  await router.whenIdle();
  assert.deepEqual(contents(session.prompts), ["正文 r5", "正文 r7", "正文 r6"], "中断的命令不重放");
});

test("单节点缺省：重启后本进程没有任何存活运行，运行中的命令一律中断", async () => {
  const store = new MemoryCommandStore();
  await seedMixed(store);
  const { router } = setup({ store });
  await router.restore("s");
  assert.equal((await read(router, "r0")).status, "interrupted");
});

test("重启后第一次提交就完成恢复：中断的不重放，排队的接着执行，幂等键跨重启有效", async () => {
  const store = new MemoryCommandStore();
  const before = setup({ store });
  const interrupted = await before.router.dispatch(cmd("s", "k0"));
  await until(() => before.session.prompts.length === 1);
  const queued = await before.router.dispatch(cmd("s", "k1"));
  // 进程崩溃：旧路由的内存状态（收件箱、运行注册表）全部丢失，只剩存储里的账本。
  const after = setup({ store });

  const replayed = await after.router.dispatch(cmd("s", "k1"));
  assert.equal(replayed.commandId, queued.commandId);
  assert.equal(replayed.idempotent, true);
  const fresh = await after.router.dispatch(cmd("s", "k2"));
  await until(() => after.session.prompts.length === 1);

  assert.equal(after.session.prompts[0]!.content, "正文 k1");
  const lost = await read(after.router, interrupted.commandId);
  assert.equal(lost.status, "interrupted");
  assert.equal(lost.errorCode, "RUN_INTERRUPTED");
  assert.equal((await read(after.router, fresh.commandId)).status, "queued");

  await after.session.finish(0);
  await until(() => after.session.prompts.length === 2);
  await after.session.finish(1);
  await after.router.whenIdle();
  assert.deepEqual(contents(after.session.prompts), ["正文 k1", "正文 k2"]);
});

test("启动阶段存储出错（写入成功但应答丢失、或写入失败）：命令不丢，重试后恰好执行一次", async () => {
  const variants = [
    { failsAt: "dispatching", written: true },
    { failsAt: "running", written: false },
  ] as const;
  for (const { failsAt, written } of variants) {
    const real = new MemoryCommandStore();
    let armed = true;
    // 让某一次状态写入按设定出错：写入已经生效却报错，或者写入根本没有发生。
    const flaky = Object.create(real) as CommandStore;
    flaky.appendStatus = async (commandId, change) => {
      if (change.status === failsAt && armed) {
        armed = false;
        if (written) await real.appendStatus(commandId, change);
        throw new Error("连接中断，应答丢失");
      }
      return real.appendStatus(commandId, change);
    };
    const { router, session } = setup({ store: flaky });

    const receipt = await router.dispatch(cmd("s", "k0"));
    assert.equal(receipt.accepted, true);
    await until(() => router.draining.size === 0);
    assert.equal(session.prompts.length, 0, `${failsAt}：存储出错时运行不得启动`);
    const stuck = await router.state("s");
    assert.equal(stuck.queueLength, 1, `${failsAt}：命令回到队首`);
    assert.equal(stuck.lastErrorCode, "STORE_FAILURE");

    void router.drain("s").catch(() => undefined);
    await until(() => session.prompts.length === 1);
    const [record] = real.snapshot();
    assert.equal((await read(router, record!.commandId)).status, "running");
    await session.finish(0);
    await router.whenIdle();

    const events = await router.readEvents("s");
    assert.equal(events.filter((event) => event.type === "run_started").length, 1);
    assert.equal(events.filter((event) => event.type === "run_finished").length, 1);
    assert.equal((await read(router, record!.commandId)).status, "completed");
  }
});

test("关闭：活动运行标记为中断，排队的命令保持原状，之后拒绝新命令；重启后排队的那条接着执行", async () => {
  const store = new MemoryCommandStore();
  const { router, session } = setup({ store });
  const run = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const queued = await router.dispatch(cmd("s", "k1"));

  assert.equal(await router.releaseAll(), 1);
  const interrupted = await read(router, run.commandId);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.errorCode, "RUN_INTERRUPTED");
  assert.equal((await read(router, queued.commandId)).status, "queued");
  await assert.rejects(router.dispatch(cmd("s", "k2")), hasCode("SHUTTING_DOWN"));
  await assert.rejects(router.dispatch(cmd("s", "k3", { delivery: "steer" })), hasCode("SHUTTING_DOWN"));
  await router.whenIdle();
  assert.equal(session.prompts.length, 1);
  assert.deepEqual(session.aborts, ["cancelled"]);

  const restarted = setup({ store });
  await restarted.router.restore("s");
  assert.equal((await restarted.router.state("s")).queueLength, 1);
  void restarted.router.drain("s").catch(() => undefined);
  await until(() => restarted.session.prompts.length === 1);
  assert.equal(restarted.session.prompts[0]!.content, "正文 k1");
  await restarted.session.finish(0);
  await restarted.router.whenIdle();
  assert.equal((await read(restarted.router, run.commandId)).status, "interrupted");
});
