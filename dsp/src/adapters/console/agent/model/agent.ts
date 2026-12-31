/**
 * 模型版智能体：接了模型网关时的实现。
 *
 * 环境信息 + 当前协议 → 模型写协议 → 真编译器编译 → 用默认入参试运行 → 有错就把问题喂回去让它改（最多几轮）
 * → 与离线版同一种视图。页面不区分它和离线规则版；判对错的永远是编译器和试运行，模型只负责写和改。
 */
import { DspError } from "../../../../core/errors.ts";
import type { Issue } from "../../../../core/errors.ts";
import { createCompiler } from "../../../../adapters/compiler.ts";
import type { Product } from "../../../../core/types.ts";
import type { Table } from "../../../../core/table.ts";
import type { CompleteResult, MessagesClient, ModelGatewayFailure } from "../../../../platform/ports.ts";
import { allSteps } from "../../../../protocol/graph.ts";
import { ruleOf } from "../../../../protocol/model.ts";
import { canonicalXml } from "../../../../xml/canonical.ts";
import type { Compiler, CompileResult } from "../../../../runtime-contract.ts";
import type { Principal } from "../../../../core/types.ts";
import { latestOf } from "../../services.ts";
import type { ConsoleAgent, ConsoleState } from "../../state.ts";
import type { AgentInfo, ConverseView, Draft, HistoryEntry } from "../../types.ts";
import type { CheckEnv } from "../../../../protocol/rules.ts";
import { loadXml, previewOf } from "../../views.ts";
import { diffXml } from "../diff.ts";
import { carryTests, staleTests } from "../index.ts";
import type { StaleTest } from "../index.ts";
import { catalogText, datasourceIdsText, dimensionText, externalText, MAX_HISTORY, retrievalText, servicesText, toolText, turnText } from "./context.ts";
import { describe, suggestFor } from "./describe.ts";
import { ASKED, apiNotWanted, missingDelivery, missingExposure, unwantedExposure } from "./expose.ts";
import { generate } from "./generate.ts";
import type { Completer, GenerateResult, ProgressEvent } from "./generate.ts";
import { systemPrompt } from "./prompt.ts";
import type { PromptStyle } from "./reference.ts";
import { historyEntry } from "./reply.ts";

export interface ModelAgentOptions {
  client: MessagesClient;
  model: string;
  /** sql 步骤教 <query>（默认）还是手写 <sql>。 */
  style?: PromptStyle;
  /** 最多让它按编译器与试运行的反馈改几轮；默认 3。 */
  maxRepairs?: number;
  /** 输出 token 上限；默认 8000。协议有长有短，太小会被截断。 */
  maxTokens?: number;
  /** 每生成一次之后回调（评测与日志用）。 */
  onGeneration?: (summary: GenerationSummary) => void;
}

/** 一次生成的经过：几轮、第一次行不行、最终行不行、花了多少。 */
export interface GenerationSummary {
  rounds: number;
  /** 第一轮就编译通过。 */
  firstCompiled: boolean;
  /** 第一轮就编译通过并试运行通过，没让它改。 */
  firstClean: boolean;
  /** 最终编译通过。 */
  compiled: boolean;
  /** 最终用默认入参试运行通过。 */
  ran: boolean;
  tokensIn: number;
  tokensOut: number;
  elapsedMs: number;
  /** 最终协议里 sql 步骤的写法：声明式几个、手写几个。 */
  querySteps: number;
  sqlSteps: number;
  /** 试运行通过后提醒过模型检查结果（整列为空、零行这类编译器看不出的可疑之处）。 */
  reminded: boolean;
}

const DEFAULT_MAX_TOKENS = 8000;
/** 推理打开时的输出预算（D166）：推理 token 计入输出上限，预算要给推理留出空间，否则正文被截断成空。 */
const THINKING_MAX_TOKENS = 12000;
/** 空数组常量：避免每次调用都新建。 */
const NO_HISTORY: HistoryEntry[] = [];
const NONE: string[] = [];
const NO_ISSUE: Issue[] = [];
const NONE_STALE: StaleTest[] = [];
/** 结果可疑之处最多列几条。 */
const MAX_NOTES = 6;
/** 两份协议只差排版空白（缩进、换行、属性间的空格）：视为没有改动；字符串与正文里的空白参与比较（决策 D175）。 */
const sameProtocol = (a: string, b: string): boolean => {
  const ca = canonicalXml(a);
  const cb = canonicalXml(b);
  if (ca !== undefined && cb !== undefined) return ca === cb;
  // 解析不了（不该发生）：退回旧整篇折叠
  return a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
};

/** 认模型网关的失败：按错误的形状认（name 与 kind），不引用网关实现里的类。 */
function isGatewayFailure(err: unknown): err is ModelGatewayFailure {
  return err instanceof Error && err.name === "ModelGatewayError" && typeof (err as ModelGatewayFailure).kind === "string";
}

/** 模型网关的失败翻译成一句话；不带任何请求内容。 */
function modelError(err: ModelGatewayFailure): DspError {
  let message: string;
  let hint: string;
  switch (err.kind) {
    case "timeout":
      message = "模型网关在时限内没有返回";
      hint = "稍后重试；一直这样就把模型配置里的超时调大";
      break;
    case "network":
      message = "连不上模型网关";
      hint = "检查模型网关的地址与网络";
      break;
    case "empty":
      message = "模型返回了空内容";
      hint = "把要求说得更具体一点，或者重试";
      break;
    case "protocol":
      message = "模型网关的响应格式不对";
      hint = "检查模型配置里的 protocol 与网关实际提供的线路是否一致（anthropic、openai-chat、openai-responses）";
      break;
    case "unavailable":
      message = `模型网关暂时不可用（HTTP ${err.status ?? "?"}）`;
      hint = "限流、过载或超时：稍后重试；频繁出现就在模型配置里配一个备用模型";
      break;
    default:
      message = `模型网关返回了错误（HTTP ${err.status ?? "?"}）`;
      hint = "检查模型名与密钥是否有权限；网关日志里有详情";
  }
  return new DspError({ code: "TOOL", message: `${message}：${err.message}`, hint }, { cause: err });
}

/** 这一轮要改的服务：最新版本号与它的 XML。 */
interface Target {
  id: string;
  name: string;
  version: number;
  xml?: string;
}

/** 数据源范围收口（决策 D162）：过滤校验环境——范围外的数据源直接「未登记」拒绝；表按 tableDatasources 映射过滤（环境没给映射时靠数据源检查兜底）。 */
function scopeEnv(env: CheckEnv, range: readonly string[]): CheckEnv {
  const allowed = new Set(range);
  const tableDs = env.tableDatasources;
  return {
    ...env,
    datasources: new Map([...env.datasources].filter(([id]) => allowed.has(id))),
    registeredTables: new Map([...env.registeredTables].filter(([table]) => {
      const ds = tableDs?.get(table);
      return ds === undefined || allowed.has(ds);
    })),
  };
}

async function targetOf(state: ConsoleState, id: string | undefined): Promise<Target | undefined> {
  if (id === undefined) return undefined;
  const service = await state.runtime.registry.get(id);
  if (service === undefined) return undefined;
  const latest = latestOf(await state.runtime.registry.listVersions(service.id));
  return { id: service.id, name: service.name, version: latest?.version ?? 0, xml: latest?.xml };
}

/** 一次试运行的结论：拦得住的问题，和跑通了但结果可疑的地方。 */
interface DryRun {
  xml: string;
  issues: Issue[];
  notes: string[];
  /** 跑通时的产物（决策 D160：表格结果作为样例附在回复里，机密/秘密级不附）。 */
  outputs?: Record<string, Product>;
}

const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === "";

/**
 * 跑通了但结果可疑：输出里整列都是空值，或者一行都没有。编译器看不出这类问题——
 * 只取了当期一期时 lag 取不到上一期、分组之后引用了被聚合掉的列、关联键对不上，跑出来都是整列为空。
 */
function suspectNotes(xml: string, outputs: Record<string, Product>): string[] {
  const notes: string[] = [];
  const seen: unknown[] = [];
  for (const [name, product] of Object.entries(outputs)) {
    if (product.type !== "table" || seen.includes(product.value)) continue;
    seen.push(product.value);
    const table = product.value as Table;
    if (table.rows.length === 0) {
      notes.push(`输出 ${name} 用默认入参试运行出来是 0 行`);
      continue;
    }
    for (const column of table.columns) {
      if (table.rows.every((row) => isEmpty(row[column.name]))) notes.push(`输出 ${name} 的列 ${column.name} 在所有行里都是空值`);
    }
  }
  return notes.slice(0, MAX_NOTES);
}

/** 用默认入参试运行：编译过了不等于跑得通，跑得通也不等于结果对。调试运行不写调用记录。 */
async function dryRun(state: ConsoleState, xml: string, principal?: Principal): Promise<DryRun> {
  // 试运行身份（决策 D167）：页面创建流程用登录用户的身份试运行，权限判定与页面「调试」一致；没给按 owner debug 兜底（本机演示）
  const result = await state.runtime.runDebug({ xml, inputs: {}, ...(principal === undefined ? {} : { principal }) });
  if (result.status === "ok") return { xml, issues: NO_ISSUE, notes: suspectNotes(xml, result.outputs), outputs: result.outputs };
  if (result.status === "invalid") {
    return { xml, issues: result.issues.length > 0 ? result.issues : [{ code: "INPUT", message: "用默认入参调用时入参校验没通过", hint: "给每个入参写默认值，或者去掉 required" }], notes: NONE };
  }
  if (result.status === "cancelled") return { xml, issues: NO_ISSUE, notes: NONE };
  const error = result.trace?.error;
  return {
    xml,
    issues: [{ code: (error?.code ?? "TOOL") as Issue["code"], message: error?.message ?? "试运行失败", ...(error?.hint === undefined ? {} : { hint: error.hint }), ...(error?.stepId === undefined ? {} : { stepId: error.stepId }) }],
    notes: NONE,
  };
}

/**
 * 试运行结果的样例（决策 D160）：表格给前 3 行；文件与文本只报产物类型。超过 600 字截断。
 * 这是给调用方看的数据，不进提示词，也不会被模型回传（机密/秘密级的协议不附，只在调试面板看）。
 */
function sampleText(outputs: Record<string, Product>): string | undefined {
  const lines: string[] = [];
  for (const [name, product] of Object.entries(outputs)) {
    if (product.type !== "table") {
      lines.push(`- ${name}：${product.type === "file" ? "文件产物" : "文本/JSON 产物"}`);
      continue;
    }
    const table = product.value as Table;
    const head = table.columns.map((column) => column.name).join("、");
    const rows = table.rows.slice(0, 3).map((row) => table.columns.map((column) => String(row[column.name] ?? "")).join("、"));
    lines.push(`- ${name}：${table.rows.length} 行（列：${head}）`);
    if (rows.length > 0) lines.push(...rows.map((row) => `    ${row}`));
  }
  const text = lines.join("\n");
  return lines.length === 0 ? undefined : `试运行结果样例（默认入参，前 3 行）：\n${text}`.slice(0, 600);
}

/** 视图里与协议无关的那几样：回复、做了什么、没做什么、历史。 */
interface Outcome {
  reply: string;
  understood: string[];
  missed: string[];
  history: HistoryEntry[];
}

export function createModelAgent(options: ModelAgentOptions): ConsoleAgent {
  const style: PromptStyle = options.style ?? "query";
  const system = systemPrompt(style);
  const info: AgentInfo = {
    kind: "model",
    style,
    model: options.model,
    label: `模型版 · ${options.model}`,
    description: `接了模型网关（${options.model}）。模型按环境里的数据源、表与列写协议，编译器把关；写错了把问题喂回去让它改。`,
  };
  const complete: Completer = async (messages, onText, onThinking, signal) => {
    try {
      return await options.client.complete({
        system,
        messages,
        ...(signal === undefined ? {} : { signal }),
        // 推理打开时上调输出预算：推理 token 计入上限，否则长推理会把正文截断成空（D166）
        maxTokens: options.maxTokens ?? THINKING_MAX_TOKENS,
        temperature: 0.2,
        // 推理过程也打开（决策 D166）：流式可见、结果带 thinking，与正文分开不参与解析
        thinking: true,
        ...(onText === undefined ? {} : { onText }),
        ...(onThinking === undefined ? {} : { onThinking }),
      });
    } catch (err: unknown) {
      if (isGatewayFailure(err)) throw modelError(err);
      throw err;
    }
  };

  /** 一版协议 → 页面视图：编译、预览、人话说明；是已有服务就再给出相对最新版本的改动。keep 是草稿里要接着带回去的字段（数据源范围，D181）。 */
  const present = async (state: ConsoleState, xml: string, target: Target | undefined, outcome: Outcome, compiler?: Compiler, keep?: Pick<Draft, "datasourceIds">): Promise<ConverseView> => {
    const compiled = await (compiler ?? state.compiler).compile(xml);
    const doc = loadXml(xml).doc;
    return {
      reply: outcome.reply,
      draft: { mods: {}, xml, history: outcome.history, ...(target === undefined ? {} : { serviceId: target.id }), ...(keep?.datasourceIds === undefined ? {} : { datasourceIds: keep.datasourceIds }) },
      understood: outcome.understood,
      missed: outcome.missed,
      suggestions: suggestFor(doc),
      xml,
      ...(doc === undefined ? {} : { spec: describe(doc) }),
      preview: previewOf(xml, { errors: compiled.errors ?? [], warnings: compiled.warnings ?? [], facts: compiled.plan?.facts }),
      mode: target === undefined ? "create" : "upgrade",
      changes: target === undefined ? [] : diffXml(target.xml, xml),
      ...(target === undefined ? {} : { baseVersion: target.version }),
    };
  };

  async function converse(state: ConsoleState, message: string, draft: Draft, onProgress?: (event: ProgressEvent) => void, principal?: Principal, signal?: AbortSignal): Promise<ConverseView> {
    const text = message.trim();
    const services = await state.runtime.registry.listServices();
    // 这一轮给谁改：页面点名的服务 > 当前草稿所属的服务 > 这句话里点名的服务
    const draftId = draft.xml === undefined ? undefined : loadXml(draft.xml).doc?.id;
    const named = text === "" ? undefined : services.find((service) => service.enabled && (text.includes(service.name) || text.includes(service.id)));
    const target = await targetOf(state, draft.serviceId ?? draftId ?? named?.id);
    const history = draft.history ?? NO_HISTORY;

    // 从详情页进来：先把当前版本摆出来，不动模型
    if (text === "") {
      if (target?.xml === undefined) {
        return { reply: "这个服务还没有可用的版本。直接说要做什么，我来写协议。", draft, understood: [], missed: [], suggestions: suggestFor(undefined) };
      }
      return present(state, target.xml, target, {
        reply: `这是「${target.name}」最新版本（v${target.version}）的协议。说改哪里，我在它的基础上改；改完先调试，满意再完成。`,
        understood: [],
        missed: [],
        history,
      }, undefined, draft);
    }

    const current = draft.xml ?? target?.xml;
    const note = target === undefined ? "这是之前一起写的草稿，还没保存；在它的基础上改。" : `这是「${target.name}」的最新版本（v${target.version}）；保持它的 id，只改要求里说到的地方。`;
    // 数据源范围（决策 D162）：检索、环境信息、编译校验都收口到范围内；换范围由页面显式操作并清空草稿
    const range = draft.datasourceIds;
    const allIds = [...state.env.datasources.keys()];
    // 语义检索（决策 D161/D164）：按范围召回相关资产；不可用/超时回退全量目录，回复里说明
    let retrievalSection = "";
    let retrievalFallback = false;
    const retrieval = state.retrieval;
    if (retrieval !== undefined && retrieval.available()) {
      try {
        const result = await retrieval.retrieve({ query: text, datasourceIds: range ?? allIds, topK: 10 });
        const allowed = new Set(range ?? allIds);
        retrievalSection = retrievalText(result.items.filter((item) => allowed.has(item.datasourceId)));
      } catch {
        retrievalFallback = true;
      }
    } else {
      retrievalFallback = true;
    }
    // 澄清（决策 D163）：answers 回传、澄清轮次上限 3——超了必须直接给协议
    const forced = (draft.clarifyRounds ?? 0) >= 3;
    const answersText = draft.answers === undefined || Object.keys(draft.answers).length === 0
      ? ""
      : `\n\n用户对上一轮澄清问题的回答：\n${Object.entries(draft.answers).map(([id, value]) => `- ${id}：${Array.isArray(value) ? value.join("、") : value}`).join("\n")}`;
    const request = turnText({
      // 环境信息：检索命中了用召回资产（替代全量清单）；没命中或不可用回退全量目录（决策 D161/D164/S10）
      environment: [retrievalSection !== "" ? `${retrievalSection}\n\n${datasourceIdsText(state.env, range)}\n\n${dimensionText()}\n\n${externalText(state.env)}` : (state.catalog === undefined ? catalogText(state.now(), state.env, range) : await state.catalog(state.now(), range)), toolText(state.env), await servicesText(state)].join("\n"),
      ...(current === undefined ? {} : { current: { xml: current, note } }),
      history,
      message: text + answersText + (forced ? "\n\n（此前已经澄清过 3 轮，这一轮必须直接给出完整协议；还没确认的地方写进 notDone。）" : ""),
    });
    // 编译之外再守一条：这个服务已有的验收用例会原样带过来，步骤 id 被改名它们就跑不了。用户没要求改步骤名，让模型改回去
    // 数据源范围收口（决策 D162）：有范围时用范围过滤后的校验环境编译——范围外的数据源与表直接「未登记」拒绝
    const scopedCompiler = range === undefined ? undefined : createCompiler(scopeEnv(state.env, range));
    const compile = async (xml: string): Promise<CompileResult> => {
      const compiled = await (scopedCompiler ?? state.compiler).compile(xml);
      const id = loadXml(xml).doc?.id;
      const previous = id === undefined ? undefined : (target?.id === id ? target : await targetOf(state, id))?.xml;
      if (previous === undefined || compiled.errors.length > 0) return compiled;
      const renamed = staleTests(previous, xml).filter((item) => item.kind === "step");
      if (renamed.length === 0) return compiled;
      return {
        ...compiled,
        errors: [
          ...compiled.errors,
          ...renamed.map((item) => ({
            code: "SEMANTIC" as const,
            message: `这个服务已有的验收用例「${item.name}」引用了步骤 "${item.missing}"，新版本里没有这个步骤`,
            hint: "修改已有服务时不要改步骤的 id：把步骤的 id 改回原来的名字",
            path: "/tests",
          })),
        ],
      };
    };
    // 试运行那一次顺便看结果：整列为空、零行这类可疑之处提醒模型一次（generate 里只提醒一次）
    let lastRun: DryRun | undefined;
    const run = async (xml: string): Promise<Issue[]> => {
      lastRun = await dryRun(state, xml, principal);
      return lastRun.issues;
    };
    // 新建服务时还有一条：这句话和之前的对话都没提到大模型、定时，协议里就不该多出 MCP、定时任务（修改已有服务时沿用原服务的暴露，不看）
    const said = [...history.filter((entry) => entry.role === "user").map((entry) => entry.text), text].join("\n");
    // 新建服务时写出来的 id 撞上已有服务：提醒换一个。需求与已有服务相近也另起一个，重复与否由用户按相似提示决定；提醒后还撞，按修改那个服务处理
    const idClash = async (xml: string): Promise<string[]> => {
      if (target !== undefined) return [];
      const id = loadXml(xml).doc?.id;
      const hit = id === undefined ? undefined : services.find((entry) => entry.id === id);
      return hit === undefined ? [] : [`id「${id}」已经是已有服务「${hit.name}」的 id。这是新建服务：换一个没被占用的 id，接口路径也不要与已有服务的相同；需求相近没有关系`];
    };
    // 配了缓存却缓存不了（引用了时钟、依赖调用者、下载类输出）：编译器只告警不拦，提醒模型改掉或去掉缓存
    const cacheNote = async (xml: string): Promise<string[]> => {
      const hit = (await state.compiler.compile(xml)).warnings.find((item) => ruleOf(item) === "CACHE_INEFFECTIVE");
      return hit === undefined ? [] : [`${hit.message}。${hit.hint ?? ""}`];
    };
    const inspect = async (xml: string): Promise<string[]> => [
      ...(lastRun?.xml === xml ? lastRun : await dryRun(state, xml, principal)).notes,
      // 需求没要的暴露方式不要多（新建时看）；需求要了的不能漏（“每分钟统计一次”要写成 <schedule>）
      ...(target === undefined ? unwantedExposure(said, loadXml(xml).doc) : []).map((item) => `需求里没有提到${item.asked}，协议的 <expose> 里却多了 <${item.kind}>：没要求就不要加`),
      ...missingExposure(said, loadXml(xml).doc).map((kind) => `需求里要了${ASKED[kind].asked}，协议的 <expose> 里却没有 <${kind}>：按需求加上`),
      ...(target === undefined ? missingDelivery(said, loadXml(xml).doc) : []),
      ...(target === undefined ? apiNotWanted(said, loadXml(xml).doc) : []),
      ...await idClash(xml),
      ...await cacheNote(xml),
    ];
    const generation: GenerateResult = await generate({ complete, request, compile, run, inspect, maxRepairs: options.maxRepairs, ...(onProgress === undefined ? {} : { onProgress }), ...(signal === undefined ? {} : { signal }) });
    const final = generation.final;
    const done = final.meta?.done ?? NONE;
    const notDone = final.meta?.notDone ?? NONE;
    const summary = final.prose === "" ? (final.xml === undefined ? "没有生成协议。" : "给出了一版协议。") : final.prose;
    const nextHistory = [...history, historyEntry("user", text, 500), historyEntry("agent", summary)].slice(-MAX_HISTORY);
    const retrievalNote = retrievalFallback ? "（语义检索不可用，已按全量目录生成。）" : "";

    // 澄清（决策 D163）：模型要补充信息且没给出协议 → need_input，先问不猜；澄清轮次超限时不拦
    const questions = final.meta?.questions ?? [];
    if (final.xml === undefined && questions.length > 0 && !forced) {
      return {
        status: "need_input",
        questions,
        reply: `${final.prose === "" ? "还差一点信息，先确认几件事：" : final.prose}${retrievalNote === "" ? "" : `\n\n${retrievalNote}`}`,
        draft: { ...draft, mods: {}, answers: {}, clarifyRounds: (draft.clarifyRounds ?? 0) + 1, history: nextHistory },
        understood: done,
        missed: notDone,
        suggestions: [],
      };
    }

    if (final.xml === undefined) {
      // 模型判断做不了，或者没写出协议
      return {
        reply: `${final.prose === "" ? "我这次没有生成协议。" : final.prose}${retrievalNote === "" ? "" : `\n\n${retrievalNote}`}`,
        draft: { ...draft, mods: {}, history: nextHistory },
        understood: done,
        missed: notDone,
        suggestions: suggestFor(undefined),
      };
    }

    // 写出来的 id 是已有服务的：升级它，并沿用它现有的验收用例
    const id = loadXml(final.xml).doc?.id;
    const service = id === undefined ? undefined : services.find((entry) => entry.id === id);
    const existing = service === undefined ? undefined : target?.id === service.id ? target : await targetOf(state, service.id);
    let xml = existing === undefined ? final.xml : carryTests(existing.xml, final.xml);
    const clean = final.errors.length === 0 && final.runErrors.length === 0;
    // 与改动前只差空白：沿用改动前那一份，页面不用重新调试，改动对比也是空的
    const unchanged = clean && current !== undefined && sameProtocol(xml, current);
    if (unchanged) xml = current;

    const lines = [retrievalNote === "" ? final.prose : `${retrievalNote}\n\n${final.prose}`];
    // 提醒检查结果的那一轮不算“按反馈改”
    const repairs = generation.rounds.length - 1 - (generation.reminded ? 1 : 0);
    if (repairs > 0) {
      lines.push(clean ? `（第一版有问题，我按编译器与试运行的反馈改了 ${repairs} 轮，现在编译通过、默认入参试运行通过。）` : `（我按编译器与试运行的反馈改了 ${repairs} 轮，还有问题没解决，见右侧提示。）`);
    } else if (final.errors.length > 0) {
      lines.push(`编译器报了 ${final.errors.length} 处问题，见右侧提示。可以让我按提示改，也可以直接改协议。`);
    } else if (final.runErrors.length > 0) {
      lines.push(`编译通过了，但用默认入参试运行时报错：${final.runErrors[0]?.message ?? ""}。可以让我按提示改，也可以直接改协议。`);
    }
    if (clean) lines.push("已用默认入参试运行通过。先在右侧调试，满意后点「完成」。");
    // 试运行样例（决策 D160）：表格给前 3 行，直接回答「给我一个项目名」这类取数问题；机密/秘密级不附值
    if (clean) {
      const risk = (await state.compiler.compile(xml)).plan?.facts.risk;
      const sample = risk === "secret" || risk === "confidential" ? undefined : lastRun?.xml === xml ? sampleText(lastRun.outputs ?? {}) : undefined;
      if (sample !== undefined) lines.push(sample);
      else if (risk === "secret" || risk === "confidential") lines.push("这个服务涉及秘密/机密列，试运行结果不进对话；调试面板里可以看。");
    }
    // 协议与改动前一样：用户要的已经是现状。模型的说明不一定如实（走查里见过“加了”一个原本就有的入参），这里把事实说清楚
    if (unchanged) lines.push("说明：这一轮协议没有变化，你要的已经是现状，不用再改。");
    // 提醒过还是用了已有服务的 id：按给它出新一版处理，但要说明白，别让用户以为是新建了一个服务
    if (existing !== undefined && target === undefined) {
      lines.push(`注意：这份协议的 id 与已有服务「${existing.name}」相同，按给它出新一版处理（当前 v${existing.version}），完成后会成为它的新版本。想另建一个服务，说一声，我换个 id。`);
    }
    // 提醒过之后结果还是那样：照收，但把可疑之处说给用户听
    if (clean && generation.reminded) {
      const left = (await dryRun(state, xml, principal)).notes;
      if (left.length > 0) lines.push(`提醒：试运行的结果里${left.join("；")}。不符合预期的话，告诉我要怎么改。`);
    }
    // 沿用的旧用例里引用了被删掉的步骤或入参的：照旧带着（调试与激活会被它们拦下），但要说清楚是哪几条
    const stale = existing === undefined ? NONE_STALE : staleTests(existing.xml, xml);
    if (stale.length > 0) {
      const names = [...new Set(stale.map((item) => `「${item.name}」引用了${item.kind === "step" ? "步骤" : "入参"} "${item.missing}"`))];
      lines.push(`注意：沿用的旧用例有 ${names.length} 处在新版本下对不上（${names.join("；")}），调试与激活会被它们挡住。要我按现在的入参改写或删掉这几条用例，说一声。`);
    }

    const finalDoc = loadXml(xml).doc ?? loadXml(final.xml).doc;
    const sqlSteps = finalDoc === undefined ? [] : allSteps(finalDoc).filter((step) => step.body.kind === "sql");
    options.onGeneration?.({
      rounds: generation.rounds.length,
      firstCompiled: generation.rounds[0]?.errors.length === 0,
      firstClean: clean && generation.rounds.length === 1,
      compiled: final.errors.length === 0,
      ran: final.errors.length === 0 && final.runErrors.length === 0,
      tokensIn: generation.rounds.reduce((total, round) => total + round.tokensIn, 0),
      tokensOut: generation.rounds.reduce((total, round) => total + round.tokensOut, 0),
      elapsedMs: generation.rounds.reduce((total, round) => total + round.elapsedMs, 0),
      querySteps: sqlSteps.filter((step) => step.body.kind === "sql" && step.body.query !== undefined).length,
      sqlSteps: sqlSteps.filter((step) => step.body.kind === "sql" && step.body.query === undefined).length,
      reminded: generation.reminded,
    });
    return present(state, xml, existing, { reply: lines.join("\n\n"), understood: done, missed: notDone, history: nextHistory }, scopedCompiler, draft);
  }

  return { info, converse };
}
