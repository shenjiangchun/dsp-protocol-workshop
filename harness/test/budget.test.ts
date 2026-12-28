// 运行预算：一次运行最多跑多少轮、用多少 token、跑多久。用假会话模拟每次模型调用的开始与结束，
// 覆盖三种超限与“刚好没超”，以及三处来源（平台硬上限、会话缺省、命令覆盖）取最严。
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import type { BudgetVerdict, CommandInput, RunBudget } from "../src/command/types.ts";
import { projectSession } from "../src/read/snapshot.ts";
import type { CommandRouter } from "../src/router.ts";
import { BUDGET_ERROR_CODES, BudgetGuard, budgetMessage, resolveBudget } from "../src/run/budget.ts";
import type { FakeSession } from "./fake-session.ts";
import { cmd, eventTypes, hasCode, read, setup, until } from "./helpers.ts";

/** 假会话里当前这次运行上报一次进度：一次模型调用开始，或者结束（带用量）。 */
function report(session: FakeSession, turn: { phase: "start" } | { phase: "end"; usage: { input: number; output: number } }): void {
  const onTurn = session.prompts.at(-1)?.onTurn;
  if (!onTurn) throw new Error("路由没有把 onTurn 交给会话");
  onTurn(turn);
}

/** 跑完一次调用：开始、结束。 */
function call(session: FakeSession, input = 100, output = 50): void {
  report(session, { phase: "start" });
  report(session, { phase: "end", usage: { input, output } });
}

/** 一条命令在给定的来源下跑，模拟若干次模型调用；返回落定后的记录与事件类型。 */
async function exhausted(options: {
  budgetLimits?: RunBudget;
  sessionBudget?: (sessionId: string) => RunBudget | undefined;
  input?: Partial<CommandInput>;
  now?: () => number;
  run: (h: { router: CommandRouter; session: FakeSession }) => void | Promise<void>;
}): Promise<{ verdict: BudgetVerdict; errorCode: string; errorMessage: string | undefined; events: string[] }> {
  const { router, session } = setup({ budgetLimits: options.budgetLimits, sessionBudget: options.sessionBudget, now: options.now });
  const receipt = await router.dispatch(cmd("s", "k1", options.input));
  await until(() => session.prompts.length === 1);
  await options.run({ router, session });
  await router.whenIdle();
  const record = await read(router, receipt.commandId);
  const events = await router.readEvents("s");
  const event = events.find((item) => item.type === "run_budget_exhausted");
  assert.ok(event?.budget, "事件流里应有 run_budget_exhausted 事件，并带上是哪一项预算");
  assert.equal(event.errorCode, BUDGET_ERROR_CODES[event.budget.kind]);
  return { verdict: event.budget, errorCode: record.errorCode ?? "", errorMessage: record.errorMessage, events: await eventTypes(router, "s", receipt.commandId) };
}

test("轮次预算：最多 N 次模型调用，第 N+1 次开始前被拦下，运行记成失败", async () => {
  const { verdict, errorCode, errorMessage, events } = await exhausted({
    sessionBudget: () => ({ maxTurns: 2 }),
    run: ({ session }) => {
      call(session);
      call(session);
      // 第三次调用要开始：这一次不被允许。
      report(session, { phase: "start" });
    },
  });
  assert.deepEqual(verdict, { kind: "turns", limit: 2, used: 2 });
  assert.equal(errorCode, "BUDGET_TURNS_EXHAUSTED");
  assert.equal(errorMessage, budgetMessage(verdict));
  assert.deepEqual(events, ["command_accepted", "command_queued", "command_dispatching", "command_running", "run_started", "run_budget_exhausted", "command_failed", "run_finished"]);
});

test("轮次预算：刚好 N 次调用就做完，不算超", async () => {
  const { router, session } = setup({ sessionBudget: () => ({ maxTurns: 2 }) });
  const receipt = await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 1);
  call(session);
  call(session);
  assert.equal((await read(router, receipt.commandId)).status, "running", "第二次调用还在预算之内");
  await session.finish(0);
  await router.whenIdle();
  const record = await read(router, receipt.commandId);
  assert.equal(record.status, "completed");
  assert.equal(record.errorCode, undefined);
  assert.deepEqual(await eventTypes(router, "s", receipt.commandId), ["command_accepted", "command_queued", "command_dispatching", "command_running", "run_started", "command_completed", "run_finished"]);
  assert.deepEqual(session.aborts, [], "没超预算就不会去中止会话");
});

test("词元预算：输入加输出超过上限，上一次调用结束时拦下", async () => {
  const { verdict, errorCode, errorMessage } = await exhausted({
    sessionBudget: () => ({ maxTokens: 1_000 }),
    run: ({ session }) => {
      call(session, 600, 0);
      call(session, 400, 100);
    },
  });
  assert.deepEqual(verdict, { kind: "tokens", limit: 1_000, used: 1_100 });
  assert.equal(errorCode, "BUDGET_TOKENS_EXHAUSTED");
  assert.equal(errorMessage, budgetMessage(verdict));
});

test("词元预算：刚好用满，不算超；只算输入加输出，缓存的算输入", async () => {
  const { router, session } = setup({ sessionBudget: () => ({ maxTokens: 1_000 }) });
  const receipt = await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 1);
  call(session, 600, 100);
  call(session, 250, 50);
  assert.equal((await read(router, receipt.commandId)).status, "running", "正好 1000");
  await session.finish(0);
  await router.whenIdle();
  assert.equal((await read(router, receipt.commandId)).status, "completed");
});

test("时长预算：过了上限，在下一次报告进度时发现；刚好到点不算超", async () => {
  const { verdict, errorCode } = await exhausted({
    sessionBudget: () => ({ maxDurationMs: 1_000 }),
    now: () => clock.now,
    run: ({ session }) => {
      call(session);
      clock.now += 1_001;
      call(session);
    },
  });
  assert.deepEqual(verdict, { kind: "time", limit: 1_000, used: 1_001 });
  assert.equal(errorCode, "BUDGET_TIME_EXHAUSTED");

  clock.now = 5_000;
  const { router, session } = setup({ sessionBudget: () => ({ maxDurationMs: 1_000 }), now: () => clock.now });
  const receipt = await router.dispatch(cmd("s", "k2"));
  await until(() => session.prompts.length === 1);
  call(session);
  clock.now += 1_000;
  call(session);
  assert.equal((await read(router, receipt.commandId)).status, "running", "正好 1000 毫秒");
  await session.finish(0);
  await router.whenIdle();
  assert.equal((await read(router, receipt.commandId)).status, "completed");
});

let clock = { now: 1_000 };

test("时长预算：模型调用卡住、不再有进度报告时，定时器到点也会停下运行", async () => {
  const { router, session } = setup({ sessionBudget: () => ({ maxDurationMs: 20 }) });
  const receipt = await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 1);
  // 什么都不报：只能靠定时器。
  await until(() => session.aborts.length === 1);
  await router.whenIdle();
  const record = await read(router, receipt.commandId);
  assert.equal(record.status, "failed");
  assert.equal(record.errorCode, "BUDGET_TIME_EXHAUSTED");
  assert.deepEqual(session.aborts, ["budget"]);
});

test("三处来源取最严：命令上的覆盖只能比会话缺省与平台硬上限更严", async () => {
  const cases: Array<{ limits?: RunBudget; session: RunBudget; input?: RunBudget; limit: number }> = [
    { session: { maxTurns: 6 }, input: { maxTurns: 3 }, limit: 3, limits: { maxTurns: 10 } },
    { session: { maxTurns: 6 }, input: { maxTurns: 20 }, limit: 6, limits: { maxTurns: 10 } },
    { session: { maxTurns: 20 }, input: { maxTurns: 30 }, limit: 10, limits: { maxTurns: 10 } },
    { session: { maxTurns: 20 }, input: { maxTurns: 15 }, limit: 10, limits: { maxTurns: 10 } },
    { session: {}, input: { maxTurns: 4 }, limit: 4 },
    { session: { maxTurns: 5 }, limit: 5 },
  ];
  for (const item of cases) {
    const { verdict } = await exhausted({
      budgetLimits: item.limits,
      sessionBudget: () => item.session,
      input: item.input ? { budget: item.input } : {},
      run: ({ session }) => {
        for (let index = 0; index < 40; index += 1) {
          call(session);
          if (!session.isRunning()) break;
        }
      },
    });
    assert.equal(verdict.limit, item.limit, JSON.stringify(item));
  }
  assert.deepEqual(resolveBudget({ maxTurns: 10, maxTokens: 5 }, { maxTurns: 3 }, undefined), { maxTurns: 3, maxTokens: 5 });
  assert.deepEqual(resolveBudget(undefined, undefined), {}, "三处都没给就不限");
});

test("命令上的预算进账本；无效的预算在写账本之前被拒绝", async () => {
  const store = new MemoryCommandStore();
  const invalidRouter = setup({ store }).router;
  for (const budget of [{ maxTurns: 0 }, { maxTokens: -1 }, { maxDurationMs: 1.5 }, { maxTurns: Number.NaN }]) {
    await assert.rejects(invalidRouter.dispatch(cmd("s", "k", { budget })), hasCode("INVALID_INPUT"));
  }
  assert.equal(store.snapshot().length, 0);
  // 不认识的字段丢掉，只留三项。
  const { router, session } = setup({ store });
  const receipt = await router.dispatch(cmd("s", "k1", { budget: { maxTurns: 4, maxTokens: 9_999, other: 1 } as RunBudget }));
  await until(() => session.prompts.length === 1);
  assert.deepEqual((await read(router, receipt.commandId)).budget, { maxTurns: 4, maxTokens: 9_999 });
  await session.finish(0);
  await router.whenIdle();
  assert.equal((await read(router, receipt.commandId)).status, "completed", "预算之内做完");
});

test("时长预算写进运行作用域的截止时间；没有时长预算就没有截止时间", async () => {
  let now = 7_000;
  const bounded = setup({ sessionBudget: () => ({ maxDurationMs: 500 }), now: () => now });
  await bounded.router.dispatch(cmd("s", "k1"));
  await until(() => bounded.session.prompts.length === 1);
  assert.equal(bounded.session.scopes[0]?.deadline, 7_500);
  await bounded.session.finish(0);
  await bounded.router.whenIdle();

  const free = setup({ sessionBudget: () => ({ maxTurns: 3 }), now: () => now });
  await free.router.dispatch(cmd("s", "k1"));
  await until(() => free.session.prompts.length === 1);
  assert.equal(free.session.scopes[0]?.deadline, undefined);
  await free.session.finish(0);
  await free.router.whenIdle();
});

test("读模型能看到这次运行为什么停：错误码区分是哪一项预算，投影里带着判定", async () => {
  const store = new MemoryCommandStore();
  const { router, session } = setup({ store, sessionBudget: () => ({ maxTokens: 300 }) });
  const receipt = await router.dispatch(cmd("s", "k1"));
  await until(() => session.prompts.length === 1);
  call(session, 250, 100);
  await router.whenIdle();
  const view = await projectSession(store, "s");
  const command = view.commands.find((item) => item.commandId === receipt.commandId);
  assert.equal(command?.status, "failed");
  assert.equal(command?.errorCode, "BUDGET_TOKENS_EXHAUSTED");
  assert.deepEqual(command?.budget, { kind: "tokens", limit: 300, used: 350 });
  assert.equal(view.lastErrorCode, "BUDGET_TOKENS_EXHAUSTED");
});

test("预算守卫：第一次判定之后不再改；上限是“最多”，等于上限不算超", () => {
  let now = 0;
  const guard = new BudgetGuard({ maxTurns: 1, maxTokens: 100, maxDurationMs: 10 }, () => now);
  assert.equal(guard.deadline(), 10);
  assert.equal(guard.report({ phase: "start" }), undefined);
  now = 10;
  assert.equal(guard.report({ phase: "end", usage: { input: 100, output: 0 } }), undefined, "刚好到点、刚好用满");
  assert.deepEqual(guard.usage, { turns: 1, inputTokens: 100, outputTokens: 0 });
  assert.deepEqual(guard.report({ phase: "start" }), { kind: "turns", limit: 1, used: 1 });
  now = 50;
  assert.equal(guard.checkTime()?.kind, "turns", "第一项判定了就不再改");
});
