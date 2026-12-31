/**
 * 离线规则版智能体的类型：模板槽位、页面带回的草稿、一轮对话与完成的结果。
 * 页面统一从 ../types.ts 引类型，那里原样再导出这里的内容。
 */
import type { CompatView, IssueView, PreviewView } from "../types.ts";

export type TemplateId = "regionSummary" | "customerRank" | "crmActivity" | "contactDetail";

/** 模板的槽位：离线智能体从对话里认出来的修改落在这里，渲染器按它生成 XML。 */
export interface Mods {
  name?: string;
  description?: string;
  monthsDefault?: number;
  monthsRange?: string;
  daysDefault?: number;
  region?: boolean;
  customer?: boolean;
  keyword?: boolean;
  topN?: number;
  sort?: { field: string; desc: boolean };
  attainment?: boolean;
  apiPath?: string;
  rate?: string;
  mcp?: boolean;
  schedule?: { cron: string; args: Record<string, string> };
  cache?: string | false;
}

/** 页面保存的草稿：每次对话原样带回。 */
export interface Draft {
  template?: TemplateId;
  /** 修改已有服务时是它的标识。 */
  serviceId?: string;
  mods: Mods;
  /** 模型版智能体用的：当前这版协议，下一轮在它的基础上改。 */
  xml?: string;
  /** 模型版智能体用的：最近几轮对话的摘要。 */
  history?: HistoryEntry[];
  /** 本次需求锁定的数据源（决策 D162）：创建/修改期间不变；换范围是显式操作，会清掉草稿与上下文。 */
  datasourceIds?: readonly string[];
  /** 澄清问题的答案（决策 D163）：id → 单值或数组，下一轮带回。 */
  answers?: Record<string, string | string[]>;
  /** 已经问过的澄清轮数（决策 D163）：上限 3，超过按已给信息生成。确认轮不计入（D187）。 */
  clarifyRounds?: number;
  /** 上一轮在等用户确认是否生成数据服务（决策 D187）；确认轮不占澄清轮次。 */
  awaitingGenerateConfirm?: boolean;
  /** 等待确认的原始诉求（D187）：用户确认后据此直接生成，选不用则据此回答。 */
  pendingRequest?: string;
}

/** 对话历史里的一条；智能体那一侧只留做了什么，不留整段协议。 */
export interface HistoryEntry {
  role: "user" | "agent";
  text: string;
}

/** 一轮建服务的对话记录（决策 D156：页面可回看的会话历史）。 */
export interface ConversationTurn {
  at: string;
  message: string;
  reply: string;
  xml?: string;
  serviceId?: string;
}

/** 澄清问题（决策 D163）：模型缺关键信息时先问，不猜。 */
export interface ClarifyQuestion {
  /** 本轮内唯一，答案按 id 回传。 */
  id: string;
  /** 给用户看的问题。 */
  question: string;
  kind: "single" | "multi" | "text";
  options?: ReadonlyArray<{ value: string; label: string; description?: string }>;
  required: boolean;
  /** 为什么要问：一句话，给用户判断。 */
  reason?: string;
  /** confirm 表示“是否根据当前诉求生成数据服务”的确认问题（决策 D187）；不占澄清轮次。 */
  purpose?: "clarify" | "confirm";
}

export interface AgentInfo {
  kind: "offline" | "model";
  /** 页面上的标签。 */
  label: string;
  /** 一句话说明。 */
  description: string;
  /** sql 步骤教的是 <query> 还是手写 <sql>。 */
  style?: "query" | "sql";
  model?: string;
}

export interface SpecLine {
  k: string;
  v: string;
}

export interface Change {
  kind: "add" | "del" | "mod";
  where: "meta" | "inputs" | "flow" | "outputs" | "expose" | "tests";
  id: string;
  what: string;
  before?: string;
  after?: string;
}

export interface ConverseView {
  /** 智能体的回复。 */
  reply: string;
  draft: Draft;
  /** 这一轮认出的修改，每条一句话。 */
  understood: string[];
  /** 没看懂的分句。 */
  missed: string[];
  /** 可以接着说的建议。 */
  suggestions: string[];
  /** 生成的协议；没认出要做什么时为空。 */
  xml?: string;
  /** 我理解的需求。 */
  spec?: SpecLine[];
  /** 相对目标服务现有最新版本的改动。 */
  changes?: Change[];
  preview?: PreviewView;
  /** 新建服务，还是给已有服务出新版本。 */
  mode?: "create" | "upgrade";
  /** 已有服务的当前版本号；新建时为空。 */
  baseVersion?: number;
  /** need_input 时问用户的问题（决策 D163）；confirm_generate 是未明确要求生成时的确认卡片（D187）。 */
  status?: "ok" | "need_input" | "confirm_generate";
  questions?: readonly ClarifyQuestion[];
}

/**
 * 一个可能重复的已有服务。新建服务保存前提示“可能已有相似的服务”，规则见 registry/similar.ts。
 */
export interface SimilarView {
  serviceId: string;
  name: string;
  /** 相似度，0 到 1。 */
  score: number;
  /** 为什么像：一句话。 */
  reason: string;
  /** 命中的信号，每条一句话。 */
  signals: string[];
  /** 已有服务的状态与版本号。 */
  status?: string;
  version?: number;
}

export interface FinishView {
  serviceId: string;
  name: string;
  version: number;
  mode: "create" | "upgrade";
  activatable: boolean;
  issues: IssueView[];
  warnings: IssueView[];
  compat?: CompatView;
  needsSecondPerson: boolean;
  /** 下一步该做什么，一句话。 */
  next: string;
  /** 新建服务时：注册表里已有的、和它相似的服务（保存之前算的，不含它自己）。没有相似的不带这一项。 */
  similar?: SimilarView[];
}
