// 端到端冒烟：真实的 pi-coding-agent 会话 + pi-ai 的 faux 提供方（按脚本回答，不联网），
// 从命令账本一路走到工具执行、门禁拦截与模型回退。它证明内核确实接得上 SDK，而不只是自洽。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, FauxResponseStep, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { automationCommand } from "../src/automation.ts";
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import { EventHub } from "../src/events/hub.ts";
import { activeToolNames } from "../src/gate/capabilities.ts";
import { ReviewController, hashOf, type ReviewDecision, type ReviewRecord } from "../src/gate/review.ts";
import { createKernelServices, openSession } from "../src/pi/bootstrap.ts";
import { TOOL_GATE_EXTENSION_ID, toolGateExtension } from "../src/pi/gate-extension.ts";
import { validateToolInput, type PlatformTool } from "../src/pi/tools.ts";
import { SessionWrapper } from "../src/pi/wrapper.ts";
import { projectSession } from "../src/read/snapshot.ts";
import { CommandRouter } from "../src/router.ts";
import { currentRunScope, type RunScope } from "../src/run/scope.ts";
import { cmd, read } from "./helpers.ts";

const OPTIONS = { timeout: 60_000 };

interface Script {
  tools: PlatformTool[];
  mode?: "strict" | "review";
  responses: FauxResponseStep[];
  models?: string[];
  ask?: () => "once" | "full" | "deny";
  reviewer?: (context: string) => Promise<ReviewDecision>;
  onSwitch?: (from: string, to: string, attempt: number) => void;
}

/** 起一套完整的内核：内存里的运行时与服务、一个会话、一个路由。 */
async function kernel(t: TestContext, script: Script) {
  // 凭据、模型目录、设置、会话全部落在临时目录或内存里：不碰用户主目录，不联网。
  const dir = mkdtempSync(join(tmpdir(), "keel-smoke-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const faux = fauxProvider({
    provider: "faux-keel",
    models: (script.models ?? ["m1"]).map((id) => ({ id, name: `Faux ${id}`, contextWindow: 200_000, maxTokens: 8_192 })),
  });
  faux.setResponses(script.responses);
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "models"), refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const mode = script.mode ?? "strict";

  const persisted: ReviewRecord[] = [];
  const asks: string[] = [];
  const stops: string[] = [];
  let wrapper: SessionWrapper | undefined;
  const reviews = new ReviewController({
    sessionId: "s",
    ask: async (message) => {
      asks.push(message);
      return script.ask?.() ?? "once";
    },
    reviewer: script.reviewer ? (input) => script.reviewer!(input.context) : undefined,
    persist: (record) => void persisted.push({ ...record }),
    stop: (detail) => {
      stops.push(detail);
      wrapper?.stop(detail);
    },
  });

  const names = script.tools.map((tool) => tool.descriptor.name);
  const { services } = await createKernelServices({
    cwd: dir,
    agentDir: join(dir, "agent"),
    // 关掉 SDK 自己的重试：模型回退这一步才看得清楚。
    settings: SettingsManager.inMemory({ retry: { enabled: false } }),
    modelRuntime: runtime,
    systemPrompt: "你是语义管理平台的数据分析助手。",
    extensions: [
      {
        id: TOOL_GATE_EXTENSION_ID,
        enabled: true,
        load: () =>
          toolGateExtension({
            tool: (name) => script.tools.find((tool) => tool.descriptor.name === name)?.descriptor,
            active: (name) => names.includes(name),
            // SDK 校验过一次，但扩展可以就地改参数、改完不再校验：门禁再校验一次。
            validate: (name, input) => {
              const tool = script.tools.find((item) => item.descriptor.name === name);
              return tool ? validateToolInput(tool, input) : { ok: false, reason: "没有这个工具" };
            },
            reviews,
            runId: () => wrapper?.getActiveRunId() ?? "idle",
            isActive: (runId) => wrapper?.getActiveRunId() === runId,
            readPermission: () => ({ mode, revision: 1 }),
            evidence: async (input) => ({ fingerprint: hashOf({ name: input.name, args: input.args }), context: { tool: input.name, args: input.args, runId: input.runId } }),
          }),
      },
    ],
  });
  const session = await openSession({
    services,
    model: faux.getModel(script.models?.[0] ?? "m1"),
    tools: script.tools,
    activeTools: activeToolNames(script.tools.map((tool) => tool.descriptor), { mode: "normal" }),
  });
  wrapper = new SessionWrapper({
    session,
    reviews,
    fallback: { candidates: async () => faux.models as unknown as Model<Api>[], onSwitch: script.onSwitch },
  });
  const store = new MemoryCommandStore();
  const router = new CommandRouter({ store, events: new EventHub(store), resolveSession: async () => wrapper! });
  return { router, store, session, reviews, persisted, asks, stops };
}

/** 一条要求调用工具的助手消息：不带 toolUse 的话智能体会把它当成最终回答。 */
const calls = (name: string, args: Record<string, string> = {}): FauxResponseStep => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** 每个工具被执行时留下的记录。 */
const seen: Array<{ tool: string; scope: RunScope | undefined }> = [];
function platformTool(name: "whoami" | "save_draft" | "activate_protocol", effect: "read" | "write" | "external"): PlatformTool {
  const observe = (args: Record<string, unknown>, context: { scope: RunScope }): string => {
    seen.push({ tool: name, scope: context.scope });
    return JSON.stringify({ tool: name, runId: context.scope.runId, subject: context.scope.subject.subjectId, args });
  };
  return {
    descriptor: { name, effect },
    label: name,
    description: `测试工具 ${name}`,
    parameters: effect === "read" ? Type.Object({}) : Type.Object({ xml: Type.String() }),
    execute: (args, context) => Promise.resolve(observe(args, context)),
  };
}
const whoami = platformTool("whoami", "read");
const saveDraft = platformTool("save_draft", "write");
const activate = platformTool("activate_protocol", "external");

test("端到端：命令进账本、运行启动、只读工具在运行作用域里执行、整轮完成后落账", OPTIONS, async (t) => {
  seen.length = 0;
  const k = await kernel(t, {
    tools: [whoami],
    responses: [calls("whoami"), fauxAssistantMessage("这是你要的销售额。")],
  });

  const receipt = await k.router.dispatch(cmd("s", "k1", { content: "本月销售额是多少？" }));
  await k.router.whenIdle();

  const record = await read(k.router, receipt.commandId);
  assert.equal(record.status, "completed");
  assert.equal(seen.length, 1, "工具执行了一次");
  assert.equal(seen[0]?.scope?.subject.subjectId, "u1", "工具从运行作用域里拿到已认证的主体");
  assert.equal((seen[0]?.scope?.runId.length ?? 0) > 0, true);
  assert.deepEqual(k.persisted, [], "只读工具免审，不留审阅记录");

  const view = await projectSession(k.store, "s");
  assert.equal(view.commands.length, 1);
  assert.equal(view.commands[0]?.status, "completed");
  assert.equal(view.commands[0]?.preview, "本月销售额是多少？");
  assert.equal(view.queueLength, 0);
  assert.deepEqual(k.session.getActiveToolNames(), ["whoami"], "只带平台工具，SDK 的内置工具一个都不带");
});

test("端到端：改状态的工具被人工拒绝——工具没有执行，模型带着拒绝理由继续，运行完成", OPTIONS, async (t) => {
  seen.length = 0;
  const k = await kernel(t, {
    tools: [saveDraft],
    ask: () => "deny",
    responses: [calls("save_draft", { xml: "<protocol/>" }), fauxAssistantMessage("好的，我没有保存。")],
  });

  const receipt = await k.router.dispatch(cmd("s", "k1", { content: "把协议保存成草稿。" }));
  await k.router.whenIdle();

  assert.equal((await read(k.router, receipt.commandId)).status, "completed");
  assert.equal(seen.length, 0, "被拒绝的工具没有执行");
  assert.equal(k.asks.length, 1);
  assert.match(k.asks[0]!, /"xml":"<protocol\/>"/, "人工看到的是完整的操作");
  assert.equal(k.persisted.at(-1)?.status, "cancelled");
  assert.deepEqual(k.stops, [], "人工拒绝只挡这一次操作，运行不停");
});

test("端到端：审阅模型拒绝——运行停下，账本记为 TOOL_REVIEW_DENIED", OPTIONS, async (t) => {
  seen.length = 0;
  const k = await kernel(t, {
    tools: [activate],
    mode: "review",
    reviewer: async () => ({ decision: "deny", risk: "high", reason: "协议还没有经过评审，不能激活" }),
    responses: [calls("activate_protocol", { xml: "<protocol/>" }), fauxAssistantMessage("不该走到这里。")],
  });

  const receipt = await k.router.dispatch(cmd("s", "k1", { content: "把协议激活。" }));
  await k.router.whenIdle();

  const record = await read(k.router, receipt.commandId);
  assert.equal(record.status, "failed");
  assert.equal(record.errorCode, "TOOL_REVIEW_DENIED");
  assert.equal(record.errorMessage, "协议还没有经过评审，不能激活");
  assert.equal(seen.length, 0);
  assert.deepEqual(k.stops, ["协议还没有经过评审，不能激活"]);
  assert.equal(k.reviews.stopped, true);
  assert.equal(k.asks.length, 0, "模型已经拒绝，不再转人工");
});

test("端到端：模型不可用时换一个模型，在同一次运行里接着做完", OPTIONS, async (t) => {
  const switches: Array<[string, string, number]> = [];
  const k = await kernel(t, {
    tools: [whoami],
    models: ["m1", "m2"],
    responses: [fauxAssistantMessage("上游故障", { stopReason: "error", errorMessage: "503 Service Unavailable" }), fauxAssistantMessage("换模型之后做完了。")],
    onSwitch: (from, to, attempt) => void switches.push([from, to, attempt]),
  });

  const receipt = await k.router.dispatch(cmd("s", "k1", { content: "本月销售额是多少？" }));
  await k.router.whenIdle();

  assert.equal((await read(k.router, receipt.commandId)).status, "completed");
  assert.deepEqual(switches, [["faux-keel/m1", "faux-keel/m2", 1]]);
  const notices = k.session.agent.state.messages.filter((message) => message.role === "custom" && message.customType === "keel-model-fallback");
  assert.equal(notices.length, 1, "换模型的说明进了对话，模型接着做而不是重来");
});

test("自动化入口：同一次触发重复投递只执行一次，来源记为 system", OPTIONS, async (t) => {
  const k = await kernel(t, {
    tools: [whoami],
    responses: [fauxAssistantMessage("巡检完成，没有异常。")],
  });
  const trigger = {
    automationId: "nightly-check",
    triggerId: "2026-12-24T02:00:00Z",
    sessionId: "s",
    content: "做一次夜间巡检。",
    subject: { subjectId: "system", tenantId: "t1", roles: [] },
  };

  const first = await k.router.dispatch(automationCommand(trigger));
  const second = await k.router.dispatch(automationCommand(trigger));
  await k.router.whenIdle();

  assert.equal(second.commandId, first.commandId);
  assert.equal(second.idempotent, true);
  const record = await read(k.router, first.commandId);
  assert.equal(record.source, "system");
  assert.equal(record.status, "completed");
  assert.equal((await k.router.readEvents("s")).filter((event) => event.type === "run_started").length, 1);
});
