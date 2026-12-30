/**
 * 模型网关连通性检查：读配置 → 发两句最短的话 → 报告状态、时延、token 用量与网关回报的模型名。
 * 按配置的线路协议走；配了备用模型时也单独探一次它。
 *
 * 用法：npm run model:check -- [yml 路径]。不配置时说明怎么配。密钥不打印。
 * 接上模型前先跑它：不通就不用往下试协议生成的。
 */
import { createMessagesClient, gatewayEndpoint, ModelGatewayError } from "./model-gateway/client.ts";
import type { CompleteResult, MessagesClient } from "./model-gateway/client.ts";
import { ModelConfigError, resolveModelConfig } from "./model-gateway/config.ts";
import type { ModelConfig } from "./model-gateway/config.ts";

interface Probe {
  label: string;
  system: string;
  say: string;
}

const PROBES: Probe[] = [
  { label: "最短应答", system: "你是连通性检查的应答器。只回复两个大写字母：OK", say: "ping" },
  { label: "模型自述", system: "用一行回答，不要解释。", say: "你是什么模型？只写模型名称和版本。" },
];

const OK = " … 通（";
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} 秒`;

async function probe(client: MessagesClient, item: Probe, configured: string): Promise<string> {
  let result: CompleteResult;
  try {
    result = await client.complete({ system: item.system, messages: [{ role: "user", content: item.say }], maxTokens: 64, temperature: 0 });
  } catch (error) {
    const reason = error instanceof ModelGatewayError ? `${error.kind}：${error.message}` : String(error);
    return `${item.label} … 不通（${reason}）`;
  }
  const reply = result.text.replace(/\s+/g, " ").trim().slice(0, 120);
  const served = result.model === undefined || result.model === configured ? "" : `，网关回报模型 ${result.model}`;
  const usage = `输入 ${result.tokensIn} / 输出 ${result.tokensOut} token`;
  return `${item.label} … 通（${seconds(result.elapsedMs)}，${usage}，stop=${result.stopReason || "?"}${served}）→「${reply}」`;
}

/** 只探一个模型、不切备用：带上备用模型去探，主模型挂了会被备用模型悄悄顶上，看不出主模型通不通。探活默认 60 秒；配置里给了超时按配置。 */
const clientFor = (config: ModelConfig, model: string): MessagesClient =>
  createMessagesClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model,
    protocol: config.protocol,
    timeoutMs: config.timeoutMs ?? 60_000,
    ...(config.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: config.connectTimeoutMs }),
    ...(config.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: config.idleTimeoutMs }),
  });

async function main(): Promise<number> {
  let config: ModelConfig | undefined;
  try {
    config = resolveModelConfig({ file: process.argv[2] });
  } catch (error) {
    console.log(error instanceof ModelConfigError ? error.message : String(error));
    return 2;
  }
  if (config === undefined) {
    console.log("没有找到模型配置。两种配法任选其一：");
    console.log("  1) 环境变量：DSP_LLM_BASE_URL、DSP_LLM_API_KEY、DSP_LLM_MODEL（可选：DSP_LLM_PROTOCOL 线路协议、DSP_LLM_FALLBACK_MODEL 备用模型、DSP_LLM_TIMEOUT / DSP_LLM_CONNECT_TIMEOUT / DSP_LLM_IDLE_TIMEOUT 三项超时）");
    console.log("  2) 一份 yml：npm run model:check -- <路径>，或设 DSP_LLM_CONFIG=<路径>；读其中的 anthropic.base-url / api-key / model（可选：protocol、fallback-model、timeout、connect-timeout、idle-timeout）");
    return 2;
  }
  const protocol = config.protocol ?? "anthropic";
  console.log("模型网关连通性检查");
  console.log(`  配置来源：${config.source}`);
  console.log(`  线路：${protocol}（${gatewayEndpoint(config.baseUrl, config.protocol)}）`);
  console.log(`  密钥：已读到（长度 ${config.apiKey.length}，不显示）`);
  console.log(`  模型：${config.model}${config.fallbackModel === undefined ? "" : `，备用 ${config.fallbackModel}`}`);
  const timeoutNotes = [
    config.timeoutMs === undefined ? undefined : `总时限 ${config.timeoutMs / 1000} 秒`,
    config.connectTimeoutMs === undefined ? undefined : `连接 ${config.connectTimeoutMs / 1000} 秒`,
    config.idleTimeoutMs === undefined ? undefined : `空闲 ${config.idleTimeoutMs / 1000} 秒`,
  ].filter((item): item is string => item !== undefined);
  if (timeoutNotes.length > 0) console.log(`  超时：${timeoutNotes.join("，")}`);
  const client = clientFor(config, config.model);
  const lines: string[] = [];
  for (const item of PROBES) {
    const line = await probe(client, item, config.model);
    console.log("  " + line);
    lines.push(line);
  }
  if (!lines.every((line) => line.includes(OK))) {
    console.log("结论：不通。先解决上面的原因，再试协议生成。");
    return 1;
  }
  if (config.fallbackModel !== undefined) {
    // 备用模型单独探一次：它平时不用，配错了要到主模型出问题那天才发现
    const first = PROBES[0]!;
    const line = await probe(clientFor(config, config.fallbackModel), { ...first, label: "备用模型" }, config.fallbackModel);
    console.log("  " + line);
    if (!line.includes(OK)) {
      console.log("结论：主模型通，但备用模型不通。主模型出问题时没有退路，先把备用模型修好。");
      return 1;
    }
  }
  console.log("结论：通。可以在控制台里接真实模型了。");
  return 0;
}

process.exitCode = await main();
