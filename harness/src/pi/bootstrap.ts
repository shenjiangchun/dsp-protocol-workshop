// 会话装配：把内核接到 pi-coding-agent 上。照 Piora 的 startRpcSession，
// 区别是把“哪些扩展与技能进入运行”从目录扫描换成一份显式的加载计划。
// 这里不决定用哪套凭据存储、哪套会话存储：运行时与会话管理器由接入方给出，内核只负责关掉自动发现、装上看门狗。

import {
  SessionManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
  type AgentSession,
  type AgentSessionServices,
  type InlineExtension,
  type ModelRuntime,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { budgetSkills, resolvePlan, skillsSection, type BudgetedSkills, type Planned, type ResolvedPlan, type SkillSummary } from "../load/plan.ts";
import { DEFAULT_STALL_CONFIG, installStallGuard, type StallConfig, type StallNote } from "../recovery/stall-guard.ts";
import { toToolDefinitions, type PlatformTool } from "./tools.ts";
import { assertNoToolClash } from "../load/extensions.ts";
import type { ExtensionRegistry } from "../load/extensions.ts";

export interface KernelServicesOptions {
  cwd: string;
  agentDir?: string;
  settings?: SettingsManager;
  modelRuntime?: ModelRuntime;
  /** 基础系统提示词：角色、边界、协议规范。 */
  systemPrompt: string;
  /** 显式加载计划里的扩展。自动发现一律关掉：只有这里启用的会被加载。 */
  extensions?: readonly Planned<InlineExtension>[];
  /** 进提示词的技能清单；进之前过预算。技能全文由模型按路径自己读。 */
  skills?: readonly SkillSummary[];
  stall?: StallConfig;
  onStall?: (note: StallNote) => void;
}

export interface KernelServices {
  services: AgentSessionServices;
  /** 解析之后的扩展计划：加载了哪些、停用了哪些。 */
  plan: ResolvedPlan<InlineExtension>;
  skills: BudgetedSkills;
}

/** 建立绑定到工作目录的运行时服务，并给模型运行时装上停顿看门狗。 */
export async function createKernelServices(options: KernelServicesOptions): Promise<KernelServices> {
  // 启用的项加载不了就起不来：宁可起不来，不要悄悄少一道守卫。
  const plan = await resolvePlan(options.extensions ?? []);
  const skills = budgetSkills(options.skills ?? []);
  const services = await createAgentSessionServices({
    cwd: options.cwd,
    ...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
    ...(options.settings === undefined ? {} : { settingsManager: options.settings }),
    ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
    resourceLoaderOptions: {
      noExtensions: true,
      extensionFactories: plan.enabled,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: options.systemPrompt,
      ...(skills.included.length > 0 ? { appendSystemPrompt: [skillsSection(skills.included)] } : {}),
    },
  });
  installStallGuard(services.modelRuntime, options.stall ?? DEFAULT_STALL_CONFIG, options.onStall);
  return { services, plan, skills };
}

export interface OpenSessionOptions {
  services: AgentSessionServices;
  model?: Model<Api>;
  /** 会话存储。缺省在内存里；接入方可以换成自己的实现。 */
  sessionManager?: SessionManager;
  /** 平台工具。SDK 的内置工具一律不带。 */
  tools?: readonly PlatformTool[];
  /** 经扩展宿主登记的工具（见 load/extensions.ts）：与直接给的 tools 合在一起，名字撞了就报错。 */
  extensions?: ExtensionRegistry<PlatformTool>;
  /** 此刻可用的工具名，来自能力集。 */
  activeTools?: readonly string[];
}

/** 打开一个会话：SDK 的内置工具一个都不带，只启用平台工具里在能力集之内的那些。 */
export async function openSession(options: OpenSessionOptions): Promise<AgentSession> {
  const activeTools = [...(options.activeTools ?? [])];
  // 直接连同扩展带来的工具合成一张表：交给 SDK 的与能力集看到的必须是同一份
  const tools = [...(options.tools ?? []), ...(options.extensions?.tools() ?? [])];
  if (options.extensions !== undefined) assertNoToolClash(options.extensions, options.tools ?? []);
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.descriptor.name)) throw new Error(`工具“${tool.descriptor.name}”重复：交给内核的工具表里名字必须唯一`);
    seen.add(tool.descriptor.name);
  }
  const { session } = await createAgentSessionFromServices({
    services: options.services,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(),
    ...(options.model === undefined ? {} : { model: options.model }),
    // SDK 的 tools 是一份允许名单：名单上没有的工具（包括内置的 read、bash 等）不会被启用。
    // noTools: "all" 连平台工具也会被挡在外面，所以只在确实没有可用工具时才用它。
    ...(activeTools.length > 0 ? { tools: activeTools } : { noTools: "all" as const }),
    customTools: toToolDefinitions(tools),
  });
  return session;
}
