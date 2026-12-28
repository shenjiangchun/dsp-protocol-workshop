// MySQL 命令存储的契约测试：对真实的 MySQL 跑 test/store-contract.ts 里的全部用例，外加它特有的并发与游标用例。
// 设了 KEEL_MYSQL_URL 才会跑，例如：
//   KEEL_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/ai_market npm test
// KEEL_MYSQL_DDL=legacy 给不支持 JSON 与 DATETIME(3) 的老版本 MySQL（5.5 / 5.6）用，只用于自测；
// 平台的库按 migrations/keel_command_store.sql 的原样建表。
import assert from "node:assert/strict";
import { test } from "node:test";
import mysql, { type Pool, type RowDataPacket } from "mysql2/promise";
import { projectSession } from "../src/read/snapshot.ts";
import { keelDdl } from "../src/platform/ddl.ts";
import { keelTables, MySqlCommandStore, type KeelTables } from "../src/platform/mysql-command-store.ts";
import { cmd, setup, until } from "./helpers.ts";
import { storeContract } from "./store-contract.ts";

const url = process.env.KEEL_MYSQL_URL;
const legacy = process.env.KEEL_MYSQL_DDL === "legacy";
const SUFFIX = "_keeltest";
const tables: KeelTables = keelTables(SUFFIX);
/** 账本的时钟：租约的到期用例把 now 往前拨，不真的等。存储与路由都用它。 */
const clock = { now: 1_700_000_000_000 };

/** 建表语句：见 src/platform/ddl.ts（迁移文件原文换表名，老版本 MySQL 做类型降级）。 */
function ddl(): string[] {
  return keelDdl(SUFFIX, { legacy });
}

async function fixture(): Promise<{ store: MySqlCommandStore; pool: Pool }> {
  const pool = mysql.createPool(url!);
  for (const table of Object.values(tables)) await pool.query(`DROP TABLE IF EXISTS ??`, [table]);
  for (const statement of ddl()) await pool.query(statement);
  return { store: new MySqlCommandStore(pool, tables, { now: () => clock.now }), pool };
}

const ready = url ? await fixture() : undefined;

async function clear(): Promise<void> {
  if (!ready) return;
  for (const table of Object.values(tables)) await ready.pool.query(`DELETE FROM ??`, [table]);
}

storeContract(
  "MySQL 命令存储",
  () => {
    if (!ready) throw new Error("需要 KEEL_MYSQL_URL");
    return ready.store;
  },
  {
    skip: !ready,
    clock,
    before: clear,
    after: async () => {
      if (!ready) return;
      for (const table of Object.values(tables)) await ready.pool.query(`DROP TABLE IF EXISTS ??`, [table]);
      await ready.pool.end();
    },
  },
);

test("MySQL 命令存储：被拒绝的写入不留游标空洞；同一会话并发写入的游标连续且不重复", { skip: !ready }, async () => {
  if (!ready) return;
  const { store, pool } = ready;
  await clear();
  await store.appendCommand({ commandId: "c1", sessionId: "s", content: "x", idempotencyKey: "k1", subject: { subjectId: "u1", roles: [] }, delivery: "next_turn", source: "user", status: "accepted", revision: 0, acceptedAt: 0 });
  await store.appendStatus("c1", { status: "queued", expectedRevision: 0, event: { timestamp: 1 } });
  await assert.rejects(store.appendStatus("c1", { status: "running", expectedRevision: 0, event: { timestamp: 2 } }));
  const next = await store.appendEvent({ type: "run_started", sessionId: "s", commandId: "c1", timestamp: 3 });
  assert.equal(next.cursor, 2, "修订号不符的那一次没有占用游标");

  const parallel = await Promise.all(Array.from({ length: 20 }, (_, index) => store.appendEvent({ type: "session_state", sessionId: "s", timestamp: index })));
  const cursors = parallel.map((event) => event.cursor).sort((a, b) => a - b);
  assert.deepEqual(cursors, Array.from({ length: 20 }, (_, index) => index + 3));

  const stored = await store.readEvents("s");
  assert.equal(stored.length, 22);
  assert.equal(stored.at(-1)?.type, "session_state", "事件全文存下来了，读回来还是事件");
  const [rows] = await pool.query<RowDataPacket[]>("SELECT last_cursor FROM ?? WHERE session_id = ? ORDER BY last_cursor", [tables.cursors, "s"]);
  assert.equal(Number(rows[0]!.last_cursor), 22);
});

test("MySQL 命令存储：patch 里写 undefined 的字段被清空，没写的字段保持原样", { skip: !ready }, async () => {
  if (!ready) return;
  const { store, pool } = ready;
  await clear();
  await store.appendCommand({ commandId: "c1", sessionId: "s", content: "x", idempotencyKey: "k1", subject: { subjectId: "u1", tenantId: "t1", roles: ["analyst"] }, delivery: "steer", source: "user", traceId: "trace-1", status: "accepted", revision: 0, acceptedAt: 0 });
  const first = await store.appendStatus("c1", { status: "dispatching", patch: { attachedRunId: "run-1", delivery: "steer" }, expectedRevision: 0, event: { timestamp: 1 } });
  assert.equal(first.record.attachedRunId, "run-1");
  assert.deepEqual(first.record.subject, { subjectId: "u1", tenantId: "t1", roles: ["analyst"] }, "主体以 JSON 存取，往返不变");
  assert.equal(first.record.traceId, "trace-1");

  const recalled = await store.appendStatus("c1", { status: "queued", patch: { delivery: "next_turn", attachedRunId: undefined, queuedAt: 9 }, expectedRevision: 1, event: { timestamp: 2 } });
  assert.equal(recalled.record.delivery, "next_turn");
  assert.equal(recalled.record.attachedRunId, undefined, "写 undefined 就是清空");
  assert.equal(recalled.record.queuedAt, 9);
  assert.equal(recalled.record.traceId, "trace-1", "没写进 patch 的字段保持原样");
  assert.equal(recalled.record.content, "x");
  const [rows] = await pool.query<RowDataPacket[]>("SELECT attached_run_id, delivery, queued_at FROM ?? WHERE id = ?", [tables.commands, "c1"]);
  assert.equal(rows[0]!.attached_run_id, null);
  assert.equal(rows[0]!.delivery, "next_turn");
});

test("MySQL 命令存储跑通路由：排队执行、幂等、取消、重启后恢复", { skip: !ready }, async () => {
  if (!ready) return;
  const { store } = ready;
  const before = setup({ store });
  const first = await before.router.dispatch(cmd("s", "k0"));
  await until(() => before.session.prompts.length === 1);
  const cancelled = await before.router.dispatch(cmd("s", "k1"));
  const again = await before.router.dispatch(cmd("s", "k1"));
  assert.equal(again.commandId, cancelled.commandId, "数据库里的幂等键起作用");
  assert.equal(again.idempotent, true);
  await before.router.dispatch(cmd("s", "k2"));
  assert.equal((await before.router.cancel("s", cancelled.commandId)).status, "cancelled");
  await before.session.finish(0);
  await until(() => before.session.prompts.length === 2);

  // 进程重启：旧路由的内存状态全部丢失，只剩数据库里的账本。
  const after = setup({ store });
  const fresh = await after.router.dispatch(cmd("s", "k3"));
  await until(() => after.session.prompts.length === 1);

  const statusOf = async (commandId: string): Promise<string | undefined> => (await store.readCommand(commandId))?.status;
  assert.equal(await statusOf(first.commandId), "completed");
  assert.equal(await statusOf(cancelled.commandId), "cancelled");
  assert.equal(await statusOf((await store.queryByIdempotencyKey("s", "k2"))!.commandId), "interrupted", "重启前运行中的命令不重放");
  assert.equal(await statusOf(fresh.commandId), "running");
  assert.equal(after.session.prompts[0]?.content, "正文 k3");

  const view = await projectSession(store, "s");
  assert.equal(view.activeCommandId, fresh.commandId);
  assert.equal(view.queueLength, 0);
  const events = await store.readEvents("s");
  assert.deepEqual(
    events.map((event) => event.cursor),
    events.map((_, index) => index + 1),
    "两段生命周期的事件游标连续",
  );
  assert.ok(events.some((event) => event.type === "command_interrupted" && event.status === "interrupted"));
});

test("两个路由共用一个 MySQL 账本：同一会话的命令不会被两边同时执行；租约过期后被接手，运行中的命令先标成中断再执行后面的", { skip: !ready }, async () => {
  if (!ready) return;
  const { store, pool } = ready;
  await clear();
  const lease = { ttlMs: 60_000, renewMs: 60_000, retryMs: 5 };
  const a = setup({ store, leases: { ...lease, holder: "node-a" }, now: () => clock.now });
  const b = setup({ store, leases: { ...lease, holder: "node-b" }, now: () => clock.now });
  const statusOf = async (commandId: string): Promise<string | undefined> => (await store.readCommand(commandId))?.status;

  // a 在跑 k1。b 这边到了 k2：它拿不到租约，不能插进去执行；a 正在跑的 k1 也不会被 b 标成中断。
  const first = await a.router.dispatch(cmd("s", "k1"));
  await until(() => a.session.prompts.length === 1);
  await b.router.restore("s");
  const second = await b.router.dispatch(cmd("s", "k2"));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(b.session.prompts.length, 0, "租约在 a 手里：b 不执行");
  assert.equal(await statusOf(second.commandId), "queued", "命令留在 b 的收件箱里");
  assert.equal(await statusOf(first.commandId), "running", "a 正在跑的运行保持原状");
  assert.deepEqual(await store.readRunLease("s"), { sessionId: "s", commandId: first.commandId, holder: "node-a", expiresAt: clock.now + 60_000 });
  const [rows] = await pool.query<RowDataPacket[]>("SELECT lease_holder, lease_command_id, lease_expires_at, last_cursor FROM ?? WHERE session_id = ?", [tables.cursors, "s"]);
  assert.equal(rows[0]!.lease_holder, "node-a", "租约与游标在同一行上：排队用的是同一把锁");
  assert.ok(Number(rows[0]!.last_cursor) > 0, "游标照常分配");

  // a 跑完 k1 交还租约。之后谁先拿到租约谁执行 k2：a 回账本时收下它，或者 b 的重试接上。
  // 这里不断言是哪一个节点，只断言它恰好执行一次，而且是在 k1 落定之后。
  await a.session.finish(0);
  await until(() => a.session.prompts.length + b.session.prompts.length === 2);
  const runner = a.session.prompts.length === 2 ? a : b;
  assert.equal(runner.session.prompts.at(-1)!.content, "正文 k2");
  await runner.session.finish(runner.session.prompts.length - 1);
  await a.router.whenIdle();
  await b.router.whenIdle();
  assert.equal(a.session.prompts.length + b.session.prompts.length, 2, "k2 只执行一次");
  assert.equal(await statusOf(first.commandId), "completed");
  assert.equal(await statusOf(second.commandId), "completed");

  // a 在跑 k3 时崩溃：租约到期后 b 接手，先把 k3 标成中断，再执行 k4。
  const crashed = await a.router.dispatch(cmd("s", "k3"));
  await until(() => a.session.isRunning());
  clock.now += 60_001;
  const next = await b.router.dispatch(cmd("s", "k4"));
  await until(() => b.session.isRunning() && b.session.prompts.at(-1)?.content === "正文 k4");
  const before = a.session.prompts.length;
  const lost = await store.readCommand(crashed.commandId);
  assert.equal(lost?.status, "interrupted", "接手的节点先把过期的那条标成中断");
  assert.match(lost?.errorMessage ?? "", /租约到期后由本节点接手/);
  assert.equal(await statusOf(next.commandId), "running");
  assert.equal(a.session.prompts.length, before, "崩溃的节点不会重放 k3");

  const events = await store.readEvents("s");
  const cursorOf = (type: string, commandId: string): number => events.find((event) => event.type === type && event.commandId === commandId)?.cursor ?? -1;
  assert.ok(cursorOf("run_finished", first.commandId) < cursorOf("run_started", second.commandId), "k1 落定之后 k2 才启动");
  assert.ok(cursorOf("command_interrupted", crashed.commandId) < cursorOf("command_running", next.commandId), "先标中断，再启动后面的");
  assert.deepEqual(
    events.map((event) => event.cursor),
    events.map((_, index) => index + 1),
    "两个节点写下的事件游标连续、不重复",
  );
  await b.session.finish(b.session.prompts.length - 1);
  await b.router.whenIdle();
  assert.equal(await store.readRunLease("s"), undefined, "跑完之后租约交还");
  await a.router.releaseAll();
  await b.router.releaseAll();
});
