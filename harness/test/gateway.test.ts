import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createKernelServices, openSession } from "../src/pi/bootstrap.ts";
import { SessionWrapper } from "../src/pi/wrapper.ts";
import { PLATFORM_FAILURE_RULES } from "../src/platform/failures.ts";
import {
  API_BY_PROTOCOL,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  GATEWAY_PROVIDER_ID,
  MODEL_ALIASES,
  gatewayFallbackCandidates,
  pickProtocolBaseUrl,
  readGatewayEnv,
  registerGateway,
  resolveModelAlias,
  toProviderConfig,
} from "../src/platform/gateway.ts";
import { createFailureClassifier } from "../src/recovery/classify.ts";
import { ReviewController } from "../src/gate/review.ts";

const OPTIONS = { timeout: 60_000 };

test("网关地址的取舍顺序与平台现有的 pickProtocolBaseUrl 一致", () => {
  const env = { ANTHROPIC_BASE_URL: "https://gw.example/anthropic", OPENAI_CHAT_BASE_URL: "https://gw.example/chat", OPENAI_RESPONSES_BASE_URL: "https://gw.example/responses" };
  assert.equal(pickProtocolBaseUrl(env), "https://gw.example/anthropic");
  assert.equal(pickProtocolBaseUrl(env, "openai-chat"), "https://gw.example/chat");
  assert.equal(pickProtocolBaseUrl(env, "openai-responses"), "https://gw.example/responses");
  assert.equal(pickProtocolBaseUrl({ ...env, OPENAI_CHAT_BASE_URL: undefined }, "openai-chat"), "https://gw.example/anthropic", "协议专用地址缺省时退回 Anthropic 地址");
  assert.equal(pickProtocolBaseUrl({}, "openai-chat"), undefined);
  assert.equal(API_BY_PROTOCOL["openai-chat"], "openai-completions", "三种线路协议 SDK 都有内置实现");
});

test("读环境变量：协议、地址与密钥；缺地址或密钥就没有网关", () => {
  const env = { MODEL_PROTOCOL: "openai-responses", OPENAI_RESPONSES_BASE_URL: "https://gw.example/responses", ANTHROPIC_API_KEY: "k" };
  const settings = readGatewayEnv(env, { models: [{ id: "m" }] });
  assert.equal(settings?.protocol, "openai-responses");
  assert.equal(settings?.baseUrl, "https://gw.example/responses");
  assert.equal(settings?.apiKey, "k");
  assert.equal(readGatewayEnv({ ...env, ANTHROPIC_API_KEY: undefined }), undefined);
  assert.equal(readGatewayEnv({ ANTHROPIC_API_KEY: "k" }), undefined);
  assert.equal(readGatewayEnv({ ANTHROPIC_BASE_URL: "https://a", ANTHROPIC_AUTH_TOKEN: "t" }, { models: [] })?.apiKey, "t", "平台把令牌放在 ANTHROPIC_AUTH_TOKEN 时也认");
  assert.equal(readGatewayEnv({ MODEL_PROTOCOL: "something-else", ANTHROPIC_BASE_URL: "https://a", ANTHROPIC_API_KEY: "k" })?.protocol, "anthropic", "不认识的协议按 Anthropic 处理，与平台一致");
});

test("提供方配置：别名换成内网标识，线路协议映射到 SDK 实现，窗口缺省 256k", () => {
  const config = toProviderConfig({
    protocol: "anthropic",
    baseUrl: "https://gw.example",
    apiKey: "k",
    models: [{ id: "sonnet" }, { id: "custom", contextWindow: 128_000, maxTokens: 4_096, reasoning: true, input: ["text", "image"] }],
  });
  assert.equal(resolveModelAlias("opus"), MODEL_ALIASES.opus);
  assert.equal(resolveModelAlias("deepseek-v4-pro-cc"), "deepseek-v4-pro-cc", "不是别名的原样返回");
  assert.deepEqual(
    config.models.map((model) => [model.id, model.api, model.contextWindow, model.maxTokens, model.reasoning, model.input]),
    [
      ["deepseek-v4-pro-cc", "anthropic-messages", DEFAULT_CONTEXT_WINDOW_TOKENS, 32_768, false, ["text"]],
      ["custom", "anthropic-messages", 128_000, 4_096, true, ["text", "image"]],
    ],
  );
  assert.equal(config.authHeader, true, "Anthropic 线路同时带 x-api-key 与 authorization");
  assert.equal(toProviderConfig({ protocol: "openai-chat", baseUrl: "https://gw.example", apiKey: "k", models: [] }).authHeader, false);
  assert.ok(config.models.every((model) => model.cost.input === 0), "平台没有单价表，单价记为零");
});

test("平台失败规则：与平台现有的重试判定同义", () => {
  const classify = createFailureClassifier(PLATFORM_FAILURE_RULES);
  assert.equal(classify("429 Too Many Requests: rate limit exceeded").kind, "quota_exhausted", "429 带 exceeded：额度用完，不重试");
  assert.equal(classify("429 quota exceeded for today").retryable, false);
  assert.equal(classify("HTTP 429: Too Many Requests").kind, "rate_limited", "不带额度字样的 429 是限流，等一等再试");
  assert.equal(classify("529 overloaded_error").kind, "rate_limited");
  assert.equal(classify("read ECONNRESET").kind, "transport");
  assert.equal(classify("getaddrinfo ENOTFOUND gw.example").kind, "transport");
  assert.equal(classify("AbortError: This operation was aborted").kind, "aborted", "取消不重试");
  assert.equal(classify("ETIMEDOUT").kind, "timeout");
});

async function memoryRuntime(t: TestContext): Promise<ModelRuntime> {
  const dir = mkdtempSync(join(tmpdir(), "keel-gateway-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "models"), refreshOnCreate: false });
}

test("注册到模型运行时：按提供方与模型标识取得到模型，回退候选是主模型加降级模型", OPTIONS, async (t) => {
  const runtime = await memoryRuntime(t);
  const env = { ANTHROPIC_BASE_URL: "https://gw.example", ANTHROPIC_API_KEY: "k" };
  assert.ok(readGatewayEnv(env));
  registerGateway(runtime, readGatewayEnv(env, { models: [{ id: "sonnet" }, { id: "haiku" }, { id: "big" }] })!);

  const model = runtime.getModel(GATEWAY_PROVIDER_ID, "deepseek-v4-flash-cc");
  assert.equal(model?.provider, GATEWAY_PROVIDER_ID);
  assert.equal(model?.baseUrl, "https://gw.example");
  assert.equal(model?.contextWindow, DEFAULT_CONTEXT_WINDOW_TOKENS);
  assert.equal(model?.api, "anthropic-messages");
  assert.equal(runtime.getModel(GATEWAY_PROVIDER_ID, "no-such-model"), undefined);

  const candidates = await gatewayFallbackCandidates(runtime, "sonnet", "haiku")();
  assert.deepEqual(candidates.map((item) => item.id), ["deepseek-v4-pro-cc", "deepseek-v4-flash-cc"], "别名在候选里也换成了内网标识");
  const only = await gatewayFallbackCandidates(runtime, "sonnet")();
  assert.deepEqual(only.map((item) => item.id), ["deepseek-v4-pro-cc"], "没有配置降级模型时只有主模型");
});

interface SeenRequest {
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: { model?: string; messages?: Array<{ role: string; content: unknown }> };
}

/** 本机的 OpenAI Chat Completions 兼容端点：只回一段流式文字，记下收到的请求。只监听 127.0.0.1。 */
async function mockGateway(t: TestContext): Promise<{ baseUrl: string; requests: SeenRequest[] }> {
  const requests: SeenRequest[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => void (raw += chunk));
    request.on("end", () => {
      requests.push({ path: request.url, headers: request.headers, body: JSON.parse(raw || "null") });
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "mock-chat" };
      const chunk = (delta: object, finish_reason: string | null = null): string =>
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.write(chunk({ role: "assistant", content: "" }));
      response.write(chunk({ content: "本月销售额是 120 万元。" }));
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("没有拿到监听地址");
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

test("线路实测：网关注册之后，SDK 用平台的三种线路协议之一真的发出请求并收回回答", OPTIONS, async (t) => {
  const mock = await mockGateway(t);
  const dir = mkdtempSync(join(tmpdir(), "keel-gateway-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsStorePath: join(dir, "models"), refreshOnCreate: false });
  registerGateway(
    runtime,
    readGatewayEnv(
      { MODEL_PROTOCOL: "openai-chat", OPENAI_CHAT_BASE_URL: mock.baseUrl, ANTHROPIC_API_KEY: "test-key" },
      { models: [{ id: "mock-chat" }] },
    )!,
  );
  const { services } = await createKernelServices({
    cwd: dir,
    agentDir: join(dir, "agent"),
    settings: SettingsManager.inMemory({ retry: { enabled: false } }),
    modelRuntime: runtime,
    systemPrompt: "你是语义管理平台的数据分析助手。",
  });
  const session = await openSession({ services, model: runtime.getModel(GATEWAY_PROVIDER_ID, "mock-chat") });
  const wrapper = new SessionWrapper({ session, reviews: new ReviewController({ sessionId: "s", ask: async () => "deny", persist: () => undefined, stop: () => undefined }) });

  const outcome = await wrapper.prompt({
    content: "本月销售额是多少？",
    commandId: "c1",
    runId: "r1",
    subject: { subjectId: "u1", roles: [] },
    source: "user",
    signal: new AbortController().signal,
  });

  assert.deepEqual(outcome, { kind: "completed" });
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests[0]?.path, "/chat/completions", "走的是 OpenAI Chat Completions 端点");
  assert.equal(mock.requests[0]?.headers.authorization, "Bearer test-key", "服务级密钥以 Bearer 出示");
  assert.equal(mock.requests[0]?.body.model, "mock-chat");
  assert.ok(JSON.stringify(mock.requests[0]?.body.messages).includes("本月销售额是多少？"), "命令正文进了对话");
  const reply = session.agent.state.messages.at(-1);
  assert.ok(JSON.stringify(reply).includes("本月销售额是 120 万元。"), "模型的回答进了会话");
});
