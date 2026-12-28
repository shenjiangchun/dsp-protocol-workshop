import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { classifyFailure } from "../src/recovery/classify.ts";
import {
  DEFAULT_STALL_CONFIG,
  guardAssistantStream,
  installStallGuard,
  stallTimeoutMessage,
  streamInterruptedMessage,
  type StallGuardOptions,
  type StallNote,
} from "../src/recovery/stall-guard.ts";
import { tick } from "./helpers.ts";
import { doneEvent, errorEvent, newStream, startEvent, textDelta, throwingStream } from "./stream-fakes.ts";

const FIRST = 10_000;
const IDLE = 5_000;

/** 一套可手动拨动的时钟：假计时器管 setTimeout，clock 管看门狗记录的耗时。 */
function rig(t: TestContext) {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  let clock = 1_000_000;
  const notes: StallNote[] = [];
  const controller = new AbortController();
  const user = new AbortController();
  const guarded = (source: AssistantMessageEventStream, options: Partial<StallGuardOptions> = {}): AssistantMessageEventStream =>
    guardAssistantStream(source, {
      controller,
      userSignal: user.signal,
      firstEventTimeoutMs: FIRST,
      idleTimeoutMs: IDLE,
      now: () => clock,
      onNote: (note) => void notes.push(note),
      ...options,
    });
  const advance = (ms: number): void => {
    clock += ms;
    mock.timers.tick(ms);
  };
  return { guarded, advance, notes, controller, user };
}

function collect(stream: AssistantMessageEventStream): { events: AssistantMessageEvent[]; done: Promise<void> } {
  const events: AssistantMessageEvent[] = [];
  const done = (async () => {
    for await (const event of stream) events.push(event);
  })();
  return { events, done };
}

function errorOf(event: AssistantMessageEvent | undefined): AssistantMessage {
  if (event?.type !== "error") throw new Error("不是错误事件");
  return event.error;
}

test("正常转发：事件原样送达，终态事件之后结束", { timeout: 3_000 }, async (t) => {
  const { guarded, advance, notes } = rig(t);
  const source = newStream();
  const out = collect(guarded(source));
  await tick();
  const pushed = [startEvent(), textDelta("你好"), textDelta("，世界")];
  for (const event of pushed) {
    source.push(event);
    await tick();
  }
  advance(IDLE - 1);
  const done = doneEvent();
  source.push(done);
  source.end();
  await out.done;

  assert.deepEqual(out.events.map((event) => event.type), ["start", "text_delta", "text_delta", "done"]);
  assert.deepEqual(out.events.slice(0, 3), pushed);
  assert.equal(out.events[3], done);
  assert.deepEqual(notes, []);
});

test("首个事件超时：中止底层请求，给出可重试的超时失败", { timeout: 3_000 }, async (t) => {
  const { guarded, advance, notes, controller } = rig(t);
  const out = collect(guarded(newStream()));
  await tick();
  advance(FIRST - 1);
  await tick();
  assert.equal(out.events.length, 0, "还没到上限");

  advance(1);
  await tick();
  await out.done;
  assert.equal(out.events.length, 1);
  const failure = errorOf(out.events[0]);
  assert.equal(failure.errorMessage, stallTimeoutMessage("first-event", FIRST));
  assert.match(failure.errorMessage, /timed out.*no response data within 10 seconds/);
  assert.equal(classifyFailure(failure).kind, "timeout");
  assert.equal(controller.signal.aborted, true, "底层请求被中止");
  assert.deepEqual(notes, [{ kind: "first-event-timeout", elapsedMs: FIRST, timeoutMs: FIRST }]);
});

test("空闲超时：数据流动之后长时间没有新事件；已经收到的部分内容留在失败消息里", { timeout: 3_000 }, async (t) => {
  const { guarded, advance, notes } = rig(t);
  const source = newStream();
  const out = collect(guarded(source));
  await tick();
  source.push(startEvent());
  await tick();
  assert.equal(out.events.length, 1);

  const delta = textDelta("算到一半");
  source.push(delta);
  await tick();
  assert.equal(out.events.length, 2);
  advance(IDLE - 1);
  await tick();
  assert.equal(out.events.length, 2, "还没到上限");

  advance(1);
  await tick();
  await out.done;
  const failure = errorOf(out.events.at(-1));
  assert.equal(failure.errorMessage, stallTimeoutMessage("idle", IDLE));
  assert.equal(failure.content, delta.partial.content);
  assert.equal(classifyFailure(failure).kind, "timeout");
  assert.deepEqual(notes.map((note) => note.kind), ["idle-timeout"]);
});

test("第一个事件到达之后，首个事件的计时器不再起作用", { timeout: 3_000 }, async (t) => {
  const { guarded, advance, notes } = rig(t);
  const source = newStream();
  // 空闲上限为 0：只剩首个事件的计时器。
  const out = collect(guarded(source, { idleTimeoutMs: 0 }));
  await tick();
  source.push(startEvent());
  await tick();
  advance(FIRST * 3);
  await tick();
  assert.equal(out.events.length, 1, "过了首个事件的上限也没有误判");

  source.push(doneEvent());
  source.end();
  await out.done;
  assert.deepEqual(out.events.map((event) => event.type), ["start", "done"]);
  assert.deepEqual(notes, []);
});

test("上限为 0 表示不设看门狗", { timeout: 3_000 }, async (t) => {
  const { guarded, advance, notes } = rig(t);
  const source = newStream();
  const out = collect(guarded(source, { firstEventTimeoutMs: 0, idleTimeoutMs: 0 }));
  await tick();
  advance(24 * 60 * 60 * 1000);
  await tick();
  source.push(startEvent());
  source.push(doneEvent());
  source.end();
  await out.done;
  assert.deepEqual(out.events.map((event) => event.type), ["start", "done"]);
  assert.deepEqual(notes, []);
});

test("调用方取消：按中止处理，不算超时，也不可重试", { timeout: 3_000 }, async (t) => {
  const { guarded, notes, controller, user } = rig(t);
  const out = collect(guarded(newStream()));
  await tick();
  user.abort();
  await tick();
  await out.done;

  const failure = errorOf(out.events[0]);
  assert.equal(failure.stopReason, "aborted");
  assert.equal(classifyFailure(failure).kind, "aborted");
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(notes.map((note) => note.kind), ["user-abort"]);
});

test("对方在没有取消的情况下发出 aborted：转成可重试的断流", { timeout: 3_000 }, async (t) => {
  const { guarded, notes, user } = rig(t);
  const source = newStream();
  const out = collect(guarded(source));
  await tick();
  source.push(startEvent());
  await tick();
  source.push(errorEvent("Request was aborted.", "aborted"));
  source.end();
  await out.done;

  const failure = errorOf(out.events.at(-1));
  assert.equal(failure.errorMessage, streamInterruptedMessage());
  assert.equal(classifyFailure(failure).kind, "stream_interrupted");
  assert.equal(user.signal.aborted, false);
  assert.deepEqual(notes.map((note) => note.kind), ["stream-interrupted"]);
  assert.equal(notes[0]!.errorMessage, "Request was aborted.");
});

test("真正的错误事件原样通过，不被改写", { timeout: 3_000 }, async (t) => {
  const { guarded, notes } = rig(t);
  const source = newStream();
  const out = collect(guarded(source));
  await tick();
  const error = errorEvent("429 Too Many Requests");
  source.push(error);
  source.end();
  await out.done;
  assert.equal(out.events[0], error);
  assert.deepEqual(notes, []);
});

test("流不声不响地结束：明确失败，不让调用方一直等", { timeout: 3_000 }, async (t) => {
  const { guarded, notes } = rig(t);
  const source = newStream();
  const out = collect(guarded(source));
  await tick();
  source.push(startEvent());
  await tick();
  source.end();
  await out.done;
  assert.equal(errorOf(out.events.at(-1)).errorMessage, streamInterruptedMessage());
  assert.deepEqual(notes.map((note) => note.kind), ["stream-interrupted"]);
});

test("源流抛错：带出原始错误文字；底层被中止按断流处理", { timeout: 3_000 }, async (t) => {
  const refused = rig(t);
  const refusedOut = collect(refused.guarded(throwingStream(new Error("connect ECONNREFUSED 10.0.0.1:443"))));
  await refusedOut.done;
  assert.equal(errorOf(refusedOut.events[0]).errorMessage, "connect ECONNREFUSED 10.0.0.1:443");
  assert.equal(classifyFailure(errorOf(refusedOut.events[0])).kind, "transport");
  assert.deepEqual(refused.notes, [{ kind: "transport-error", elapsedMs: 0, errorMessage: "connect ECONNREFUSED 10.0.0.1:443" }]);

  mock.timers.reset();
  const cut = rig(t);
  const cutOut = collect(cut.guarded(throwingStream(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))));
  await cutOut.done;
  assert.equal(errorOf(cutOut.events[0]).errorMessage, streamInterruptedMessage());
});

test("装到模型运行时上：每个运行时只装一次；给底层的信号是调用方信号与看门狗信号的合并", { timeout: 3_000 }, async (t) => {
  const { advance } = rig(t);
  const seen: Array<{ model: unknown; signal: AbortSignal | undefined }> = [];
  const runtime = {
    streamSimple: (model: unknown, _context: unknown, options?: { signal?: AbortSignal }): AssistantMessageEventStream => {
      seen.push({ model, signal: options?.signal });
      return newStream();
    },
  };
  assert.equal(installStallGuard(runtime, { firstEventTimeoutMs: FIRST, idleTimeoutMs: IDLE }), true);
  assert.equal(installStallGuard(runtime, DEFAULT_STALL_CONFIG), false, "重复安装是空操作");
  assert.equal(installStallGuard({}, DEFAULT_STALL_CONFIG), false, "没有 streamSimple 就不装");

  const user = new AbortController();
  const out = collect(runtime.streamSimple({ id: "m" }, {}, { signal: user.signal }));
  await tick();
  assert.notEqual(seen[0]!.signal, user.signal);
  assert.equal(seen[0]!.signal?.aborted, false);

  advance(FIRST);
  await tick();
  await out.done;
  assert.equal(seen[0]!.signal?.aborted, true, "超时后底层请求被中止");
  assert.equal(user.signal.aborted, false, "调用方的信号不被改动");
  assert.equal(classifyFailure(errorOf(out.events.at(-1))).kind, "timeout");

  // 调用方的信号已经中止：立刻给出中止事件，不碰底层。
  const before = seen.length;
  const cancelled = collect(runtime.streamSimple({ id: "m" }, {}, { signal: AbortSignal.abort() }));
  await cancelled.done;
  assert.equal(seen.length, before);
  assert.equal(errorOf(cancelled.events[0]).stopReason, "aborted");

  // 不传选项也可以：看门狗用自己的信号。
  runtime.streamSimple({ id: "m" }, {});
  await tick();
  assert.ok(seen.at(-1)!.signal);
});
