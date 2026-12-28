/**
 * 模型网关的装配：两种模式共用。配置给了就接（客户端、llm 步骤用的端口、给对话智能体的说明），没给就是没接模型。
 *
 * 平台事实（资料 B）：平台网关有三种线路协议（Anthropic Messages 默认、OpenAI Chat Completions、OpenAI Responses）；
 * 别名 opus、sonnet、haiku 映射到平台模型；只有主备两级切换；错误按状态码与消息字符串判定。
 * 网关地址、鉴权头、别名映射这些细节在 model-gateway/ 里改；这里不认识它们。
 */
import { createMessagesClient } from "./model-gateway/client.ts";
import { resolveModelConfig } from "./model-gateway/config.ts";
import { createGatewayLlmPort } from "./model-gateway/llm-port.ts";
import type { ModelConfig } from "./model-gateway/config.ts";
import type { PlatformOptions } from "./config.ts";
import type { LlmPort } from "./ports.ts";
import type { PlatformModel } from "./types.ts";

/** llm 步骤每次调用的输出 token 上限。 */
const STEP_MAX_TOKENS = 1500;

export interface AssembledModel {
  llm: LlmPort;
  info: PlatformModel;
}

/** 启动时打印的一句：模型、线路、主机、备用模型。不带密钥。 */
export function modelLine(config: ModelConfig, style: PlatformModel["style"]): string {
  let host = "网关";
  try {
    host = new URL(config.baseUrl).host;
  } catch {
    // 地址不是标准的 URL：不显示
  }
  const route = [
    config.protocol !== undefined && config.protocol !== "anthropic" ? `${config.protocol} 线路` : "",
    config.fallbackModel === undefined ? "" : `备用 ${config.fallbackModel}`,
  ].filter(Boolean).join("，");
  return `智能体是模型版：${config.model}（经 ${host}${route === "" ? "" : `，${route}`}），sql 步骤${style === "query" ? "用 <query> 声明" : "手写 <sql>"}；写出来的协议同样要过编译器。`;
}

/** 配置写了却读不出来时抛 ModelConfigError：不要悄悄退回离线版，由命令行入口停下来报原因。 */
export function assembleModel(options: PlatformOptions): AssembledModel | undefined {
  if (options.modelConfig === undefined) return undefined;
  const config = resolveModelConfig(options.modelConfig);
  if (config === undefined) return undefined;
  const style = options.llmStyle ?? "query";
  const client = createMessagesClient(options.onModelFallback === undefined ? { ...config } : { ...config, onFallback: options.onModelFallback });
  return {
    llm: createGatewayLlmPort({ default: { client, maxTokens: STEP_MAX_TOKENS } }),
    info: { client, model: config.model, style, ...(config.secretsOk === undefined ? {} : { secretsOk: config.secretsOk }), line: modelLine(config, style) },
  };
}
