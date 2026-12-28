// 多节点：两个路由共用一个账本，靠运行租约保证同一会话的命令不被两边同时执行。
// 账本与时钟共用：租约的到期靠拨时钟，不真的等；续租与重试的定时器是真实时间，间隔设得很短。
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import type { SessionRunInput } from "../src/session/session-like.ts";
import { FakeSession } from "./fake-session.ts";
import { cmd, read, setup, until, type Harness, type SetupOptions } from "./helpers.ts";

/** 跨两个节点的执行探针：记录同时在跑的运行数与执行顺序。 */
interface Probe {
  active: number;
  peak: number;
  order: string[];
}

class ProbedSession extends FakeSession {
  private readonly probe: Probe;
  constructor(probe: Probe) {
    super();
    this.probe = probe;
  }
  override prompt(input: SessionRunInput) {
    this.probe.active += 1;
    this.probe.peak = Math.max(this.probe.peak, this.probe.active);
    this.probe.order.push(input.content);
    return super.prompt(input).finally(() => {
      this.probe.active -= 1;
    });
  }
}

const TTL = 60_000;

/** 两个节点：a 与 b 各有自己的会话，共用账本与时钟。 */
function cluster(options: { a: string; b: string; ttlMs?: number; renewMs?: number }) {
  const clock = { now: 100_000 };
  const store = new MemoryCommandStore({ now: () => clock.now });
  const probe: Probe = { active: 0, peak: 0, order: [] };
  const lease = (holder: string): SetupOptions => ({
    store,
    sessions: { s: new ProbedSession(probe) },
    leases: { holder, ttlMs: options.ttlMs ?? TTL, renewMs: options.renewMs, retryMs: 5 },
    now: () => clock.now,
  });
  return { clock, store, probe, a: setup(lease(options.a)), b: setup(lease(options.b)) };
}

/** 让真实时间走一小会儿：给重试与续租的定时器机会跑几轮。 */
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function closeAll(...nodes: Harness[]): Promise<void> {
  for (const node of nodes) await node.router.releaseAll();
}

const cursorOf = async (node: Harness, sessionId: string, type: string, commandId: string): Promise<number> => {
  const event = (await node.router.readEvents(sessionId)).find((item) => item.type === type && item.commandId === commandId);
  assert.ok(event, `账本里应有 ${commandId} 的 ${type} 事件`);
  return event.cursor;
};

test("多节点：租约在别的节点手里时命令留给它，不插进去执行；另一个节点正在跑的运行不会被标成中断", async () => {
  const { clock, store, probe, a, b } = cluster({ a: "node-a", b: "node-b" });
  const first = await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);

  // 第二条命令到了 b：它拿不到租约，不能插进去执行；a 正在跑的那条也不能被它标成中断。
  const second = await b.router.dispatch(cmd("s", "k2"));
  await pause(40);
  assert.equal(b.session.prompts.length, 0, "租约在 a 手里：b 不执行");
  assert.equal((await read(b.router, second.commandId)).status, "queued", "命令留在收件箱里，等着");
  assert.equal((await read(b.router, first.commandId)).status, "running", "a 正在跑的运行保持原状");
  assert.deepEqual(await store.readRunLease("s"), { sessionId: "s", commandId: first.commandId, holder: "node-a", expiresAt: clock.now + TTL });
  assert.equal((await b.router.state("s")).queueLength, 1);

  // a 跑完第一条就不再接活：它交还租约之后不去收别的节点排进来的命令，第二条留给 b 的重试。
  a.router.close();
  await a.session.finish(0);
  await a.router.whenIdle();
  assert.equal((await read(a.router, first.commandId)).status, "completed");
  await until(() => b.session.prompts.length === 1);
  assert.equal(b.session.prompts[0]!.content, "正文 k2");
  assert.equal((await store.readRunLease("s"))?.holder, "node-b");
  await b.session.finish(0);
  await b.router.whenIdle();
  assert.equal((await read(b.router, second.commandId)).status, "completed");
  assert.equal(await store.readRunLease("s"), undefined, "跑完之后租约交还");
  assert.equal(probe.peak, 1, "任何时刻最多只有一个节点在跑这个会话");
  assert.deepEqual(probe.order, ["正文 k1", "正文 k2"]);
  assert.ok((await cursorOf(a, "s", "run_finished", first.commandId)) < (await cursorOf(a, "s", "run_started", second.commandId)), "第一条落定之后第二条才启动");
  await closeAll(a, b);
});

test("多节点：节点崩溃后租约到期，别的节点接手时先把运行中的命令标成中断，再执行后面的；中断的不重放", async () => {
  const { clock, probe, a, b } = cluster({ a: "node-a", b: "node-b", renewMs: 60_000 });
  await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);
  await a.session.finish(0);
  await a.router.whenIdle();
  // b 早就在这个会话上（加载过它）：崩溃之后的接手走的是“持租约对齐账本”那一步，不是首次加载。
  await b.router.restore("s");

  const crashed = await a.router.dispatch(cmd("s", "k2"));
  await until(() => a.session.prompts.length === 2);
  // a 崩溃：它的运行永远停在这里，没有人再续租。
  clock.now += TTL + 1;

  const next = await b.router.dispatch(cmd("s", "k3"));
  await until(() => b.session.prompts.length === 1);
  const lost = await read(b.router, crashed.commandId);
  assert.equal(lost.status, "interrupted", "接手的节点先把过期的那条标成中断");
  assert.equal(lost.errorCode, "RUN_INTERRUPTED");
  assert.match(lost.errorMessage ?? "", /租约到期后由本节点接手/);
  assert.equal((await read(b.router, next.commandId)).status, "running");
  assert.equal(b.session.prompts[0]!.content, "正文 k3", "执行的是后面的命令");
  assert.ok((await cursorOf(b, "s", "command_interrupted", crashed.commandId)) < (await cursorOf(b, "s", "command_running", next.commandId)), "先标中断，再启动后面的");

  await b.session.finish(0);
  await b.router.whenIdle();
  assert.deepEqual(probe.order, ["正文 k1", "正文 k2", "正文 k3"], "中断的 k2 不重放");
  assert.equal(a.session.prompts.length, 2);
  assert.equal((await read(a.router, crashed.commandId)).status, "interrupted", "崩溃的节点那边看到的也是中断");
  await closeAll(a, b);
});

test("多节点：租约到期没人接手，持有者自己续不上就把运行标成中断", async () => {
  const { clock, a, b } = cluster({ a: "node-a", b: "node-b", ttlMs: 1_000, renewMs: 5 });
  const running = await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);
  // 存储里租约的到期时刻过了（例如这个进程卡了很久）：下一次续租续不上。
  clock.now += 1_001;
  await until(() => a.session.aborts.length === 1);
  await a.router.whenIdle();
  const record = await read(a.router, running.commandId);
  assert.equal(record.status, "interrupted");
  assert.match(record.errorMessage ?? "", /租约丢失/);
  assert.deepEqual(a.session.aborts, ["cancelled"]);
  assert.equal(a.session.isRunning(), false, "运行被停掉了");
  await closeAll(a, b);
});

test("多节点：租约被别的节点接走后，原持有者续租失败就停手，不改写接手节点写下的终态", async () => {
  const { clock, a, b } = cluster({ a: "node-a", b: "node-b", ttlMs: 1_000, renewMs: 5 });
  await b.router.restore("s");
  const running = await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);
  // a 卡住，租约到期；b 先接手：把 k1 标成中断，接着执行 k2。
  clock.now += 1_001;
  const next = await b.router.dispatch(cmd("s", "k2"));
  await until(() => b.session.prompts.length === 1);
  const taken = await read(b.router, running.commandId);
  assert.equal(taken.status, "interrupted");
  assert.match(taken.errorMessage ?? "", /由本节点接手/);

  // a 醒过来续租：续不上，停手；它想写的那份中断被条件写入挡住，终态仍是 b 写的那一份。
  await until(() => a.session.aborts.length === 1);
  await a.session.finish(0, { kind: "completed" });
  await a.router.whenIdle();
  const after = await read(a.router, running.commandId);
  assert.equal(after.errorMessage, taken.errorMessage, "先写入的那份终态算数");
  assert.equal(after.revision, taken.revision);
  assert.equal((await read(b.router, next.commandId)).status, "running", "b 的运行不受影响");
  await b.session.finish(0);
  await b.router.whenIdle();
  await closeAll(a, b);
});

test("多节点：同一个节点标识重启，重启前运行中的命令立刻标成中断，不用等租约到期；别的标识则要等到期", async () => {
  const { clock, store, a } = cluster({ a: "node-1", b: "node-2", renewMs: 60_000 });
  const running = await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);
  const queued = await a.router.dispatch(cmd("s", "k2"));
  assert.equal((await read(a.router, queued.commandId)).status, "queued");

  // 另一个标识的节点先读到这个会话：租约还没到期，它认为那个运行还活着，不动它。
  const elsewhere = setup({ store, sessions: { s: new FakeSession() }, leases: { holder: "node-2", ttlMs: TTL, renewMs: 60_000 }, now: () => clock.now });
  await elsewhere.router.restore("s");
  assert.equal((await read(elsewhere.router, running.commandId)).status, "running");
  assert.equal((await read(elsewhere.router, queued.commandId)).status, "queued");
  assert.equal(elsewhere.session.prompts.length, 0);

  // 同一个节点标识重启：本节点标识持有、却不在本进程注册表里的租约一定是重启前的残留。
  const restarted = setup({ store, sessions: { s: new FakeSession() }, leases: { holder: "node-1", ttlMs: TTL, renewMs: 60_000 }, now: () => clock.now });
  await restarted.router.restore("s");
  const lost = await read(restarted.router, running.commandId);
  assert.equal(lost.status, "interrupted", "重启前运行中的命令不重放");
  assert.equal(lost.errorCode, "RUN_INTERRUPTED");
  void restarted.router.drain("s").catch(() => undefined);
  await until(() => restarted.session.prompts.length === 1);
  assert.equal(restarted.session.prompts[0]!.content, "正文 k2", "排队的命令接着执行");
  await restarted.session.finish(0);
  await restarted.router.whenIdle();
  await closeAll(a, elsewhere, restarted);
});
