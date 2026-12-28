// 命令存储的契约测试。换用任何实现（内存、MySQL……）时，用同一个函数对它跑一遍即可。
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { makeRecord } from "../src/command/record.ts";
import type { CommandStore } from "../src/command/store.ts";
import type { CommandInput, CommandRecord, CommandStatus } from "../src/command/types.ts";
import { hasCode } from "./helpers.ts";

const subject = { subjectId: "u1", tenantId: "t1", roles: [] };

function input(sessionId: string, idempotencyKey: string): CommandInput {
  return { sessionId, idempotencyKey, content: `正文 ${idempotencyKey}`, subject };
}

/** 依次推进一条命令的状态，返回最后的记录。 */
async function drive(store: CommandStore, record: CommandRecord, ...statuses: CommandStatus[]): Promise<CommandRecord> {
  let current = record;
  for (const status of statuses) {
    current = (await store.appendStatus(record.commandId, { status, expectedRevision: current.revision, event: { timestamp: 0 } })).record;
  }
  return current;
}

export interface StoreContractOptions {
  /** 为 true 时跳过：例如没有给出数据库连接。 */
  skip?: boolean;
  /** 每个用例之前清空数据：内存实现每次都是新的，数据库实现需要这个。 */
  before?: () => Promise<void>;
  /** 全部用例跑完之后的清理。 */
  after?: () => Promise<void>;
  /**
   * 存储用的时钟。租约的到期用例要确定地走到期：把 now 往前拨，不用真的等。
   * 实现须用它构造存储（例如 new MemoryCommandStore({ now: () => clock.now })）。
   */
  clock: { now: number };
}

export function storeContract(title: string, makeStore: () => CommandStore, options: StoreContractOptions): void {
  const settings = { skip: options.skip };
  const clock = options.clock;
  const accepted = (commandId: string, sessionId = "s", acceptedAt = 0): CommandRecord =>
    makeRecord(input(sessionId, commandId), "next_turn", commandId, acceptedAt);

  test(`${title}：写入后可按标识与幂等键读回，读到的是副本`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("c1"));
    const loaded = await store.readCommand("c1");
    assert.equal(loaded?.idempotencyKey, "c1");
    assert.equal(loaded?.status, "accepted");
    assert.equal((await store.queryByIdempotencyKey("s", "c1"))?.commandId, "c1");
    assert.equal(await store.queryByIdempotencyKey("s", "nope"), undefined);
    assert.equal(await store.readCommand("nope"), undefined);
    loaded!.status = "completed";
    assert.equal((await store.readCommand("c1"))?.status, "accepted", "返回的是副本");
  });

  test(`${title}：同一会话内幂等键唯一，不同会话互不干扰`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("k", "s"));
    await assert.rejects(store.appendCommand(accepted("k", "s")), hasCode("STORE_FAILURE"));
    // 命令标识必须唯一：另一个会话里同键的命令是另一条命令。
    await store.appendCommand(makeRecord(input("other", "k"), "next_turn", "k-other", 0));
    await assert.rejects(store.appendCommand(accepted("k", "other")), hasCode("STORE_FAILURE"), "命令标识重复同样拒绝");
    assert.equal((await store.queryByIdempotencyKey("other", "k"))?.commandId, "k-other");
  });

  test(`${title}：状态、修订号、事件在一个写入里完成`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("c1"));
    const commit = await store.appendStatus("c1", {
      status: "queued",
      patch: { queuedAt: 5 },
      expectedRevision: 0,
      event: { timestamp: 7, preview: "预览" },
    });
    assert.equal(commit.record.status, "queued");
    assert.equal(commit.record.revision, 1);
    assert.equal(commit.record.queuedAt, 5);
    assert.deepEqual(commit.event, {
      preview: "预览",
      type: "command_queued",
      sessionId: "s",
      commandId: "c1",
      status: "queued",
      revision: 1,
      timestamp: 7,
      cursor: 1,
    });
    assert.deepEqual((await store.readEvents("s"))[0], commit.event);
  });

  test(`${title}：修订号不符时拒绝，且不改动任何内容`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("c1"));
    await drive(store, accepted("c1"), "queued");
    const before = await store.readCommand("c1");
    await assert.rejects(store.appendStatus("c1", { status: "dispatching", expectedRevision: 0, event: { timestamp: 0 } }), hasCode("STALE_REVISION"));
    assert.deepEqual(await store.readCommand("c1"), before);
    assert.equal((await store.readEvents("s")).length, 1);
    await assert.rejects(store.appendStatus("ghost", { status: "queued", expectedRevision: 0, event: { timestamp: 0 } }), hasCode("STORE_FAILURE"));
  });

  test(`${title}：游标连续递增，按游标读取，会话之间互不相干`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("c1"));
    await store.appendCommand(accepted("c2", "s", 1));
    await drive(store, accepted("c1"), "queued");
    const started = await store.appendEvent({ type: "run_started", sessionId: "s", commandId: "c1", timestamp: 0 });
    assert.equal(started.cursor, 2);
    await drive(store, accepted("c2"), "queued", "dispatching");
    assert.deepEqual((await store.readEvents("s")).map((event) => event.cursor), [1, 2, 3, 4]);
    assert.deepEqual((await store.readEvents("s", 2)).map((event) => event.cursor), [3, 4]);
    assert.deepEqual((await store.readEvents("s", 0, 2)).map((event) => event.cursor), [1, 2]);
    assert.deepEqual(await store.readEvents("s", 99), []);

    await store.appendEvent({ type: "session_state", sessionId: "other", timestamp: 0 });
    assert.equal((await store.readEvents("other"))[0]?.cursor, 1);
  });

  test(`${title}：并发写同一条命令，只有一个成功`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("c1"));
    const results = await Promise.allSettled([
      store.appendStatus("c1", { status: "queued", expectedRevision: 0, event: { timestamp: 0 } }),
      store.appendStatus("c1", { status: "cancelled", expectedRevision: 0, event: { timestamp: 0 } }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.equal(hasCode("STALE_REVISION")(rejected?.reason), true);
    assert.equal((await store.readEvents("s")).length, 1);
  });

  test(`${title}：未结束的命令按接受时间升序返回，终态的不再返回`, settings, async () => {
    const store = makeStore();
    await store.appendCommand(accepted("late", "s", 2));
    await store.appendCommand(accepted("done", "s", 1));
    await store.appendCommand(accepted("early", "s", 0));
    await store.appendCommand(accepted("elsewhere", "other", 0));
    await drive(store, accepted("done"), "cancelled");
    assert.deepEqual((await store.loadActiveCommands("s")).map((record) => record.commandId), ["early", "late"]);
    assert.deepEqual((await store.loadActiveCommands("other")).map((record) => record.commandId), ["elsewhere"]);
  });

  // ── 运行租约 ───────────────────────────────────────────────
  // 多个进程共用一个账本时靠租约互斥。到期用例把时钟往前拨，不真的等。

  test(`${title}：命令上的运行预算随命令存取`, settings, async () => {
    const store = makeStore();
    const budget = { maxTurns: 6, maxTokens: 20_000, maxDurationMs: 90_000 };
    await store.appendCommand({ ...accepted("b1"), budget });
    assert.deepEqual((await store.readCommand("b1"))?.budget, budget);
    assert.deepEqual((await store.queryByIdempotencyKey("s", "b1"))?.budget, budget);
    assert.deepEqual((await store.loadActiveCommands("s"))[0]?.budget, budget);
    await store.appendCommand(accepted("b0"));
    assert.equal((await store.readCommand("b0"))?.budget, undefined, "没给预算的命令照常读回");
  });

  test(`${title}：运行租约先到先得；别人持有且没到期时拿不到；同一持有者再拿等于续期`, settings, async () => {
    const store = makeStore();
    const lease = await store.acquireRun("s", "c1", "node-a", 100);
    assert.deepEqual(lease, { sessionId: "s", commandId: "c1", holder: "node-a", expiresAt: clock.now + 100 });
    assert.equal(await store.acquireRun("s", "c1", "node-b", 100), undefined, "别人持有且没到期：拿不到");
    assert.equal(await store.acquireRun("s", "c2", "node-b", 100), undefined, "租约按会话算：换一条命令也拿不到");
    assert.equal((await store.acquireRun("other", "c9", "node-b", 100))?.holder, "node-b", "别的会话互不相干");
    assert.deepEqual(await store.readRunLease("s"), lease, "没拿到的那几次不改动任何内容");

    clock.now += 10;
    const again = await store.acquireRun("s", "c1", "node-a", 100);
    assert.equal(again?.expiresAt, clock.now + 100, "同一持有者再拿等于续期");
    assert.deepEqual(await store.readRunLease("s"), again);
    assert.equal(await store.readRunLease("nowhere"), undefined);
  });

  test(`${title}：续租只认持有者；到期之后不能再续、可以被接管；释放只对持有者有效`, settings, async () => {
    const store = makeStore();
    await store.acquireRun("s", "c1", "node-a", 100);
    assert.equal(await store.renewRun("s", "c1", "node-b", 100), false, "不是持有者");
    assert.equal(await store.renewRun("s", "c2", "node-a", 100), false, "租约授予的是 c1，不是 c2");

    clock.now += 40;
    assert.equal(await store.renewRun("s", "c1", "node-a", 100), true);
    assert.equal((await store.readRunLease("s"))?.expiresAt, clock.now + 100, "续上了就是从现在起再算一个时长");

    clock.now += 100;
    assert.equal(await store.renewRun("s", "c1", "node-a", 100), false, "到期之后不能再续");
    const taken = await store.acquireRun("s", "c2", "node-b", 100);
    assert.equal(taken?.holder, "node-b", "到期的租约被别的持有者接管");
    assert.equal(await store.releaseRun("s", "c2", "node-a"), false, "不是持有者：释放无效");
    assert.deepEqual(await store.readRunLease("s"), taken, "无效的释放不改动任何内容");
    assert.equal(await store.releaseRun("s", "c2", "node-b"), true);
    assert.equal(await store.readRunLease("s"), undefined);
    assert.equal((await store.acquireRun("s", "c3", "node-c", 100))?.holder, "node-c", "释放之后马上可以被拿走");
  });

  test(`${title}：并发抢同一个会话的租约，只有一个拿得到`, settings, async () => {
    const store = makeStore();
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => store.acquireRun("s", `c${index}`, `node-${index}`, 100)));
    const granted = results.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
    assert.equal(granted.length, 1, "没被数据库判成死锁的那几 fulfil，其中只有一个拿到租约");
    assert.deepEqual(await store.readRunLease("s"), granted[0], "账本里留着的就是拿到的那一份");
    assert.equal(await store.acquireRun("s", "c-late", "node-late", 100), undefined, "之后再来的人仍然拿不到");
  });

  if (options.before) beforeEach(options.before);
  if (options.after) after(options.after);
}
