/**
 * 真调度器：到点触发、替换与取消、租约、对账、晚点与长等待。时钟与定时器都是假的，时刻全部确定。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { createCompiler } from "../src/adapters/compiler.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { serviceDetail } from "../src/adapters/console/services.ts";
import { OWNER } from "../src/adapters/console/seed.ts";
import { cronText } from "../src/adapters/console/views.ts";
import { nextFire, parseCron } from "../src/protocol/cron.ts";
import { createCronScheduler } from "../src/adapters/cron-scheduler.ts";
import type { FireResult } from "../src/adapters/cron-scheduler.ts";
import { DEMO_ENV, DEMO_OWNER, createDemoToolPorts } from "../src/adapters/demo.ts";
import { createFakeRuntimePorts, createMemoryScheduleLease } from "../src/platform/local/memory-ports.ts";
import type { NullScheduler } from "../src/platform/local/memory-ports.ts";
import { createRecorder } from "../src/monitor/recorder.ts";
import type { ScheduledJob, ScheduleLease, SchedulerPort } from "../src/platform/ports.ts";
import { createRuntime } from "../src/adapters/runtime.ts";
import type { Runtime } from "../src/adapters/runtime.ts";
import { createMemoryRegistryStore } from "../src/registry/store.ts";
import type { RegistryStore } from "../src/registry/types.ts";

interface Pending {
  id: number;
  at: number;
  run: () => void;
}

/** 假时钟加假定时器：advance 把时间拨过去，到点的定时器按时刻依次执行。 */
function fakeClock(start: string) {
  let current = Date.parse(start);
  const pending: Pending[] = [];
  let sequence = 0;
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    now: (): number => current,
    timers: {
      set: (run: () => void, ms: number): unknown => {
        const id = (sequence += 1);
        pending.push({ id, at: current + Math.max(0, ms), run });
        return id;
      },
      clear: (handle: unknown): void => {
        const index = pending.findIndex((item) => item.id === handle);
        if (index >= 0) pending.splice(index, 1);
      },
    },
    /** 还在等的定时器本体：个别用例要拿出来延迟执行。 */
    items: pending,
    /** 还在等的定时器，按剩余时间排好。 */
    waits: (): number[] => pending.map((item) => item.at - current).sort((a, b) => a - b),
    async advance(ms: number): Promise<void> {
      const target = current + ms;
      for (;;) {
        const next = pending.filter((item) => item.at <= target).sort((a, b) => a.at - b.at)[0];
        if (next === undefined) break;
        current = next.at;
        pending.splice(pending.indexOf(next), 1);
        next.run();
        await tick();
        await tick();
      }
      current = target;
      await tick();
    },
  };
}

const job = (id: string, cron: string, fired: string[], tz = "UTC"): ScheduledJob => ({ id, cron, tz, fire: () => void fired.push(id) });
const MINUTE = 60_000;

describe("调度器：到点触发", () => {
  test("按 cron 与时区算下一次，到点触发后排下一次；时刻是计划的那个时刻", async () => {
    const clock = fakeClock("2026-12-27T00:00:10.000Z");
    const fired: string[] = [];
    const results: FireResult[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers, onFire: (result) => void results.push(result) });
    scheduler.schedule(job("a", "*/5 * * * *", fired));
    assert.deepEqual(fired, [], "没 start 之前不上定时器");
    await scheduler.start();
    assert.deepEqual(scheduler.nextFires(), new Map([["a", Date.parse("2026-12-27T00:05:00.000Z")]]));
    assert.deepEqual(clock.waits(), [290_000], "没有对账来源时不轮询，只有这一个定时器");
    await clock.advance(4 * MINUTE + 49_999);
    assert.deepEqual(fired, []);
    await clock.advance(1000);
    assert.deepEqual(fired, ["a"]);
    assert.equal(results[0]?.at, Date.parse("2026-12-27T00:05:00.000Z"));
    assert.equal(results[0]?.outcome, "fired");
    assert.equal(results[0]?.firedAt, Date.parse("2026-12-27T00:05:00.000Z"));
    assert.equal(scheduler.nextFires().get("a"), Date.parse("2026-12-27T00:10:00.000Z"));
  });

  test("时区：同一个表达式按上海时间触发", async () => {
    const clock = fakeClock("2026-12-26T23:30:00.000Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("daily", "0 8 * * *", fired, "Asia/Shanghai"));
    await scheduler.start();
    assert.equal(scheduler.nextFires().get("daily"), Date.parse("2026-12-27T00:00:00.000Z"), "上海 08:00 是 00:00Z");
    await clock.advance(30 * MINUTE);
    assert.deepEqual(fired, ["daily"]);
  });

  test("六段表达式按秒触发", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.500Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("sec", "*/20 * * * * *", fired));
    await scheduler.start();
    assert.equal(scheduler.nextFires().get("sec"), Date.parse("2026-12-27T00:00:20.000Z"));
    await clock.advance(19_499);
    assert.deepEqual(fired, []);
    await clock.advance(1);
    assert.deepEqual(fired, ["sec"]);
  });

  test("同一个任务号再登记就是替换：旧定时器作废，按新表达式等", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("a", "* * * * *", fired));
    await scheduler.start();
    scheduler.schedule(job("a", "0 8 * * *", fired));
    assert.equal(scheduler.nextFires().get("a"), Date.parse("2026-12-27T08:00:00.000Z"));
    await clock.advance(3 * MINUTE);
    assert.deepEqual(fired, [], "按旧表达式本该每分钟触发一次");
  });

  test("cancel 之后不再触发；stop 之后到点不触发，start 再从现在算起", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("a", "* * * * *", fired));
    scheduler.schedule(job("b", "* * * * *", fired));
    await scheduler.start();
    scheduler.cancel("a");
    scheduler.stop();
    assert.equal(scheduler.isRunning(), false);
    assert.deepEqual(scheduler.nextFires(), new Map());
    assert.deepEqual(scheduler.list(), ["b"], "stop 不清登记");
    await clock.advance(10 * MINUTE);
    assert.deepEqual(fired, []);
    await scheduler.start();
    assert.equal(scheduler.nextFires().get("b"), Date.parse("2026-12-27T00:11:00.000Z"), "错过的不补");
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["b"]);
  });

  test("表达式或时区写错了：登记下来但不上定时器，原因可以查到", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("bad", "99 * * * *", fired));
    scheduler.schedule(job("zone", "0 8 * * *", fired, "Mars/Olympus"));
    scheduler.schedule(job("never", "0 0 31 2 *", fired));
    await scheduler.start();
    assert.match(scheduler.invalid().get("bad") ?? "", /第 1 段/);
    assert.match(scheduler.invalid().get("zone") ?? "", /时区/);
    assert.match(scheduler.invalid().get("never") ?? "", /往后五年都没有/);
    assert.deepEqual(clock.waits(), [], "没有一个定时器在等");
    assert.deepEqual(scheduler.nextFires(), new Map());
  });

  test("晚点：定时器醒来时已经比计划时刻晚了很久，这一次跳过并报 late", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const results: FireResult[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers, onFire: (result) => void results.push(result), maxLateMs: 60_000 });
    scheduler.schedule(job("a", "* * * * *", fired));
    await scheduler.start();
    // 模拟事件循环被卡住：直接调用那个应该在 00:01 醒的回调，但把时钟拨到 00:03
    const timer = clock.items.find((item) => item.at === Date.parse("2026-12-27T00:01:00.000Z"));
    assert.ok(timer !== undefined);
    clock.timers.clear(timer.id);
    await clock.advance(3 * MINUTE);
    timer.run();
    await clock.advance(0);
    assert.deepEqual(fired, []);
    assert.deepEqual(results.map((r) => [r.outcome, r.at]), [["late", Date.parse("2026-12-27T00:01:00.000Z")]]);
    assert.equal(scheduler.nextFires().get("a"), Date.parse("2026-12-27T00:04:00.000Z"), "之后照常排下一次");
  });

  test("下一次在 24.8 天之后：先等一段再续，仍然准时触发", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers });
    scheduler.schedule(job("march", "0 0 1 3 *", fired));
    await scheduler.start();
    assert.equal(scheduler.nextFires().get("march"), Date.parse("2027-03-01T00:00:00.000Z"));
    const max = 2 ** 31 - 1;
    assert.deepEqual(clock.waits(), [max], "第一段就是定时器的上限");
    await clock.advance(max);
    assert.deepEqual(fired, []);
    assert.equal(scheduler.nextFires().get("march"), Date.parse("2027-03-01T00:00:00.000Z"), "续等期间下一次的时刻不变");
    assert.deepEqual(clock.waits(), [max], "还早，再续一段（还是上限）");
    await clock.advance(max);
    assert.deepEqual(fired, []);
    const rest = Date.parse("2027-03-01T00:00:00.000Z") - Date.parse("2026-12-27T00:00:00.000Z") - 2 * max;
    assert.ok(rest > 0 && rest < max);
    assert.deepEqual(clock.waits(), [rest], "最后一段是剩下的时间");
    await clock.advance(rest);
    assert.deepEqual(fired, ["march"]);
    assert.equal(scheduler.nextFires().get("march"), Date.parse("2028-03-01T00:00:00.000Z"));
  });

  test("任务的 fire 抛错：记为 failed，之后照常排下一次", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const results: FireResult[] = [];
    const scheduler = createCronScheduler({ now: clock.now, timers: clock.timers, onFire: (result) => void results.push(result) });
    scheduler.schedule({ id: "boom", cron: "* * * * *", tz: "UTC", fire: () => { throw new Error("任务炸了"); } });
    await scheduler.start();
    await clock.advance(MINUTE);
    assert.deepEqual(results.map((r) => [r.outcome, r.error]), [["failed", "任务炸了"]]);
    assert.equal(scheduler.nextFires().get("boom"), Date.parse("2026-12-27T00:02:00.000Z"));
  });
});

describe("调度器：多节点", () => {
  const both = async (start: string): Promise<{ clock: ReturnType<typeof fakeClock>; fired: string[]; results: FireResult[]; a: ReturnType<typeof createCronScheduler>; b: ReturnType<typeof createCronScheduler> }> => {
    const clock = fakeClock(start);
    const lease = createMemoryScheduleLease(clock.now);
    const fired: string[] = [];
    const results: FireResult[] = [];
    const build = (name: string) =>
      createCronScheduler({ lease, holder: name, now: clock.now, timers: clock.timers, onFire: (result) => void results.push({ ...result, jobId: `${name}:${result.jobId}` }) });
    const a = build("a");
    const b = build("b");
    a.schedule(job("x", "* * * * *", fired));
    b.schedule(job("x", "* * * * *", fired));
    await a.start();
    await b.start();
    return { clock, fired, results, a, b };
  };

  test("共用租约：同一次触发只有一个节点执行，另一个记为 taken", async () => {
    const { clock, fired, results } = await both("2026-12-27T00:00:20.000Z");
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["x"]);
    assert.deepEqual(results.map((r) => r.jobId).sort(), ["a:x", "b:x"]);
    assert.equal(results.filter((r) => r.outcome === "fired").length, 1);
    assert.equal(results.filter((r) => r.outcome === "taken").length, 1);
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["x", "x"], "下一次照常，还是只有一次");
  });

  test("不共用租约（两台各自独立的机器）：各触发各的", async () => {
    const clock = fakeClock("2026-12-27T00:00:20.000Z");
    const fired: string[] = [];
    const a = createCronScheduler({ now: clock.now, timers: clock.timers });
    const b = createCronScheduler({ lease: createMemoryScheduleLease(clock.now), now: clock.now, timers: clock.timers });
    a.schedule(job("x", "* * * * *", fired));
    b.schedule(job("x", "* * * * *", fired));
    await a.start();
    await b.start();
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["x", "x"]);
  });

  test("租约端口出错：这一次不触发，记为 failed，之后照常", async () => {
    const clock = fakeClock("2026-12-27T00:00:20.000Z");
    const fired: string[] = [];
    const results: FireResult[] = [];
    let broken = true;
    const lease: ScheduleLease = { acquire: async () => { if (broken) throw new Error("库连不上"); return true; } };
    const scheduler = createCronScheduler({ lease, now: clock.now, timers: clock.timers, onFire: (result) => void results.push(result) });
    scheduler.schedule(job("x", "* * * * *", fired));
    await scheduler.start();
    await clock.advance(MINUTE);
    assert.deepEqual(fired, []);
    assert.deepEqual(results.map((r) => [r.outcome, r.error]), [["failed", "库连不上"]]);
    broken = false;
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["x"]);
  });

  test("对账：start 时对一次，之后每隔 pollMs 对一次；对账抛错不影响已在计时的任务", async () => {
    const clock = fakeClock("2026-12-27T00:00:00.000Z");
    const fired: string[] = [];
    const results: FireResult[] = [];
    let polls = 0;
    let fail = true;
    const scheduler = createCronScheduler({
      now: clock.now,
      timers: clock.timers,
      pollMs: 30_000,
      onFire: (result) => void results.push(result),
      reconcile: async () => {
        polls += 1;
        if (fail) throw new Error("库连不上");
        scheduler.schedule(job("late", "* * * * *", fired));
      },
    });
    scheduler.schedule(job("a", "* * * * *", fired));
    await scheduler.start();
    assert.equal(polls, 1);
    assert.equal(results[0]?.outcome, "failed");
    assert.match(results[0]?.error ?? "", /对账失败/);
    await clock.advance(MINUTE);
    assert.deepEqual(fired, ["a"], "对账失败不影响已经在等的任务");
    fail = false;
    await clock.advance(MINUTE);
    assert.ok(polls >= 3, `polls=${polls}`);
    assert.ok(scheduler.list().includes("late"), "对账时登记的任务进了调度器");
  });
});

describe("运行期：定时任务对账与到点运行", () => {
  const compiler = createCompiler(DEMO_ENV);
  const source = readFileSync(new URL("fixtures/protocols/01-json-api.dsp.xml", import.meta.url), "utf8");
  const XML_MINUTE = source.replace(/<expose>[\s\S]*<\/expose>/, `<expose><schedule cron="* * * * *" tz="UTC"/></expose>`);

  /** 一个节点：共用注册表存储，其余端口各有一份。scheduler 不给就是这个节点不跑定时（只登记）。 */
  function node(clock: ReturnType<typeof fakeClock>, store: RegistryStore, scheduler?: SchedulerPort): { runtime: Runtime; ports: ReturnType<typeof createFakeRuntimePorts> } {
    const ports = createFakeRuntimePorts();
    const runtime = createRuntime({
      ports: {
        registryStore: store,
        monitorStore: ports.monitorStore,
        cache: ports.cache,
        rateLimiter: ports.rateLimiter,
        auth: ports.authenticator,
        artifacts: ports.artifacts,
        jobStore: ports.jobStore,
        scheduler: scheduler ?? ports.scheduler,
        recorder: createRecorder({ store: ports.monitorStore, now: () => new Date(clock.now()) }),
        tools: createDemoToolPorts(),
      },
      compiler,
      policy: { anonymousAllowed: false },
      now: () => new Date(clock.now()),
    });
    return { runtime, ports };
  }

  test("节点 A 激活、节点 B 对账后登记并在到点运行；A 禁用后 B 撤掉任务", async () => {
    const clock = fakeClock("2026-12-27T00:00:10.000Z");
    const store = createMemoryRegistryStore();
    const a = node(clock, store);
    let b: Runtime | undefined;
    const schedulerB = createCronScheduler({ now: clock.now, timers: clock.timers, pollMs: 5000, reconcile: () => b!.syncSchedule() });
    b = node(clock, store, schedulerB).runtime;
    await schedulerB.start();
    assert.deepEqual(schedulerB.list(), []);

    const saved = await a.runtime.save({ xml: XML_MINUTE, actor: DEMO_OWNER });
    assert.equal(saved.issues.length, 0);
    await a.runtime.activate(saved.serviceId, saved.version, DEMO_OWNER);
    assert.deepEqual((a.ports.scheduler as NullScheduler).jobIds(), [`${saved.serviceId}@1#0`], "A 自己的调度器（不触发的那种）登记了任务");
    assert.deepEqual(schedulerB.list(), [], "B 还不知道");

    await clock.advance(5000);
    assert.deepEqual(schedulerB.list(), [`${saved.serviceId}@1#0`], "对账后 B 登记了任务");
    assert.equal(schedulerB.nextFires().get(`${saved.serviceId}@1#0`), Date.parse("2026-12-27T00:01:00.000Z"));
    await clock.advance(50_000);
    const calls = await b.calls();
    assert.equal(calls.filter((record) => record.trigger === "schedule").length, 1, "到点 B 运行了一次，写了一条定时触发的调用记录");
    assert.equal(calls[0]?.status, "ok");
    await clock.advance(MINUTE);
    assert.equal((await b.calls()).filter((record) => record.trigger === "schedule").length, 2, "每分钟一次");

    await a.runtime.disable(saved.serviceId, DEMO_OWNER);
    await clock.advance(5000);
    assert.deepEqual(schedulerB.list(), [], "对账后 B 撤掉了任务");
    await clock.advance(5 * MINUTE);
    assert.equal((await b.calls()).filter((record) => record.trigger === "schedule").length, 2, "禁用之后不再触发");
  });

  test("两个节点都跑真调度器并共用租约：同一次触发只运行一次", async () => {
    const clock = fakeClock("2026-12-27T00:00:10.000Z");
    const store = createMemoryRegistryStore();
    const lease = createMemoryScheduleLease(clock.now);
    const results: FireResult[] = [];
    let a: Runtime | undefined;
    let b: Runtime | undefined;
    const build = (name: string, ref: () => Runtime | undefined) =>
      createCronScheduler({ lease, holder: name, now: clock.now, timers: clock.timers, pollMs: 5000, onFire: (result) => void results.push({ ...result, jobId: `${name}:${result.jobId}` }), reconcile: () => ref()!.syncSchedule() });
    const schedulerA = build("a", () => a);
    const schedulerB = build("b", () => b);
    const nodeA = node(clock, store, schedulerA);
    a = nodeA.runtime;
    b = node(clock, store, schedulerB).runtime;
    await schedulerA.start();
    await schedulerB.start();

    const saved = await a.save({ xml: XML_MINUTE, actor: DEMO_OWNER });
    await a.activate(saved.serviceId, saved.version, DEMO_OWNER);
    await clock.advance(5000);
    assert.equal(schedulerA.list().length + schedulerB.list().length, 2, "两个节点各登记了一次");
    await clock.advance(50_000);
    await clock.advance(2 * MINUTE);
    assert.equal(results.filter((r) => r.outcome === "fired").length, 3, "三次到点各只执行一次");
    assert.equal(results.filter((r) => r.outcome === "taken").length, 3);
    const total = [...(await a.calls()), ...(await b.calls())].filter((record) => record.trigger === "schedule").length;
    assert.equal(total, 3);
  });
});

describe("控制台：装了真调度器", () => {
  test("启动时把已有服务的定时任务登记上；详情里给出下一次触发的时刻", async () => {
    const state = await createConsoleState({ history: false, timing: { pollMs: 3_600_000 } });
    try {
      const scheduler = state.scheduler;
      assert.ok(scheduler !== undefined);
      // 种演示数据时激活的服务已经把任务登记进来了；启动之前只登记不计时（startConsole 才启动）
      assert.equal(scheduler.isRunning(), false);
      assert.deepEqual(scheduler.nextFires(), new Map());
      await scheduler.start();
      assert.equal(scheduler.isRunning(), true);
      // 演示数据里只有「各大区销售简报」带定时触发（每天八点，上海时间）
      assert.deepEqual(scheduler.list(), ["sales.region.brief@1#0"]);
      const detail = await serviceDetail(state, OWNER, "sales.region.brief");
      assert.ok(detail !== undefined);
      const schedule = detail.expose.find((expose) => expose.kind === "schedule");
      assert.ok(schedule?.next !== undefined);
      const expected = nextFire(parseCron("0 8 * * *"), Date.now(), "Asia/Shanghai");
      assert.ok(expected !== undefined && Math.abs(Date.parse(schedule.next) - expected) < 2000);
      assert.equal(schedule.nextProblem, undefined);
      // 没有定时触发的服务不带下一次
      const summary = await serviceDetail(state, OWNER, "sales.region.summary");
      assert.equal(summary?.expose.some((expose) => expose.next !== undefined), false);
    } finally {
      state.scheduler?.stop();
    }
  });

  test("定时表达式的一句话说明", () => {
    assert.equal(cronText("0 8 * * *"), "每天 08:00");
    assert.equal(cronText("30 7 * * 1-5"), "每个工作日 07:30");
    assert.equal(cronText("0 9 * * 1"), "每周一 09:00");
    assert.equal(cronText("0 12 1,15 * *"), "每月 1、15 日 12:00");
    assert.equal(cronText("*/5 * * * *"), "每 5 分钟");
    assert.equal(cronText("* * * * *"), "每分钟");
    assert.equal(cronText("*/20 * * * * *"), "每 20 秒");
    assert.equal(cronText("15 0 8 * * *"), "每天 08:00:15");
    assert.equal(cronText("30 * * * *"), "每小时第 30 分");
    assert.equal(cronText("0 0 1 * mon"), "每月 1 日与每周一 00:00");
    assert.equal(cronText("0 0 * 3,9 *"), "每天（3、9 月） 00:00");
    assert.equal(cronText("0 8,18 * * *"), "0 8,18 * * *", "少见的写法原样显示表达式");
    assert.equal(cronText("30 * * * * *"), "每分钟第 30 秒");
  });
});
