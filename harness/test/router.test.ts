import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import { CommandError, type CommandInput } from "../src/command/types.ts";
import { FakeSession } from "./fake-session.ts";
import { cmd, eventTypes, hasCode, read, setup, tick, until } from "./helpers.ts";

const contents = (session: FakeSession): string[] => session.prompts.map((prompt) => prompt.content);

test("同一会话先进先出，同一时刻只有一个运行", async () => {
  const { router, session } = setup();
  const first = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const second = await router.dispatch(cmd("s", "k1"));
  const third = await router.dispatch(cmd("s", "k2"));
  assert.equal(second.queuePosition, 1);
  assert.equal(third.queuePosition, 2);

  const waiting = await router.state("s");
  assert.equal(waiting.runtime, "running");
  assert.equal(waiting.activeCommandId, first.commandId);
  assert.equal(waiting.queueLength, 2);

  await session.finish(0);
  await until(() => session.prompts.length === 2);
  assert.deepEqual(contents(session), ["正文 k0", "正文 k1"]);
  assert.equal((await read(router, first.commandId)).status, "completed");
  assert.equal((await read(router, second.commandId)).status, "running");

  await session.finish(1);
  await until(() => session.prompts.length === 3);
  await session.finish(2);
  await router.whenIdle();

  assert.deepEqual(contents(session), ["正文 k0", "正文 k1", "正文 k2"]);
  const idle = await router.state("s");
  assert.equal(idle.runtime, "idle");
  assert.equal(idle.queueLength, 0);
});

test("幂等：同键重复提交只执行一次；不同会话互不影响", async () => {
  const other = new FakeSession();
  const { router, session } = setup({ sessions: { s: new FakeSession(), other } });
  const receipts = await Promise.all([router.dispatch(cmd("s", "k")), router.dispatch(cmd("s", "k")), router.dispatch(cmd("s", "k"))]);
  assert.equal(new Set(receipts.map((receipt) => receipt.commandId)).size, 1);
  assert.deepEqual(receipts.map((receipt) => receipt.idempotent), [false, true, true]);
  await until(() => session.prompts.length === 1);
  await session.finish(0);
  await router.whenIdle();

  // 运行结束之后再提交同一个键：还是原来那条，不再执行。
  const again = await router.dispatch(cmd("s", "k"));
  assert.equal(again.commandId, receipts[0]!.commandId);
  assert.equal(again.idempotent, true);
  assert.equal(session.prompts.length, 1);

  const elsewhere = await router.dispatch(cmd("other", "k"));
  assert.notEqual(elsewhere.commandId, receipts[0]!.commandId);
  await until(() => other.prompts.length === 1);
});

test("收件箱满：拒绝并标记失败，已接受的命令不受影响", async () => {
  const store = new MemoryCommandStore();
  const { router, session } = setup({ store, limits: { maxItems: 1 } });
  const running = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const queued = await router.dispatch(cmd("s", "k1"));
  assert.equal(queued.queuePosition, 1);
  await assert.rejects(router.dispatch(cmd("s", "k2")), hasCode("SESSION_QUEUE_FULL"));

  const [rejected] = store.snapshot().filter((record) => record.idempotencyKey === "k2");
  assert.equal(rejected?.status, "failed");
  assert.equal(rejected?.errorCode, "SESSION_QUEUE_FULL");
  assert.deepEqual(await eventTypes(router, "s", rejected!.commandId), ["command_accepted", "command_failed"]);
  assert.equal((await read(router, running.commandId)).status, "running");
  assert.equal((await read(router, queued.commandId)).status, "queued");
});

test("转向与跟进附着一个正在进行的运行，被消费后完成；它们不进收件箱", async () => {
  const { router, session } = setup();
  const run = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const steered = await router.dispatch(cmd("s", "k1", { delivery: "steer" }));
  assert.equal(steered.attachedRunId, session.prompts[0]!.runId);
  assert.equal(steered.status, "delivered");
  assert.equal(session.steers[0]!.content, "正文 k1");
  assert.equal((await router.state("s")).queueLength, 0);

  await session.consume(session.steers);
  assert.equal((await read(router, steered.commandId)).status, "completed");

  const followed = await router.dispatch(cmd("s", "k2", { delivery: "follow_up" }));
  assert.equal(followed.attachedRunId, session.prompts[0]!.runId);
  assert.equal(session.followUps.length, 1);
  assert.equal(session.steers.length, 1);
  await session.consume(session.followUps);
  assert.equal((await read(router, followed.commandId)).status, "completed");

  // 同键重复提交转向：返回原来那条。
  const repeated = await router.dispatch(cmd("s", "k1", { delivery: "steer" }));
  assert.equal(repeated.commandId, steered.commandId);
  assert.equal(repeated.idempotent, true);

  await session.finish(0);
  await router.whenIdle();
  assert.equal((await read(router, run.commandId)).status, "completed");
});

test("会话不在运行时，转向与跟进被拒绝，也不写账本", async () => {
  const store = new MemoryCommandStore();
  const { router, session } = setup({ store });
  await assert.rejects(router.dispatch(cmd("s", "k1", { delivery: "steer" })), hasCode("STEER_REQUIRES_RUNNING_SESSION"));
  await assert.rejects(router.dispatch(cmd("s", "k2", { delivery: "follow_up" })), hasCode("FOLLOW_UP_REQUIRES_RUNNING_SESSION"));
  assert.equal(store.snapshot().length, 0);

  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  await session.finish(0);
  await router.whenIdle();
  await assert.rejects(router.dispatch(cmd("s", "k3", { delivery: "steer" })), hasCode("STEER_REQUIRES_RUNNING_SESSION"));
});

test("转向没被消费、运行就结束了：召回成等空闲的下一轮命令", async () => {
  const { router, session } = setup();
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const steered = await router.dispatch(cmd("s", "k1", { delivery: "steer" }));

  await session.finish(0);
  await until(() => session.prompts.length === 2);
  assert.deepEqual(contents(session), ["正文 k0", "正文 k1"]);
  const recalled = await read(router, steered.commandId);
  assert.equal(recalled.delivery, "next_turn");
  assert.equal(recalled.status, "running");
  assert.deepEqual(await eventTypes(router, "s", steered.commandId), [
    "command_accepted",
    "command_dispatching",
    "command_delivered",
    "command_queued",
    "command_dispatching",
    "command_running",
    "run_started",
  ]);

  await session.finish(1);
  await router.whenIdle();
  assert.equal((await read(router, steered.commandId)).status, "completed");
});

test("所附着的运行被取消：转向按取消处理，不召回", async () => {
  const { router, session } = setup();
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const steered = await router.dispatch(cmd("s", "k1", { delivery: "steer" }));

  assert.equal((await router.cancel("s")).status, "cancelled");
  await router.whenIdle();
  assert.equal((await read(router, steered.commandId)).status, "cancelled");
  assert.equal(session.prompts.length, 1);
  assert.equal((await router.state("s")).queueLength, 0);
});

test("取消运行中的命令：先写终态再中止会话；迟到的落定不改写终态", async () => {
  const { router, session } = setup();
  const run = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  session.lateSettle = true;

  const receipt = await router.cancel("s", run.commandId);
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.runId, session.prompts[0]!.runId);
  assert.deepEqual(session.aborts, ["cancelled"]);
  const cancelled = await read(router, run.commandId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.errorCode, "CANCELLED");
  assert.equal((await router.state("s")).runtime, "idle");

  // 被中止的运行稍后才落定，而且报的是成功：终态仍是取消。
  await session.finish(0, { kind: "completed" });
  await router.whenIdle();
  assert.equal((await read(router, run.commandId)).status, "cancelled");
  const finished = (await router.readEvents("s")).filter((event) => event.type === "run_finished");
  assert.equal(finished.length, 1);
  assert.equal(finished[0]!.status, "cancelled");
});

test("取消整个会话：清空收件箱并中止当前运行", async () => {
  const { router, session } = setup();
  const run = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  await router.dispatch(cmd("s", "k1"));
  await router.dispatch(cmd("s", "k2"));

  const receipt = await router.cancel("s");
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.cancelledQueued, 2);
  assert.equal(receipt.runId, session.prompts[0]!.runId);
  const after = await router.state("s");
  assert.equal(after.runtime, "idle");
  assert.equal(after.queueLength, 0);

  await router.whenIdle();
  assert.equal(session.prompts.length, 1);
  assert.equal((await read(router, run.commandId)).status, "cancelled");
  assert.equal((await router.cancel("s")).status, "idle");
});

test("取消排队中的一条命令：它不再被执行，其余照常", async () => {
  const { router, session } = setup();
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const second = await router.dispatch(cmd("s", "k1"));
  await router.dispatch(cmd("s", "k2"));

  const receipt = await router.cancel("s", second.commandId);
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.cancelledQueued, 1);
  assert.equal((await router.state("s")).queueLength, 1);

  await session.finish(0);
  await until(() => session.prompts.length === 2);
  await session.finish(1);
  await router.whenIdle();
  assert.deepEqual(contents(session), ["正文 k0", "正文 k2"]);
  assert.equal((await read(router, second.commandId)).status, "cancelled");
  // 再取消一次：它已经结束，报告空闲。
  assert.equal((await router.cancel("s", second.commandId)).status, "idle");
  await assert.rejects(router.cancel("s", "no-such-command"), hasCode("NOT_FOUND"));
});

test("过期的命令在出队时标记 expired，不执行", async () => {
  let now = 1_000;
  const { router, session } = setup({ now: () => now });
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const stale = await router.dispatch(cmd("s", "k1", { expiresAt: 1_500 }));
  await router.dispatch(cmd("s", "k2"));
  now = 2_000;

  await session.finish(0);
  await until(() => session.prompts.length === 2);
  await session.finish(1);
  await router.whenIdle();
  assert.deepEqual(contents(session), ["正文 k0", "正文 k2"]);
  const record = await read(router, stale.commandId);
  assert.equal(record.status, "expired");
  assert.equal(record.errorCode, "EXPIRED");
});

test("事件先落盘再分发，游标连续递增，可以按游标补发", async () => {
  const { router, session } = setup();
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  await session.finish(0);
  await router.whenIdle();

  const events = await router.readEvents("s");
  assert.deepEqual(events.map((event) => event.cursor), events.map((_, index) => index + 1));
  assert.deepEqual(
    events.map((event) => event.type),
    ["command_accepted", "command_queued", "command_dispatching", "command_running", "run_started", "command_completed", "run_finished"],
  );
  assert.equal(events[0]!.preview, "正文 k0");

  const replayed: number[] = [];
  assert.equal(await router.events().replay("s", 4, (event) => void replayed.push(event.cursor)), events.length - 4);
  assert.deepEqual(replayed, events.slice(4).map((event) => event.cursor));

  const live: string[] = [];
  const unsubscribe = router.events().subscribe("s", (event) => void live.push(event.type));
  await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 2);
  assert.deepEqual(live, ["command_accepted", "command_queued", "command_dispatching", "command_running", "run_started"]);
  unsubscribe();
  assert.equal(router.events().listenerCount("s"), 0);
  await session.finish(1);
  await router.whenIdle();
});

test("条件写入：记录被别处改写后以存储为准，不产生第二次迁移", async () => {
  const { router, session, store } = setup();
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const second = await router.dispatch(cmd("s", "k1"));

  // 另一个写入方抢先取消了它；路由的内存里它还是排队中。
  const stored = await read(router, second.commandId);
  await store.appendStatus(second.commandId, { status: "cancelled", expectedRevision: stored.revision, event: { timestamp: 0 } });

  const receipt = await router.cancel("s", second.commandId);
  assert.equal(receipt.status, "cancelled");
  const cancellations = (await router.readEvents("s")).filter((event) => event.commandId === second.commandId && event.type === "command_cancelled");
  assert.equal(cancellations.length, 1);
  assert.equal((await read(router, second.commandId)).revision, stored.revision + 1);

  await session.finish(0);
  await router.whenIdle();
  assert.equal(session.prompts.length, 1);
});

test("无效输入在写账本之前被拒绝", async () => {
  const store = new MemoryCommandStore();
  const { router } = setup({ store, limits: { maxTextBytes: 32 } });
  const bad = (patch: Partial<CommandInput>): CommandInput => ({ ...cmd("s", "k"), ...patch });
  const invalid: CommandInput[] = [
    bad({ sessionId: " " }),
    bad({ idempotencyKey: "" }),
    bad({ idempotencyKey: "x".repeat(257) }),
    bad({ content: "这是一段超过三十二个字节的正文，用来验证长度上限" }),
    bad({ delivery: "now" as CommandInput["delivery"] }),
    bad({ source: "robot" as CommandInput["source"] }),
    bad({ expiresAt: -1 }),
    bad({ subject: { subjectId: "", tenantId: "t1", roles: [] } }),
    bad({ subject: { subjectId: "u1", tenantId: "t1", roles: [1] as unknown as string[] } }),
  ];
  for (const input of invalid) await assert.rejects(router.dispatch(input), hasCode("INVALID_INPUT"));
  assert.equal(store.snapshot().length, 0);
  assert.equal((await router.readEvents("s")).length, 0);
});

test("监听方抛错不影响账本，也不影响其它监听方", async () => {
  const errors: unknown[] = [];
  const seen: string[] = [];
  const { router, session } = setup({ events: { onError: (error) => void errors.push(error) } });
  router.events().subscribe("s", () => {
    throw new Error("监听方出错");
  });
  router.events().subscribe("s", (event) => void seen.push(event.type));

  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  assert.ok(seen.includes("command_accepted"));
  assert.equal(errors.length, seen.length);
  assert.equal((await router.state("s")).runtime, "running");
  await session.finish(0);
  await router.whenIdle();
});

test("会话不存在：提交被拒绝且不写账本；运行之间被删除：排队的命令标记失败", async () => {
  const store = new MemoryCommandStore();
  let deleted = false;
  const { router, session } = setup({
    store,
    aroundResolve: async (sessionId, next) => {
      if (deleted) throw new CommandError("SESSION_NOT_FOUND", `会话 ${sessionId} 已删除`);
      return next();
    },
  });
  await assert.rejects(router.dispatch(cmd("ghost", "k0")), hasCode("SESSION_NOT_FOUND"));
  assert.equal(store.snapshot().length, 0);

  const first = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const second = await router.dispatch(cmd("s", "k1"));
  deleted = true;
  await session.finish(0);
  await router.whenIdle();
  assert.equal((await read(router, first.commandId)).status, "completed");
  assert.equal((await read(router, second.commandId)).status, "failed");
  assert.equal((await read(router, second.commandId)).errorCode, "SESSION_UNAVAILABLE");
  assert.equal((await router.state("s")).queueLength, 0);
});

test("会话暂时起不来：排队的命令留在队首，恢复后再执行", async () => {
  let outage: Error | undefined;
  const { router, session } = setup({
    aroundResolve: async (_sessionId, next) => {
      if (outage) throw outage;
      return next();
    },
  });
  await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  const second = await router.dispatch(cmd("s", "k1"));

  outage = new Error("数据库连接超时");
  await session.finish(0);
  await tick();
  await tick();
  assert.equal(session.prompts.length, 1);
  assert.equal((await read(router, second.commandId)).status, "queued");
  const stuck = await router.state("s");
  assert.equal(stuck.queueLength, 1);
  assert.equal(stuck.lastErrorCode, "SESSION_UNAVAILABLE");

  outage = undefined;
  void router.drain("s").catch(() => undefined);
  await until(() => session.prompts.length === 2);
  assert.equal((await router.state("s")).lastErrorCode, undefined);
  await session.finish(1);
  await router.whenIdle();
});

test("平台没有租户概念：主体不带租户也可以；委托凭据在运行开始时解析，只进运行作用域", async () => {
  const cookie = "SSOSESSION=a-value-that-must-not-leak";
  const store = new MemoryCommandStore();
  const resolved: string[] = [];
  const { router, session } = setup({
    store,
    delegation: (command) => {
      resolved.push(command.commandId);
      return { cookie };
    },
  });
  const receipt = await router.dispatch({ sessionId: "s", idempotencyKey: "k1", content: "查一下", subject: { subjectId: "u1", roles: ["analyst"] } });
  await until(() => session.prompts.length === 1);

  assert.deepEqual(resolved, [receipt.commandId], "凭据在运行开始时按命令解析");
  assert.equal(session.scopes[0]?.delegation?.cookie, cookie);
  assert.equal(session.scopes[0]?.tenantId, undefined);
  assert.equal(JSON.stringify(store.snapshot()).includes(cookie), false, "凭据不进账本");
  assert.equal(JSON.stringify(await router.readEvents("s")).includes(cookie), false, "凭据不进事件");
  await session.finish(0);
  await router.whenIdle();
});

test("运行以失败或预算耗尽结束时，命令带上错误码", async () => {
  const { router, session } = setup();
  const first = await router.dispatch(cmd("s", "k0"));
  await until(() => session.prompts.length === 1);
  await session.finish(0, { kind: "failed", errorCode: "MODEL_ERROR", errorMessage: "模型网关返回 502" });
  await router.whenIdle();

  const second = await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 2);
  await session.finish(1, { kind: "budget_exhausted" });
  await router.whenIdle();

  const failed = await read(router, first.commandId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.errorCode, "MODEL_ERROR");
  assert.equal(failed.errorMessage, "模型网关返回 502");
  const exhausted = await read(router, second.commandId);
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.errorCode, "BUDGET_EXHAUSTED");
});
