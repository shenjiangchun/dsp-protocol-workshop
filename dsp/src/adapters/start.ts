/**
 * 命令行入口：起本机的协议工坊控制台。环境变量只在这里读，拼成装配选项交给控制台（变量一览见 platform/config.ts）。
 *
 *   npm run demo                                              # 监听 127.0.0.1:8787，离线规则版智能体
 *   npm run demo -- 9000                                      # 换端口
 *   npm run demo -- ../application-local.yml                  # 接模型网关：模型版智能体（读配置里的 anthropic 一节）
 *   DSP_LLM_CONFIG=… npm run demo                             # 同上，配置路径走环境变量；也可以用 DSP_LLM_BASE_URL / API_KEY / MODEL
 *   DSP_LLM_STYLE=sql npm run demo -- …yml                    # 对照组：让模型手写 <sql>，不用 <query>
 *   DSP_LLM_PROTOCOL=openai-responses DSP_LLM_FALLBACK_MODEL=sonnet npm run demo -- …yml   # 换线路协议、配备用模型（yml 里是 anthropic.protocol / fallback-model）
 *   DSP_MYSQL_URL=mysql://user:pass@127.0.0.1:3306/db npm run demo                        # 接 MySQL：服务、版本、审计、调用记录与定时租约存进库，重启之后还在
 *   DSP_ARTIFACT_DIR=./var/artifacts npm run demo                                        # 产物库落到目录：文件输出与上传的文件入参重启之后还在
 *   DSP_DIALOGUE=kernel npm run demo                                                      # 对话经 Keel 内核的命令账本：同一请求号重发拿回同一结果、同一人串行、可取消
 *   DSP_PLATFORM=intranet DSP_MYSQL_URL=… DSP_ARTIFACT_DIR=… npm run demo                 # 内网：用 src/platform/intranet/ 里对接上的实现
 *   DSP_SESSION_COOKIE=hwsso_login npm run demo                                          # 宿主契约：会话 Cookie 名换成平台单点登录的（默认 dsp_session）
 *   DSP_BASE_PATH=/dsp npm run demo                                                      # 宿主契约：挂在前缀后面（页面、接口、MCP 与下载链接都带它）
 *   DSP_TRUST_PROXY=1 npm run demo                                                       # 宿主契约：在可信反向代理之后（MCP 入口放开回环检查）
 *
 * 定时任务由真调度器到点触发（按协议里的 cron 与时区）；接了 MySQL 时多个本机实例共用一份租约，同一次触发只执行一次。
 * 密钥与数据库口令只从配置或环境变量读进内存，不打印。
 */
import { startConsole } from "./console/index.ts";
import { DEMO_PORT } from "./demo.ts";
import { loadPlatformCli, ModelConfigError } from "../platform/index.ts";
import type { FallbackInfo } from "../platform/ports.ts";

const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
const port = Number(args.find((arg) => /^\d+$/.test(arg)));
const configFile = args.find((arg) => !/^\d+$/.test(arg));

// 统一配置读取（决策 D157/D158）：进程环境变量 > 配置中心 > 外层 .env.<DEPLOY_ENV> > 外层 .env > 默认值
const loaded = await loadPlatformCli(process.env);
const cli = loaded.cli;
console.log(`  配置：${loaded.note.sources.join(" + ") || "只认环境变量"}${loaded.note.fallback === undefined ? "" : `（${loaded.note.fallback}）`}`);
const intranet = cli.platform.mode === "intranet";
const model = cli.platform.modelConfig;
const demoPort = Number.isInteger(port) && port > 0 ? port : DEMO_PORT;
const platform = {
  ...cli.platform,
  // 命令行给的 yml 路径优先于环境变量里的
  modelConfig: model === undefined || configFile === undefined ? model : { ...model, file: configFile },
  // 真的切到备用模型时在终端说一声：只有模型名与原因，不带密钥与请求内容
  onModelFallback: (info: FallbackInfo): void => {
    console.error(`  主模型不可用（${info.kind}${info.status === undefined ? "" : `，HTTP ${info.status}`}），这次改用备用模型 ${info.model}。`);
  },
  // 本机演示的出站白名单：放行这个服务上的演示接口，协议里的 http 步骤经真实的 HTTP 客户端访问它；环境变量里登记的也一并放行。
  // 内网的名单只在 DSP_OUTBOUND 里给
  outbound: intranet ? cli.platform.outbound : [`http://127.0.0.1:${demoPort}${cli.platform.basePath ?? ""}/demo-api/`, ...(cli.platform.outbound ?? [])],
};

const handle = await startConsole({
  port: demoPort,
  platform,
  dialogue: cli.dialogue,
  ...(cli.historyDays === undefined ? {} : { historyDays: cli.historyDays }),
  timing: {
    onFire: (result) => {
      // 只有任务号与结果，不带入参与数据
      if (result.outcome === "fired") console.log(`  定时触发 ${result.jobId}：已执行`);
      else if (result.outcome === "taken") console.log(`  定时触发 ${result.jobId}：别的节点已经执行了这一次，本节点跳过`);
      else console.error(`  定时触发 ${result.jobId}：${result.outcome === "late" ? "到点时已经太晚，跳过" : "没有执行"}${result.error === undefined ? "" : `（${result.error}）`}`);
    },
  },
}).catch((err: unknown) => {
  // 装不上就停下来说原因（模型配置读不全、内网模式缺库地址等），不要带着半截装配继续
  console.error(`起不来：${err instanceof ModelConfigError ? err.message : err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
});

const services = await handle.runtime.registry.listServices();
const scheduler = handle.state.scheduler;
const jobs = scheduler?.list().length ?? 0;
const storage = handle.storage;
const assembled = handle.state.platform;
const gatewayModel = assembled.model;
console.log("");
console.log("  协议工坊 · 协议化数据服务（本机演示）");
const prefix = cli.platform.basePath ?? "";
console.log(`  页面：${handle.url}${prefix}/console/`);
console.log(`  接口：${handle.url}${prefix}/v1/…    MCP：${handle.url}${prefix}/mcp`);
if (intranet) {
  console.log(`  对接：内网模式。还没对接的端口（用到即报未对接）${assembled.pending.length === 0 ? "：无" : ""}`);
  for (const item of assembled.pending) console.log(`        · ${item}`);
} else {
  console.log("  演示账号：alice（管理员，令牌 alice-token）· bob（销售）· carol（评审）");
}
console.log(`  存储：${storage.kind === "memory" ? "内存（重启之后演示数据重新种一遍）" : `MySQL ${storage.version}（${storage.tables.join("、")}）`}`);
console.log(`  定时：真调度器在计时，已登记 ${jobs} 个任务。`);
console.log(`  出站：${assembled.outbound === undefined ? "没有配白名单，http 步骤一律被拒" : `放行 ${assembled.outbound.size()} 个地址前缀（${intranet ? "DSP_OUTBOUND" : `含 ${handle.url}${prefix}/demo-api/`}）；http 步骤经真实客户端访问`}。`);
console.log(`  大模型：${gatewayModel === undefined ? "没有配置模型，协议里的 llm 步骤不能编译；智能体是离线规则版" : "llm 步骤已接模型网关（别名 default）"}。`);
console.log(`  对话：${handle.state.kernelPort === undefined ? `直接调用智能体${handle.state.dialogueNote === undefined ? "（设 DSP_DIALOGUE=kernel 经内核账本）" : `：${handle.state.dialogueNote}`}` : "经 Keel 内核的命令账本（幂等、串行、可取消）"}。`);
console.log(`  已装配 ${services.length} 个数据服务；${storage.kind === "memory" ? "数据与调用历史是编造的。" : intranet ? "" : "库里原有的服务都在，演示数据只在库为空时种过一次。"}${gatewayModel?.line ?? "智能体是离线规则版，没有接模型网关。"}`);
console.log("  按 Ctrl+C 停止。");
console.log("");

let closing = false;
const stop = (): void => {
  if (closing) return;
  closing = true;
  void handle.close().finally(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
