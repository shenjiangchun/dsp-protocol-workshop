/**
 * 控制台对话经内核的命令账本：幂等、同一会话串行、可取消、重启后运行中的命令标成中断。
 * 内核按默认路径动态加载 harness 包（与 dsp 同级），这里直接用真实的内核跑。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import { createDirectDialogue, createKernelDialogue, DialogueSession } from "../src/adapters/console/dialogue.ts";
import type { Dialogue, DialogueOutcome } from "../src/adapters/console/dialogue.ts";
import { createKeelPort, DEFAULT_KEEL_ENTRY } from "../src/adapters/console/dialogue-keel.ts";
import type { KeelPort } from "../src/adapters/console/dialogue-keel.ts";
import { DspError } from "../src/core/errors.ts";
import { createKernelLedger } from "../src/platform/index.ts";
import type { KernelLedger } from "../src/platform/index.ts";

const subject = { subjectId: "alice", roles: [] as string[] };
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const until = async (condition: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) { assert.fail("等待条件超时"); return; }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

interface Harness {
  dialogue: Dialogue;
  port: KeelPort;
  sessions: Map<string, DialogueSession>;
  close(): Promise<void>;
}

/** 重启那条用例的账本表名后缀：与别的用例、与真正的账本表互不相干。 */
const SUFFIX = "_dspdialogue";
/** 内核账本的三张表名（与 harness 的 keelTables 同一个拼法）。 */
const keelTablesOf = (suffix: string): { commands: string; events: string; cursors: string } => ({
  commands: `data_agent_keel_commands${suffix}`,
  events: `data_agent_keel_events${suffix}`,
  cursors: `data_agent_keel_cursors${suffix}`,
});

async function kernel(ledger?: KernelLedger): Promise<Harness> {
  const sessions = new Map<string, DialogueSession>();
  const sessionOf = (sessionId: string): DialogueSession => {
    let session = sessions.get(sessionId);
    if (session === undefined) {
      session = new DialogueSession();
      sessions.set(sessionId, session);
    }
    return session;
  };
  // 只有给了账本的库（重启那一条用例）才连 MySQL；其余都在内存账本上
  const port = await createKeelPort({
    ...(ledger === undefined ? {} : { ledger }),
    resolveSession: async (sessionId) => sessionOf(sessionId),
  });
  return { dialogue: createKernelDialogue({ port, sessionOf }), port, sessions, close: () => port.close() };
}

/** 可控的假执行：记录开始与结束的顺序，可以卡住、可以抛错。 */
function fakeRun() {
  const events: string[] = [];
  const gates = new Map<string, () => void>();
  let running = 0;
  let maxConcurrent = 0;
  const run = async (message: string, signal: AbortSignal): Promise<string> => {
    running += 1;
    maxConcurrent = Math.max(maxConcurrent, running);
    events.push(`start ${message}`);
    if (message.includes("hang")) {
      await new Promise<void>((resolve) => {
        gates.set(message, resolve);
        signal.addEventListener("abort", () => { events.push(`aborted ${message}`); resolve(); }, { once: true });
      });
      events.push(`end ${message}`);
      running -= 1;
      throw new DspError({ code: "TOOL", message: `生成被中止：${message}` });
    }
    await tick();
    await tick();
    if (message.includes("boom")) {
      running -= 1;
      events.push(`end ${message}`);
      throw new DspError({ code: "TOOL", message: "模型不可用" });
    }
    events.push(`end ${message}`);
    running -= 1;
    return `回复：${message}`;
  };
  return { run, events, release: (message: string) => gates.get(message)?.(), stats: () => ({ maxConcurrent }) };
}

describe("对话经内核：内存账本", () => {
  test("直接对话：发一句跑一句，没有命令号", async () => {
    const dialogue = createDirectDialogue();
    const outcome = await dialogue.converse({ sessionId: "s", subject, message: "你好", run: async () => "回" });
    assert.deepEqual(outcome, { value: "回", commandId: "", replayed: false, queuedAhead: 0 });
  });

  test("同一个请求号重发：拿回同一个结果，执行只发生一次", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const first = await h.dialogue.converse({ sessionId: "s", subject, message: "做个汇总", requestId: "req-1", run: fake.run });
      const second = await h.dialogue.converse({ sessionId: "s", subject, message: "做个汇总", requestId: "req-1", run: fake.run });
      assert.equal(first.value, "回复：做个汇总");
      assert.equal(first.replayed, false);
      assert.equal(second.value, first.value);
      assert.equal(second.commandId, first.commandId);
      assert.equal(second.replayed, true);
      assert.deepEqual(fake.events, ["start 做个汇总", "end 做个汇总"]);
    } finally {
      await h.close();
    }
  });

  test("同一个会话里的话一句执行完再执行下一句；不同会话并行", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const [a, b, other] = await Promise.all([
        h.dialogue.converse({ sessionId: "alice", subject, message: "第一句", requestId: "a1", run: fake.run }),
        h.dialogue.converse({ sessionId: "alice", subject, message: "第二句", requestId: "a2", run: fake.run }),
        h.dialogue.converse({ sessionId: "bob", subject, message: "别人的话", requestId: "b1", run: fake.run }),
      ]);
      assert.deepEqual([a.value, b.value, other.value], ["回复：第一句", "回复：第二句", "回复：别人的话"]);
      assert.equal(b.queuedAhead, 1, "第二句提交时排在第一句后面");
      assert.equal(a.queuedAhead, 0);
      // 同一会话的两句不交错：第一句结束了第二句才开始
      const order = fake.events.filter((event) => event.includes("第一句") || event.includes("第二句"));
      assert.deepEqual(order, ["start 第一句", "end 第一句", "start 第二句", "end 第二句"]);
    } finally {
      await h.close();
    }
  });

  test("取消：正在执行的停掉，排队的一起取消；客户端断开等同于取消", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const running = h.dialogue.converse({ sessionId: "s", subject, message: "hang 1", requestId: "r1", run: fake.run });
      const queued = h.dialogue.converse({ sessionId: "s", subject, message: "第二句", requestId: "r2", run: fake.run });
      await until(() => fake.events.includes("start hang 1"));
      await h.dialogue.cancel("s");
      await assert.rejects(running, (err: unknown) => err instanceof DspError && err.code === "CONFLICT" && /已被取消/.test(err.message));
      await assert.rejects(queued, (err: unknown) => err instanceof DspError && err.code === "CONFLICT");
      assert.ok(fake.events.includes("aborted hang 1"), "执行里收到了中止信号");
      assert.equal(fake.events.includes("start 第二句"), false, "排队的那句没有执行");
      // 同一个请求号再发：仍是取消，不会执行
      await assert.rejects(h.dialogue.converse({ sessionId: "s", subject, message: "第二句", requestId: "r2", run: fake.run }), /被取消|已被取消/);

      // 客户端断开
      const controller = new AbortController();
      const client = h.dialogue.converse({ sessionId: "s", subject, message: "hang 2", requestId: "r3", signal: controller.signal, run: fake.run });
      await until(() => fake.events.includes("start hang 2"));
      controller.abort();
      await assert.rejects(client, (err: unknown) => err instanceof DspError && /已被取消/.test(err.message));
      assert.ok(fake.events.includes("aborted hang 2"));
    } finally {
      await h.close();
    }
  });

  test("只取消指定的那一条：正在执行的不受影响", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const running = h.dialogue.converse({ sessionId: "s", subject, message: "hang 1", requestId: "r1", run: fake.run });
      const queued = h.dialogue.converse({ sessionId: "s", subject, message: "第二句", requestId: "r2", run: fake.run });
      await until(() => fake.events.includes("start hang 1"));
      // 从会话的登记里找到排队那一条的命令号
      const pendingOf = (content: string): string | undefined => (h.sessions.get("s") as unknown as { pending: Array<{ commandId?: string; content: string }> }).pending.find((item) => item.content === content)?.commandId;
      await until(() => pendingOf("第二句") !== undefined);
      const queuedCommand = pendingOf("第二句");
      assert.ok(queuedCommand !== undefined, "找到排队那一条");
      await h.dialogue.cancel("s", queuedCommand);
      await assert.rejects(queued, /被取消|已被取消/);
      fake.release("hang 1");
      await assert.rejects(running, /生成被中止/);
      assert.equal(fake.events.includes("start 第二句"), false);
    } finally {
      await h.close();
    }
  });

  test("执行失败：错误原样抛给调用方；同一个请求号重发拿回同一个错误，不再执行", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const attempt = (): Promise<DialogueOutcome<string>> => h.dialogue.converse({ sessionId: "s", subject, message: "boom", requestId: "r1", run: fake.run });
      await assert.rejects(attempt(), (err: unknown) => err instanceof DspError && err.message === "模型不可用");
      await assert.rejects(attempt(), (err: unknown) => err instanceof DspError && err.message === "模型不可用");
      assert.deepEqual(fake.events, ["start boom", "end boom"]);
    } finally {
      await h.close();
    }
  });

  test("并发的重发：原请求还在跑时同一个请求号再来，等原请求的结果，不各跑各的", async () => {
    const h = await kernel();
    try {
      const fake = fakeRun();
      const first = h.dialogue.converse({ sessionId: "s", subject, message: "慢一句", requestId: "same", run: async (text) => { await new Promise((resolve) => setTimeout(resolve, 30)); return fake.run(text, new AbortController().signal); } });
      const second = h.dialogue.converse({ sessionId: "s", subject, message: "慢一句", requestId: "same", run: fake.run });
      const [a, b] = await Promise.all([first, second]);
      assert.equal(a.value, b.value);
      assert.equal(a.replayed, false);
      assert.equal(b.replayed, true);
      assert.equal(fake.events.filter((event) => event.startsWith("start")).length, 1);
    } finally {
      await h.close();
    }
  });
});

describe("对话经内核：MySQL 账本，重启之后", () => {
  const url = process.env.DSP_MYSQL_URL;
  test("运行中的命令被标成中断、不重放；排队中的命令重新执行", { skip: url === undefined ? "没有设 DSP_MYSQL_URL：跳过" : false }, async () => {
    if (url === undefined) return;
    // 账本的库由对接层给：表名带这套用例自己的后缀；建表由内核绑定做（迁移文件原文，本机 MySQL 5.5 自动降级）。先清掉上一次留下的表
    const ledger = createKernelLedger({ url, suffix: SUFFIX });
    const cleanup = await ledger.open();
    for (const table of Object.values(keelTablesOf(SUFFIX))) await cleanup.query(`DROP TABLE IF EXISTS ${table}`);
    await cleanup.close();

    const first = await kernel(ledger);
    const fake = fakeRun();
    const running = first.dialogue.converse({ sessionId: "s", subject, message: "hang 1", requestId: "running", run: fake.run });
    const queued = first.dialogue.converse({ sessionId: "s", subject, message: "排队的一句", requestId: "queued", run: fake.run });
    await until(() => fake.events.includes("start hang 1"));
    // 模拟进程停止：不等它们结束，直接断开（运行停在账本里是 running，排队那一条是 queued）
    void running.catch(() => undefined);
    void queued.catch(() => undefined);
    await first.port.close();

    // 重启：新的对话接到同一个账本
    const second = await kernel(ledger);
    try {
      await assert.rejects(second.dialogue.converse({ sessionId: "s", subject, message: "hang 1", requestId: "running", run: fake.run }), (err: unknown) => err instanceof DspError && err.code === "CONFLICT" && /被中断/.test(err.message));
      assert.equal(fake.events.filter((event) => event === "start hang 1").length, 1, "运行中的那条没有重放");
      const again = await second.dialogue.converse({ sessionId: "s", subject, message: "排队的一句", requestId: "queued", run: fake.run });
      assert.equal(again.value, "回复：排队的一句", "排队中的那条重新执行了");
    } finally {
      await second.close();
    }
  });
});

describe("控制台接口", () => {
  test("kernel 模式：接口回包里带 dialogue（命令号、是否重发）；取消接口可用", async () => {
    const handle = await startConsole({ history: false, port: 0, dialogue: "kernel" });
    try {
      const login = await fetch(`${handle.url}/console/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: "alice" }) });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const send = (requestId: string) => fetch(`${handle.url}/console/api/agent/converse`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ message: "各大区的销售额", requestId, draft: {} }) }).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> }));
      const [a, b] = await Promise.all([send("same-1"), send("same-1")]);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.equal(b.status, 200);
      const dialogueA = a.body.dialogue as { commandId: string; replayed: boolean };
      const dialogueB = b.body.dialogue as { commandId: string; replayed: boolean };
      assert.equal(dialogueA.commandId, dialogueB.commandId);
      assert.equal(dialogueA.replayed || dialogueB.replayed, true, "并发的同一个请求号：一个执行、一个拿回同一结果");
      assert.equal(a.body.xml, b.body.xml);
      const cancelled = await fetch(`${handle.url}/console/api/agent/cancel`, { method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" }, body: "{}" });
      assert.equal(cancelled.status, 200);
      assert.equal(((await cancelled.json()) as { ok: boolean }).ok, true);
      // 默认是直接对话
      assert.equal(handle.state.kernelPort !== undefined, true);
    } finally {
      await handle.close();
    }
  });

  test("默认是直接对话；内核入口的默认路径指向同级的 harness 包", async () => {
    const handle = await startConsole({ history: false, port: 0 });
    try {
      assert.equal(handle.state.kernelPort, undefined);
      const res = await fetch(`${handle.url}/console/api/agent/converse`, { method: "POST", headers: { Cookie: "dsp_session=alice-token", "Content-Type": "application/json" }, body: JSON.stringify({ message: "各大区的销售额", requestId: "x", draft: {} }) });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { dialogue: { commandId: string; replayed: boolean } };
      assert.deepEqual(body.dialogue, { commandId: "", replayed: false, queuedAhead: 0 });
    } finally {
      await handle.close();
    }
    assert.match(DEFAULT_KEEL_ENTRY, /harness\/src\/index\.ts$/);
  });
});
