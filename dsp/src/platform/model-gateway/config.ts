/**
 * 模型配置的来源：三项环境变量，或一份 Spring 风格的 yml（anthropic.base-url / api-key / model）。
 * 可选的线路协议、备用模型与三项超时也在同一处：DSP_LLM_PROTOCOL / DSP_LLM_FALLBACK_MODEL / DSP_LLM_TIMEOUT /
 * DSP_LLM_CONNECT_TIMEOUT / DSP_LLM_IDLE_TIMEOUT，或 anthropic.protocol / fallback-model / timeout / connect-timeout / idle-timeout；
 * 配置走环境变量时就不读 yml，两处不混着用。
 *
 * 密钥只从这里读进内存：不落盘、不进日志，页面上只显示模型名与配置来源。
 */
import { readFileSync } from "node:fs";
import { parseDuration } from "../../protocol/model.ts";
import { MODEL_PROTOCOLS } from "./types.ts";
import type { ModelProtocol } from "./types.ts";

export interface ModelConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 线路协议；不给就是 anthropic。 */
  protocol?: ModelProtocol;
  /** 备用模型：主模型不可用时切过去，每次调用最多切一次。 */
  fallbackModel?: string;
  /** 线路登记为可承接秘密级数据（决策 D33）：秘密级协议里的大模型步骤只走这样的线路。 */
  secretsOk?: boolean;
  /** 一次尝试的总时限（毫秒，决策 D180）：从发出到收完；不给默认 180 秒。 */
  timeoutMs?: number;
  /** 等模型网关响应头（连接）的时限（毫秒，决策 D180）；不给不单独限制（受总时限约束）。 */
  connectTimeoutMs?: number;
  /** 流式读取时两次数据之间的最长空闲（毫秒，决策 D180）；不给不单独限制（受总时限约束）。 */
  idleTimeoutMs?: number;
  /** 配置来自哪里，只用于显示。 */
  source: string;
}

export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelConfigError";
  }
}

export const MODEL_ENV = {
  baseUrl: "DSP_LLM_BASE_URL",
  apiKey: "DSP_LLM_API_KEY",
  model: "DSP_LLM_MODEL",
  /** 可选：线路协议，anthropic（默认）、openai-chat、openai-responses。 */
  protocol: "DSP_LLM_PROTOCOL",
  /** 可选：备用模型。 */
  fallbackModel: "DSP_LLM_FALLBACK_MODEL",
  /** 可选：线路登记为可承接秘密级数据（1 或 true）。 */
  secretsOk: "DSP_LLM_SECRET_OK",
  /** 可选：一次尝试的总时限（30s、3m 这样的时长，或毫秒数）；默认 180s（决策 D180）。 */
  timeout: "DSP_LLM_TIMEOUT",
  /** 可选：等模型网关响应头（连接）的时限；不给不单独限制。 */
  connectTimeout: "DSP_LLM_CONNECT_TIMEOUT",
  /** 可选：流式读取时两次数据之间的最长空闲；不给不单独限制。 */
  idleTimeout: "DSP_LLM_IDLE_TIMEOUT",
  /** 指向一份 yml；命令行给的路径优先于它。 */
  file: "DSP_LLM_CONFIG",
} as const;

/** 极简 YAML：只认“块 → 标量”的层级，够读模型配置；列表、锚点、多行文本都不支持。 */
export function readScalars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const path: Array<{ indent: number; key: string }> = [];
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(raw)) continue;
    const match = /^(\s*)([^:#]+?):(?:\s+(.*))?\s*$/.exec(raw);
    if (match === null) continue;
    const indent = match[1]?.length ?? 0;
    const key = (match[2] ?? "").trim();
    const value = (match[3] ?? "").replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
    while (path.length > 0 && (path.at(-1)?.indent ?? -1) >= indent) path.pop();
    if (value === "") {
      path.push({ indent, key });
      continue;
    }
    out[`${path.map((entry) => entry.key).join(".")}.${key}`] = value;
  }
  return out;
}

export interface ModelConfigInput {
  env?: Record<string, string | undefined>;
  /** 配置文件路径；不给就看环境变量里的 DSP_LLM_CONFIG。 */
  file?: string;
}

const text = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

/** 协议名不分大小写。写错了直接报错，不悄悄退回默认值：那样请求会发到另一种线路的端点上，更难查。 */
function parseProtocol(value: string, where: string): ModelProtocol {
  const found = MODEL_PROTOCOLS.find((protocol) => protocol === value.toLowerCase());
  if (found === undefined) throw new ModelConfigError(`${where} 不认识：${value}；可选 ${MODEL_PROTOCOLS.join("、")}`);
  return found;
}

/** 可选的两项：线路协议与备用模型；没给就不带上这个字段。 */
function optional(protocol: string | undefined, fallbackModel: string | undefined, where: string): Pick<ModelConfig, "protocol" | "fallbackModel"> {
  return {
    ...(protocol === undefined ? {} : { protocol: parseProtocol(protocol, where) }),
    ...(fallbackModel === undefined ? {} : { fallbackModel }),
  };
}

/** 一项超时（决策 D180）：写 30s、3m 这样的时长，或毫秒数；写错了抛 ModelConfigError，不悄悄退回默认值。 */
function parseTimeout(raw: string | undefined, where: string): number | undefined {
  if (raw === undefined) return undefined;
  const ms = /^\d+$/.test(raw) ? Number(raw) : parseDuration(raw);
  if (ms === undefined || ms <= 0) throw new ModelConfigError(`${where} 不是合法的时长：${raw}（写 30s、3m 这样的时长，或毫秒数）`);
  return ms;
}

/** 三项超时拼成可选字段：没给的项不出现（与 optional 的惯例一致）。 */
function timeoutsOf(timeoutMs: number | undefined, connectTimeoutMs: number | undefined, idleTimeoutMs: number | undefined): Pick<ModelConfig, "timeoutMs" | "connectTimeoutMs" | "idleTimeoutMs"> {
  return {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
  };
}

/**
 * 找模型配置：三项环境变量齐全就用环境变量；否则读 yml 里的 anthropic.*（其次 spring.ai.anthropic.*）。
 * 两处都没有返回 undefined；文件给了但读不全时抛 ModelConfigError。
 */
export function resolveModelConfig(input: ModelConfigInput = {}): ModelConfig | undefined {
  const env = input.env ?? process.env;
  const baseUrl = text(env[MODEL_ENV.baseUrl]);
  const apiKey = text(env[MODEL_ENV.apiKey]);
  const model = text(env[MODEL_ENV.model]);
  const secretsOk = text(env[MODEL_ENV.secretsOk]);
  if (baseUrl !== undefined && apiKey !== undefined && model !== undefined) {
    return {
      baseUrl,
      apiKey,
      model,
      ...optional(text(env[MODEL_ENV.protocol]), text(env[MODEL_ENV.fallbackModel]), `环境变量 ${MODEL_ENV.protocol}`),
      ...timeoutsOf(
        parseTimeout(text(env[MODEL_ENV.timeout]), `环境变量 ${MODEL_ENV.timeout}`),
        parseTimeout(text(env[MODEL_ENV.connectTimeout]), `环境变量 ${MODEL_ENV.connectTimeout}`),
        parseTimeout(text(env[MODEL_ENV.idleTimeout]), `环境变量 ${MODEL_ENV.idleTimeout}`),
      ),
      ...(secretsOk === undefined ? {} : { secretsOk: secretsOk === "1" || secretsOk === "true" }),
      source: "环境变量 DSP_LLM_BASE_URL / DSP_LLM_API_KEY / DSP_LLM_MODEL",
    };
  }
  const file = text(input.file) ?? text(env[MODEL_ENV.file]);
  if (file === undefined) return undefined;
  const scalars = readScalars(readFileSync(file, "utf8"));
  const pick = (suffix: string): string | undefined => text(scalars[`anthropic.${suffix}`]) ?? text(scalars[`spring.ai.anthropic.${suffix}`]);
  const url = pick("base-url");
  const key = pick("api-key");
  const name = pick("model");
  if (url === undefined || key === undefined || name === undefined) {
    throw new ModelConfigError(
      `「${file}」里没有完整的模型配置：需要 anthropic.base-url、anthropic.api-key、anthropic.model 三项（或 spring.ai.anthropic 下同样三项）`,
    );
  }
  // 备用模型认 kebab-case（与 base-url 一个写法），也认 Spring 宽松绑定里的驼峰
  const fallbackModel = pick("fallback-model") ?? pick("fallbackModel");
  const secretFlag = pick("secrets-ok") ?? pick("secretsOk");
  const timeout = (kebab: string, camel: string): number | undefined => parseTimeout(pick(kebab) ?? pick(camel), `「${file}」里的 anthropic.${kebab}`);
  return {
    baseUrl: url,
    apiKey: key,
    model: name,
    ...optional(pick("protocol"), fallbackModel, `「${file}」里的 anthropic.protocol`),
    ...timeoutsOf(timeout("timeout", "timeout"), timeout("connect-timeout", "connectTimeout"), timeout("idle-timeout", "idleTimeout")),
    ...(secretFlag === undefined ? {} : { secretsOk: secretFlag === "1" || secretFlag === "true" }),
    source: file,
  };
}
