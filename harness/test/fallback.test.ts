import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTEXT_MARGIN_TOKENS,
  MAX_MODEL_FALLBACKS,
  modelKey,
  rankCandidates,
  runWithModelFallback,
  switchNotice,
  type FallbackHost,
  type FallbackModel,
  type FallbackNotice,
  type FallbackOptions,
} from "../src/recovery/fallback.ts";

const model = (provider: string, id: string, patch: Partial<FallbackModel> = {}): FallbackModel => ({
  provider,
  id,
  contextWindow: 200_000,
  input: ["text"],
  ...patch,
});

class FakeHost implements FallbackHost {
  readonly catalog: FallbackModel[];
  currentModel: FallbackModel | undefined;
  readonly switched: string[] = [];
  readonly notices: Array<{ notice: FallbackNotice; triggerTurn: boolean }> = [];
  tokens: number | undefined;
  images = false;
  /** 切换时会失败的候选（例如没有配置密钥）。 */
  broken = new Set<string>();
  /** 说明消息触发一轮时做什么：真实包装层里它让模型接着做。 */
  onTrigger: ((notice: FallbackNotice) => Promise<void>) | undefined;

  constructor(catalog: FallbackModel[], start?: FallbackModel) {
    this.catalog = catalog;
    this.currentModel = start ?? catalog[0];
  }

  current(): FallbackModel | undefined {
    return this.currentModel;
  }

  async candidates(): Promise<FallbackModel[]> {
    return this.catalog;
  }

  async switchTo(candidate: FallbackModel): Promise<void> {
    if (this.broken.has(modelKey(candidate))) throw new Error(`model ${candidate.id} not found`);
    this.switched.push(modelKey(candidate));
    this.currentModel = candidate;
  }

  contextTokens(): number | undefined {
    return this.tokens;
  }

  requiresImages(): boolean {
    return this.images;
  }

  async sendNotice(notice: FallbackNotice, triggerTurn: boolean): Promise<void> {
    this.notices.push({ notice, triggerTurn });
    if (triggerTurn) await this.onTrigger?.(notice);
  }
}

interface Step {
  /** 为 false 表示模型请求没有发出去就失败了。 */
  admitted?: boolean;
  /** 这一轮结束后助手消息里的错误说明。 */
  fail?: string;
  /** 调用本身抛出的错误。 */
  throws?: string;
}

/** 按脚本执行提示：每调用一次走一步；没有更多步骤时视为成功。 */
function plan(host: FakeHost, steps: Step[], extra: Partial<FallbackOptions> = {}): { options: FallbackOptions; calls: Array<{ admitted: boolean }> } {
  const calls: Array<{ admitted: boolean }> = [];
  let latest: { errorMessage: string } | undefined;
  const run = async (admitted: () => void): Promise<void> => {
    const step = steps[calls.length] ?? {};
    const call = { admitted: false };
    calls.push(call);
    if (step.admitted !== false) {
      admitted();
      call.admitted = true;
    }
    if (step.throws) throw new Error(step.throws);
    if (step.fail) latest = { errorMessage: step.fail };
  };
  host.onTrigger = () => run(() => undefined);
  return { options: { host, run, failure: () => latest, ...extra }, calls };
}

test("这一轮成功：不切换模型，也不写说明", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m2")]);
  await runWithModelFallback(plan(host, [{}]).options);
  assert.deepEqual(host.switched, []);
  assert.deepEqual(host.notices, []);
});

test("请求已经发出后模型不可用：换一个模型，用说明让它接着做，不重发提示", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m2")]);
  const switches: Array<[string, string, number]> = [];
  const { options, calls } = plan(host, [{ fail: "503 Service Unavailable" }, {}], {
    onSwitch: (from, to, attempt) => void switches.push([from, to, attempt]),
  });
  await runWithModelFallback(options);

  assert.deepEqual(host.switched, ["b/m2"]);
  assert.deepEqual(switches, [["a/m1", "b/m2", 1]]);
  assert.equal(host.notices.length, 1);
  assert.equal(host.notices[0]!.triggerTurn, true);
  assert.equal(host.notices[0]!.notice.content, switchNotice("a/m1", "b/m2"));
  assert.deepEqual(calls.map((call) => call.admitted), [true, true]);
});

test("请求还没发出就失败（预检）：换一个模型之后原样重来", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m2")]);
  const { options, calls } = plan(host, [{ admitted: false, throws: "No API key for provider a" }, {}]);
  await runWithModelFallback(options);

  assert.deepEqual(host.switched, ["b/m2"]);
  assert.equal(host.notices[0]!.triggerTurn, false);
  assert.deepEqual(calls.map((call) => call.admitted), [false, true]);
});

test("工具或扩展抛出的错误不是模型失败：原样抛出，不换模型", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m2")]);
  await assert.rejects(runWithModelFallback(plan(host, [{ throws: "tool search_terms timed out waiting for the database" }, {}]).options), /tool search_terms/);
  await assert.rejects(
    runWithModelFallback(plan(host, [{ admitted: false, throws: "extension boot failed" }, {}]).options),
    /extension boot failed/,
    "请求发出之前的非预检错误同样不换模型",
  );
  assert.deepEqual(host.switched, []);
});

test("换模型没有意义的失败直接失败：无效请求、上下文超限、内容拦截、取消、认不出的错误", async () => {
  const texts = [
    "Invalid schema for function 'x'",
    "prompt is too long",
    "content filter blocked this request",
    "Request stopped before completion.",
    "something inexplicable",
  ];
  for (const text of texts) {
    const host = new FakeHost([model("a", "m1"), model("b", "m2")]);
    await assert.rejects(runWithModelFallback(plan(host, [{ fail: text }, {}]).options), (error: unknown) => error instanceof Error && error.message === text, text);
    assert.deepEqual(host.switched, [], text);
  }
});

test("最多切换三次：之后直接失败", async () => {
  const host = new FakeHost(["a", "b", "c", "d", "e", "f"].map((provider) => model(provider, "m")));
  const { options, calls } = plan(host, Array.from({ length: 6 }, () => ({ fail: "500 Internal Server Error" })));
  await assert.rejects(runWithModelFallback(options), /500 Internal Server Error/);
  assert.equal(host.switched.length, MAX_MODEL_FALLBACKS);
  assert.equal(calls.length, MAX_MODEL_FALLBACKS + 1);
});

test("候选排序：同一模型的别的提供方 → 别的提供方 → 同一提供方的别的模型", async () => {
  const current = model("a", "m1");
  const candidates = [model("a", "m2"), model("b", "m9"), model("b", "m1"), model("c", "m1")];
  assert.deepEqual(rankCandidates(candidates, current).map(modelKey), ["b/m1", "c/m1", "b/m9", "a/m2"]);

  const host = new FakeHost(candidates, current);
  await runWithModelFallback(plan(host, [{ fail: "503 Service Unavailable" }, {}]).options);
  assert.deepEqual(host.switched, ["b/m1"]);
});

test("排除：试过的、窗口放不下的、不支持图片的候选", async () => {
  const current = model("a", "m1");
  const tight = model("b", "m1", { contextWindow: 100_000 });
  const host = new FakeHost([current, tight, model("c", "m1")], current);
  host.tokens = 100_000 - CONTEXT_MARGIN_TOKENS;
  await runWithModelFallback(plan(host, [{ fail: "503 Service Unavailable" }, {}]).options);
  assert.deepEqual(host.switched, ["c/m1"], "窗口不比当前对话多出余量的候选被排除；原模型不重选");

  const withImages = new FakeHost([model("a", "m1"), model("b", "m1"), model("c", "m1", { input: ["text", "image"] })]);
  withImages.images = true;
  await runWithModelFallback(plan(withImages, [{ fail: "503 Service Unavailable" }, {}]).options);
  assert.deepEqual(withImages.switched, ["c/m1"], "对话里有图片时只考虑支持图片输入的候选");

  const blind = new FakeHost([model("a", "m1"), model("b", "m1")]);
  blind.images = true;
  await assert.rejects(runWithModelFallback(plan(blind, [{ fail: "503 Service Unavailable" }, {}]).options), /503 Service Unavailable/);
  assert.deepEqual(blind.switched, []);
});

test("候选切换时才发现不可用：接着试下一个；其它切换错误原样抛出", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m1"), model("c", "m1")]);
  host.broken.add("b/m1");
  await runWithModelFallback(plan(host, [{ fail: "503 Service Unavailable" }, {}]).options);
  assert.deepEqual(host.switched, ["c/m1"]);

  const stuck = new FakeHost([model("a", "m1"), model("b", "m1")]);
  const original = stuck.switchTo.bind(stuck);
  stuck.switchTo = async (candidate: FallbackModel) => {
    if (modelKey(candidate) === "b/m1") throw new Error("settings file is read-only");
    await original(candidate);
  };
  await assert.rejects(runWithModelFallback(plan(stuck, [{ fail: "503 Service Unavailable" }, {}]).options), /settings file is read-only/);
});

test("回退开关关闭时不换模型；两次尝试之间被关掉也一样", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m1")]);
  await assert.rejects(runWithModelFallback(plan(host, [{ fail: "503 Service Unavailable" }, {}], { enabled: () => false }).options), /503/);
  assert.deepEqual(host.switched, []);

  let enabled = true;
  const later = new FakeHost([model("a", "m1"), model("b", "m1")]);
  await assert.rejects(
    runWithModelFallback(
      plan(later, [{ fail: "503 Service Unavailable" }, { fail: "500 Internal Server Error" }], {
        enabled: () => enabled,
        onSwitch: () => void (enabled = false),
      }).options,
    ),
    /500 Internal Server Error/,
  );
  assert.deepEqual(later.switched, ["b/m1"]);
});

test("运行已不属于当前调用方（被取消、被取代）：停止恢复，不写说明", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m1")]);
  let active = true;
  await assert.rejects(
    runWithModelFallback(
      plan(host, [{ fail: "503 Service Unavailable" }, {}], {
        assertActive: () => {
          if (!active) throw new Error("运行已被取消");
        },
        onSwitch: () => void (active = false),
      }).options,
    ),
    /运行已被取消/,
  );
  assert.deepEqual(host.notices, []);
});

test("上一轮留下的失败不算这一轮的失败", async () => {
  const host = new FakeHost([model("a", "m1"), model("b", "m1")]);
  const stale = { errorMessage: "503 Service Unavailable" };
  let latest: { errorMessage: string } | undefined = stale;
  await runWithModelFallback({ host, run: async () => undefined, failure: () => latest });
  assert.deepEqual(host.switched, []);

  // 同样的文字、新的对象：算新的失败。
  const fresh = new FakeHost([model("a", "m1"), model("b", "m1")]);
  fresh.onTrigger = async () => undefined;
  await runWithModelFallback({
    host: fresh,
    run: async (admitted) => {
      admitted();
      latest = { errorMessage: stale.errorMessage };
    },
    failure: () => latest,
  });
  assert.deepEqual(fresh.switched, ["b/m1"]);
});
