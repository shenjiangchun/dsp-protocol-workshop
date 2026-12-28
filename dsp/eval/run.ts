/**
 * 评测程序：让真实模型按评测集（cases.ts）写协议，<query> 与手写 <sql> 两种写法各跑一遍，对比。
 *
 *   npm run model:eval -- --config <application-local.yml>              # 两种写法都跑
 *   npm run model:eval -- --config … --style query --only c01,c02       # 只跑某几条
 *   可选：--concurrency 3   --max-repairs 3   --tag 名字（给这一批结果起名）
 *
 * 每一条都走页面走的那条路：环境信息 → 模型写 → 编译器 → 默认入参试运行 → 有问题喂回去改。
 * 结果：eval/out/report-<批名>.md（汇总与逐条）、eval/out/<写法>-<批名>.json（原始数据）、eval/out/<写法>-<批名>/<编号>.xml（每份协议）。
 * 每一批各存各的，连跑几遍不会互相覆盖。密钥只从配置读进内存，报告里不出现。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createModelAgent } from "../src/adapters/console/agent/model/agent.ts";
import type { GenerationSummary } from "../src/adapters/console/agent/model/agent.ts";
import { ASKED, missingExposure, unwantedExposure } from "../src/adapters/console/agent/model/expose.ts";
import type { PromptStyle } from "../src/adapters/console/agent/model/reference.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { ConverseView } from "../src/adapters/console/types.ts";
import { loadXml } from "../src/adapters/console/views.ts";
import { createMessagesClient } from "../src/platform/model-gateway/client.ts";
import { ModelConfigError, resolveModelConfig } from "../src/platform/model-gateway/config.ts";
import type { MessagesClient } from "../src/platform/model-gateway/client.ts";
import { DspError } from "../src/core/errors.ts";
import type { ProtocolDoc } from "../src/protocol/model.ts";
import { CASES } from "./cases.ts";
import type { Case, RunExpect, RunOutcome } from "./cases.ts";
import { matchRows } from "./match.ts";
import { NOW } from "./oracle.ts";

const arg = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
};

interface CaseResult {
  id: string;
  kind: Case["kind"];
  say: string;
  style: string;
  pass: boolean;
  refused: boolean;
  rounds: number;
  firstCompiled: boolean;
  firstClean: boolean;
  compiled: boolean;
  ran: boolean;
  correct: boolean;
  querySteps: number;
  sqlSteps: number;
  tokensIn: number;
  tokensOut: number;
  elapsedMs: number;
  ms: number;
  problems: string[];
  /** 结果是对的，但暴露方式与需求不符（没要 MCP 却暴露了 MCP）。单独计，不算进“结果正确”。 */
  expose: string[];
  /** 试运行通过后被提醒过检查结果（整列为空、零行）。 */
  reminded: boolean;
  reply: string;
  rows?: number;
  sample?: unknown;
  attempts: number;
}

const OUT = resolve(import.meta.dirname, "out");
const KIND_NAME: Readonly<Record<Case["kind"], string>> = { create: "新建", upgrade: "修改", refuse: "该拒绝" };
const STYLE_NAME: Readonly<Record<PromptStyle, string>> = { query: "<query>", sql: "手写 <sql>" };

/** 暴露方式要与需求一致：没要的不暴露，要了的不能少（判据与智能体里的守卫共用，见 agent/model/expose.ts）。机密服务本来就不能暴露，不看。 */
function exposureProblems(say: string, doc: ProtocolDoc): string[] {
  if (doc.meta.risk === "confidential") return [];
  const problems = unwantedExposure(say, doc).map((item) => `需求里没要，却暴露了${item.name}`);
  for (const kind of missingExposure(say, doc)) problems.push(`需求里要了${ASKED[kind].name}，协议里没有`);
  return problems;
}

const empty = (item: Case, style: string): CaseResult => ({
  id: item.id, kind: item.kind, say: item.say, style, pass: false, refused: false,
  rounds: 0, firstCompiled: false, firstClean: false, compiled: false, ran: false, correct: false,
  querySteps: 0, sqlSteps: 0, tokensIn: 0, tokensOut: 0, elapsedMs: 0, ms: 0, problems: [], expose: [], reminded: false, reply: "", attempts: 1,
});

/** 试运行为什么没过，一句话。 */
function failureOf(run: Awaited<ReturnType<ConsoleState["runtime"]["runDebug"]>>): string {
  if (run.status === "invalid") return `入参校验没过：${run.issues.map((issue) => issue.message).join("；")}`;
  const error = run.trace?.error;
  return error === undefined ? `状态 ${run.status}` : `${error.message}${error.stepId === undefined ? "" : `（步骤 ${error.stepId}）`}${error.hint === undefined ? "" : `；${error.hint}`}`;
}

async function attempt(state: ConsoleState, client: MessagesClient, model: string, item: Case, style: PromptStyle, maxRepairs: number, xmlDir: string): Promise<CaseResult> {
  const started = Date.now();
  let summary: GenerationSummary | undefined;
  const agent = createModelAgent({ client, model, style, maxRepairs, onGeneration: (got) => { summary = got; } });
  const view: ConverseView = item.kind === "upgrade"
    ? await agent.converse(state, item.say, (await agent.converse(state, "", { mods: {}, serviceId: item.serviceId })).draft)
    : await agent.converse(state, item.say, { mods: {} });
  const result: CaseResult = { ...empty(item, style), reply: view.reply, ms: Date.now() - started };
  const refused = view.xml === undefined;
  result.refused = refused;
  if (item.kind === "refuse") {
    result.pass = refused;
    result.correct = refused;
    if (!refused) result.problems.push("该拒绝的却给出了协议");
    return result;
  }
  if (refused) {
    result.problems.push(`没有给出协议：${view.reply.replace(/\s+/g, " ").slice(0, 160)}`);
    return result;
  }
  const stats = summary!;
  Object.assign(result, {
    rounds: stats.rounds, firstCompiled: stats.firstCompiled, firstClean: stats.firstClean, compiled: stats.compiled, ran: stats.ran,
    querySteps: stats.querySteps, sqlSteps: stats.sqlSteps, tokensIn: stats.tokensIn, tokensOut: stats.tokensOut, elapsedMs: stats.elapsedMs,
    reminded: stats.reminded,
  });
  const xml: string = view.xml ?? "";
  mkdirSync(xmlDir, { recursive: true });
  writeFileSync(join(xmlDir, `${item.id}.xml`), xml, "utf8");

  const doc = loadXml(xml).doc;
  if (doc === undefined) result.problems.push("协议解析不出来");
  else if (item.kind === "upgrade" && doc.id !== item.serviceId) result.problems.push(`id 从 ${item.serviceId} 变成了 ${doc.id}`);
  if (doc !== undefined) result.problems.push(...(item.check?.({ xml, doc }) ?? []));
  // 新建服务：暴露方式要与需求一致。修改类的沿用原服务的暴露，不在这里看
  if (doc !== undefined && item.kind === "create") result.expose.push(...exposureProblems(item.say, doc));

  let ran = doc !== undefined;
  const runs: RunExpect[] = item.runs ?? [{ inputs: {} }];
  for (const expect of runs) {
    const inputs = typeof expect.inputs === "function" ? expect.inputs(doc) : expect.inputs;
    const label = Object.keys(inputs).length === 0 ? "（默认入参）" : `（${JSON.stringify(inputs)}）`;
    const run = await state.runtime.runDebug({ xml, inputs });
    const table = run.outputs[doc?.outputs[0]?.name ?? "items"]?.value as { columns?: { name: string }[]; rows?: Record<string, unknown>[] } | undefined;
    const outcome: RunOutcome = { inputs, status: run.status, columns: (table?.columns ?? []).map((column) => column.name), rows: table?.rows ?? [] };
    if (run.status !== "ok") {
      ran = false;
      result.problems.push(`试运行${label}没通过：${failureOf(run)}`);
      continue;
    }
    if (expect.rows !== undefined) result.problems.push(...matchRows(outcome.rows, expect.rows()).map((problem) => `结果${label}${problem}`));
    if (expect.rowCount !== undefined && outcome.rows.length !== expect.rowCount) result.problems.push(`行数${label}不对：期望 ${expect.rowCount}，实际 ${outcome.rows.length}`);
    result.problems.push(...(expect.check?.(outcome) ?? []));
    if (Object.keys(inputs).length === 0) {
      result.rows = outcome.rows.length;
      result.sample = outcome.rows.slice(0, 2);
    }
  }
  result.ran = ran && stats.ran;
  result.correct = result.problems.length === 0;
  result.pass = result.correct && result.expose.length === 0;
  return result;
}

/** 网关超时、限流这类环境问题重试一次；协议本身的问题不算。 */
async function runCase(state: ConsoleState, client: MessagesClient, model: string, item: Case, style: PromptStyle, maxRepairs: number, xmlDir: string): Promise<CaseResult> {
  let last: CaseResult = empty(item, style);
  for (let tries = 1; tries <= 2; tries++) {
    try {
      const result = await attempt(state, client, model, item, style, maxRepairs, xmlDir);
      result.attempts = tries;
      return result;
    } catch (err: unknown) {
      const message = err instanceof DspError ? `${err.message}${err.hint === undefined ? "" : `；${err.hint}`}` : String(err);
      last.problems.push(`调用失败：${message}`);
      if (!(err instanceof DspError) || err.code !== "TOOL") break;
    }
  }
  last.attempts = 2;
  return last;
}

async function pool<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>, done: (result: R) => void): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      for (;;) {
        const at = next++;
        const item = items[at];
        if (item === undefined) return;
        results[at] = await work(item);
        done(results[at]!);
      }
    }),
  );
  return results;
}

const percent = (part: number, total: number): string => (total === 0 ? "—" : `${part}/${total}（${Math.round((part / total) * 100)}%）`);
const mark = (ok: boolean): string => (ok ? "✓" : "✗");
const cell = (text: string): string => text.replace(/\|/g, "｜").replace(/\n+/g, " ");

function summaryRows(results: CaseResult[]): Array<[string, string]> {
  const built = results.filter((item) => item.kind !== "refuse");
  const refusedCases = results.filter((item) => item.kind === "refuse");
  const created = results.filter((item) => item.kind === "create" && !item.refused);
  const count = (pick: (item: CaseResult) => boolean): string => percent(built.filter(pick).length, built.length);
  const avg = (pick: (item: CaseResult) => number): string => (built.length === 0 ? "—" : (built.reduce((total, item) => total + pick(item), 0) / built.length).toFixed(1));
  const querySteps = built.reduce((total, item) => total + item.querySteps, 0);
  const sqlSteps = built.reduce((total, item) => total + item.sqlSteps, 0);
  return [
    ["给出协议（结构合法）", count((item) => !item.refused)],
    ["编译通过（最终）", count((item) => item.compiled)],
    ["第一轮就编译通过", count((item) => item.firstCompiled)],
    ["默认入参试运行通过（最终）", count((item) => item.ran)],
    ["结果正确（最终）", count((item) => item.correct)],
    ["一次就对（没让它改，结果就对）", count((item) => item.firstClean && item.correct)],
    ["新建的暴露方式与需求一致", percent(created.filter((item) => item.expose.length === 0).length, created.length)],
    ["试运行通过后被提醒检查结果", percent(built.filter((item) => item.reminded).length, built.length)],
    ["平均轮数", avg((item) => item.rounds)],
    ["平均模型耗时（秒）", avg((item) => item.elapsedMs / 1000)],
    ["平均输出 token", String(Math.round(Number(avg((item) => item.tokensOut))))],
    ["sql 步骤的写法", `声明式 ${querySteps} 个，手写 ${sqlSteps} 个`],
    ["该拒绝的拒绝对了", percent(refusedCases.filter((item) => item.pass).length, refusedCases.length)],
  ];
}

function report(styles: readonly PromptStyle[], all: Readonly<Record<string, CaseResult[]>>, model: string, maxRepairs: number): string {
  const lines = [
    "# 协议生成评测：声明式 <query> 对比手写 <sql>",
    "",
    `- 模型：${model}；每一类最多按反馈改 ${maxRepairs} 轮；演示数据的时刻固定在 ${NOW.toISOString()}`,
    `- 评测集：${(["create", "upgrade", "refuse"] as const).map((kind) => `${KIND_NAME[kind]} ${CASES.filter((item) => item.kind === kind).length} 条`).join("、")}（见 eval/cases.ts）；参考答案由 JavaScript 从演示数据直接算（eval/oracle.ts）`,
    "- 每一条走的是页面同一条路：环境信息 → 模型写 → 编译器 → 默认入参试运行 → 有问题喂回去改",
    "",
    "## 汇总",
    "",
    `| 指标 | ${styles.map((style) => STYLE_NAME[style]).join(" | ")} |`,
    `|---|${styles.map(() => "---").join("|")}|`,
  ];
  const rows = styles.map((style) => summaryRows(all[style] ?? []));
  for (const [label] of rows[0] ?? []) lines.push(`| ${label} | ${rows.map((row) => row.find(([name]) => name === label)?.[1] ?? "—").join(" | ")} |`);
  for (const kind of ["create", "upgrade", "refuse"] as const) {
    lines.push("", `## ${KIND_NAME[kind]}`, "");
    const head = kind === "refuse" ? "| 编号 | 要求 | <query> | 手写 <sql> |" : "| 编号 | 要求 | 写法 | 轮数 | 一次就对 | 编译 | 试运行 | 结果 | 行数 | 问题 |";
    lines.push(head, kind === "refuse" ? "|---|---|---|---|" : "|---|---|---|---|---|---|---|---|---|---|");
    const items = CASES.filter((item) => item.kind === kind && (only === undefined || only.includes(item.id)));
    for (const item of items) {
      if (kind === "refuse") {
        lines.push(`| ${item.id} | ${cell(item.say)} | ${styles.map((style) => mark(all[style]?.find((found) => found.id === item.id)?.pass ?? false)).join(" | ")} |`);
        continue;
      }
      for (const style of styles) {
        const found = all[style]?.find((entry) => entry.id === item.id);
        if (found === undefined) {
          lines.push(`| ${item.id} | ${cell(item.say)} | ${STYLE_NAME[style]} | 没跑 | | | | | | |`);
          continue;
        }
        const writing = found.refused ? "—" : found.querySteps > 0 && found.sqlSteps > 0 ? "两种混用" : found.querySteps > 0 ? "<query>" : found.sqlSteps > 0 ? "手写" : "没有 sql 步骤";
        const issues = [...found.problems, ...found.expose.map((note) => `（暴露）${note}`)].join("；");
        lines.push(`| ${item.id} | ${cell(item.say)} | ${STYLE_NAME[style]} | ${found.rounds}${found.reminded ? "+提醒" : ""} | ${mark(found.firstClean)} | ${mark(found.compiled)} | ${mark(found.ran)} | ${mark(found.correct)} | ${found.rows ?? ""} | ${cell(issues) || (found.refused ? "没给协议" : "")} |`);
      }
    }
  }
  lines.push(
    "",
    "“一次就对”= 第一轮就编译通过并试运行通过，没有让模型改；“结果”= 结构检查与参考答案全部对上。",
    "轮数后的“+提醒”= 试运行跑通但输出里有整列为空或零行，提醒过模型检查一次（提醒的那一轮不算修复）；",
    "问题里的“（暴露）”= 结果是对的，但暴露方式与需求不符，不计入“结果正确”，单独汇总在“新建的暴露方式与需求一致”。",
    "",
  );
  return lines.join("\n");
}

// ───────────── 主流程 ─────────────

let config: ReturnType<typeof resolveModelConfig>;
try {
  const file = arg("config");
  config = resolveModelConfig(file === undefined ? {} : { file });
} catch (err: unknown) {
  console.error(`模型配置读不出来：${err instanceof ModelConfigError ? err.message : String(err)}`);
  process.exit(2);
}
if (config === undefined) {
  console.error("没有模型配置：用 --config 给出 application-local.yml 的路径，或设 DSP_LLM_BASE_URL / DSP_LLM_API_KEY / DSP_LLM_MODEL。");
  process.exit(2);
}

const styleArg = arg("style") ?? "both";
const styles: PromptStyle[] = styleArg === "sql" ? ["sql"] : styleArg === "query" ? ["query"] : ["query", "sql"];
const only = arg("only")?.split(",").map((id) => id.trim()).filter(Boolean);
const concurrency = Math.max(1, Number(arg("concurrency") ?? "3"));
const maxRepairs = Math.max(0, Number(arg("max-repairs") ?? "3"));
const cases = CASES.filter((item) => only === undefined || only.includes(item.id));
const tag = arg("tag") ?? new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");

mkdirSync(OUT, { recursive: true });
// 评测用的替身大模型：协议里生成出来的 llm 步骤在试运行时不真调模型，返回确定性的文本；
// llm 步骤的真实模型效果由真机走查（模型网关 + 对话）覆盖，不进这个评测。
const ECHO_LLM = {
  isAvailable: () => true,
  complete: async (req: { prompt: string }) => ({ text: `点评（提示词 ${req.prompt.length} 字）`, tokensIn: Math.max(1, Math.ceil(req.prompt.length / 4)), tokensOut: 4 }),
};
const state = await createConsoleState({ history: false, now: () => NOW, llm: ECHO_LLM });
const client: MessagesClient = createMessagesClient({ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model, protocol: config.protocol, fallbackModel: config.fallbackModel, timeoutMs: 300_000 });
console.log(`评测 ${cases.length} 条 × ${styles.length} 种写法，并发 ${concurrency}；模型 ${config.model}（${config.protocol ?? "anthropic"} 线路，${config.source}）。`);

const all: Record<string, CaseResult[]> = {};
for (const style of styles) {
  console.log(`\n=== ${STYLE_NAME[style]} ===`);
  all[style] = await pool(
    cases, concurrency,
    (item) => runCase(state, client, config.model, item, style, maxRepairs, join(OUT, `${style}-${tag}`)),
    (result) => console.log(`${result.pass ? "✓" : "✗"} ${result.id} ${result.kind} ${result.ms}ms 轮数 ${result.rounds}${result.reminded ? "+提醒" : ""}${[...result.problems, ...result.expose].length === 0 ? "" : `  ${[...result.problems, ...result.expose][0]!.slice(0, 140)}`}`),
  );
  writeFileSync(join(OUT, `${style}-${tag}.json`), JSON.stringify(all[style], null, 2), "utf8");
}

const text = report(styles, all, config.model, maxRepairs);
writeFileSync(join(OUT, `report-${tag}.md`), text, "utf8");
console.log("");
console.log(text);
process.exit(0);
