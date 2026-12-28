// 模型网关适配：把平台现有的模型接入配置变成 SDK 的提供方配置（资料 B 组）。
// 平台的网关兼容三种线路协议（Anthropic Messages、OpenAI Chat Completions、OpenAI Responses），不是自定义协议，
// 所以 SDK 内置的线路实现可以直接用。这里只做三件事：
// - 按平台的环境变量名取协议、地址与密钥，取舍顺序与平台现有的 pickProtocolBaseUrl 一致；
// - 把平台的模型别名换成内网模型标识；
// - 补上模型元数据。仓库里只有别名与 256k 的缺省窗口（dataAgent/contextWindow.ts），
//   每个模型的窗口、最大输出、是否支持思考等要以网关管理台为准，所以都允许在配置里覆盖。
// 密钥是服务级的（资料 B3）：没有按用户或租户的凭据，也不由这里刷新。

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export type GatewayProtocol = "anthropic" | "openai-chat" | "openai-responses";

/** 平台线路协议对应的 SDK 内置实现。 */
export const API_BY_PROTOCOL: Readonly<Record<GatewayProtocol, Api>> = {
  anthropic: "anthropic-messages",
  "openai-chat": "openai-completions",
  "openai-responses": "openai-responses",
};

/** 与平台 dataAgent/contextWindow.ts 的缺省值一致：内网实测兜底 256000。 */
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000;
/** 最大输出的兜底值。平台的 CLAUDE_CODE_MAX_OUTPUT_TOKENS 是外部覆盖键，以它为准。 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;

/** 平台的模型别名（claudeTestService.ts）：别名到内网模型标识。 */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "ByteDance-glm-5.1-cc",
  sonnet: "deepseek-v4-pro-cc",
  haiku: "deepseek-v4-flash-cc",
};

/** 缺省的模型清单：三个别名指向的模型，加上仓库配置里出现过的对话模型。 */
export const DEFAULT_MODELS: readonly GatewayModelSpec[] = [
  { id: MODEL_ALIASES.opus! },
  { id: MODEL_ALIASES.sonnet! },
  { id: MODEL_ALIASES.haiku! },
  { id: "HISI-Qwen3.8-27B", contextWindow: 256_000 },
];

export const GATEWAY_PROVIDER_ID = "platform-gateway";

export interface GatewayModelSpec {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  input?: ("text" | "image")[];
}

export interface GatewaySettings {
  protocol: GatewayProtocol;
  baseUrl: string;
  apiKey: string;
  models: readonly GatewayModelSpec[];
  defaultModelId?: string;
}

export interface GatewayOverrides {
  protocol?: string;
  models?: readonly GatewayModelSpec[];
  defaultModelId?: string;
}

type Env = Record<string, string | undefined>;

const isGatewayProtocol = (value: string): value is GatewayProtocol => value === "anthropic" || value === "openai-chat" || value === "openai-responses";

export function resolveModelAlias(name: string): string {
  return MODEL_ALIASES[name] ?? name;
}

/** 与平台 modelRuntimeSettingsService.pickProtocolBaseUrl 同义的取舍顺序。 */
export function pickProtocolBaseUrl(env: Env, protocol?: string): string | undefined {
  const selected = protocol || env.MODEL_PROTOCOL || env.CODEAI_PROXY_PROTOCOL;
  if (selected === "openai-chat") return env.OPENAI_CHAT_BASE_URL || env.ANTHROPIC_BASE_URL || undefined;
  if (selected === "openai-responses") return env.OPENAI_RESPONSES_BASE_URL || env.ANTHROPIC_BASE_URL || undefined;
  return env.ANTHROPIC_BASE_URL || undefined;
}

/**
 * 从平台的环境变量读出网关配置。地址或密钥缺一个就返回 undefined：没有网关就别假装有。
 * 协议缺省（或不认识）时按 Anthropic 线路处理，与平台现有代码一致。
 */
export function readGatewayEnv(env: Env, overrides: GatewayOverrides = {}): GatewaySettings | undefined {
  const baseUrl = pickProtocolBaseUrl(env, overrides.protocol);
  const apiKey = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
  const selected = overrides.protocol || env.MODEL_PROTOCOL || env.CODEAI_PROXY_PROTOCOL || "anthropic";
  if (!baseUrl || !apiKey) return undefined;
  return {
    protocol: isGatewayProtocol(selected) ? selected : "anthropic",
    baseUrl,
    apiKey,
    models: overrides.models ?? DEFAULT_MODELS,
    ...(overrides.defaultModelId === undefined ? {} : { defaultModelId: overrides.defaultModelId }),
  };
}

/** 平台没有按模型的单价表（资料 B4）：单价记为零，成本统计等管理台给出单价后再补。 */
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as ProviderModelConfig["cost"];

export type GatewayModelConfig = Extract<ProviderModelConfig, { type?: "chat" }>;

export function toProviderConfig(settings: GatewaySettings): { name: string; baseUrl: string; apiKey: string; authHeader: boolean; api: Api; models: GatewayModelConfig[] } {
  const api = API_BY_PROTOCOL[settings.protocol];
  const models: GatewayModelConfig[] = settings.models.map((spec) => ({
    id: resolveModelAlias(spec.id),
    name: spec.name ?? spec.id,
    api,
    input: spec.input ?? ["text"],
    cost: ZERO_COST,
    reasoning: spec.reasoning ?? false,
    contextWindow: spec.contextWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS,
    maxTokens: spec.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  }));
  return {
    name: "平台模型网关",
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    // 平台的 Anthropic 线路同时带 x-api-key 与 authorization（claudeTestService.ts），这里保持一致。
    authHeader: settings.protocol === "anthropic",
    api,
    models,
  };
}

/** 把网关注册到模型运行时上。之后用 runtime.getModel(GATEWAY_PROVIDER_ID, 模型标识) 取模型。 */
export function registerGateway(runtime: ModelRuntime, settings: GatewaySettings): void {
  runtime.registerProvider(GATEWAY_PROVIDER_ID, toProviderConfig(settings));
}

/** 主模型与整轮降级模型：平台现有的 primary → fallback 两级（资料 B7），没有分组清单。 */
export function gatewayFallbackCandidates(runtime: ModelRuntime, primary: string, fallback?: string): () => Promise<Model<Api>[]> {
  return async () =>
    [primary, fallback]
      .filter((id): id is string => Boolean(id))
      .flatMap((id) => runtime.getModel(GATEWAY_PROVIDER_ID, resolveModelAlias(id)) ?? []);
}
