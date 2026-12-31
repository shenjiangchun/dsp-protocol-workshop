/**
 * 一次生成：把要求交给模型 → 解析出协议 → 交给编译器 → 有错就把问题喂回去让它改，最多几轮。
 *
 * 模型只负责写和改；判断对不对的永远是编译器。编译通过之后还可以用默认入参试运行一次（run），
 * 运行时报错同样喂回去。试运行通过不代表结果是对的：调用方可以再看一眼结果（inspect），比如某一列全是空值，
 * 把这类可疑之处提醒模型一次——它改了就用改后的，坚持原样就照收，不纠缠。
 * 每轮的原样回复、问题、耗时与 token 都留着，评测与页面说明都用得上。
 */
import { DspError } from "../../../../core/errors.ts";
import type { Issue } from "../../../../core/errors.ts";
import type { CompleteResult } from "../../../../platform/ports.ts";
import type { CompileResult } from "../../../../runtime-contract.ts";
import { parseReply } from "./reply.ts";
import type { ParsedReply, ReplyMeta } from "./reply.ts";

export interface Turn {
  role: "user" | "assistant";
  content: string;
}

/** 调一次模型。由调用方绑定系统提示词、token 上限与超时；测试里换成假的。onText/onThinking 在收到增量时回调（流式可见，决策 D155/D166）。 */
export type Completer = (messages: Turn[], onText?: (delta: string) => void, onThinking?: (delta: string) => void, signal?: AbortSignal) => Promise<CompleteResult>;

/** 生成过程的进度：页面流式可见（决策 D155/D166）。 */
export type ProgressEvent =
  | { kind: "stage"; stage: "thinking" | "compiling" | "testing" | "inspecting"; round: number }
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "artifact"; round: number; xml?: string };

export interface RoundRecord {
  /** 第几轮，从 1 起。 */
  round: number;
  raw: string;
  /** 这一轮解析出的协议；模型没写协议时为空。 */
  xml?: string;
  prose: string;
  meta?: ReplyMeta;
  /** 这一版协议的编译结果；没有协议时为空数组。 */
  errors: Issue[];
  warnings: Issue[];
  /** 编译通过之后试运行报的问题。 */
  runErrors: Issue[];
  /** 试运行通过之后，看结果发现的可疑之处（比如某列全是空值）；只在这一轮提醒过模型时有。 */
  notes: string[];
  elapsedMs: number;
  tokensIn: number;
  tokensOut: number;
  stopReason: string;
}

export interface GenerateOptions {
  complete: Completer;
  /** 第一条用户消息：环境信息、当前协议、历史、这一句要求。 */
  request: string;
  /** 编译一版协议。可以在这里追加编译器之外的硬性要求（比如 id 不能变）。 */
  compile: (xml: string) => Promise<CompileResult> | CompileResult;
  /** 编译通过后试运行（默认入参），返回运行时的问题；没有问题就是空数组。 */
  run?: (xml: string) => Promise<Issue[]>;
  /** 试运行通过之后再看一眼结果，返回要提醒模型的几点；整次生成只提醒一次。 */
  inspect?: (xml: string) => Promise<string[]>;
  /** 最多让它改几轮；默认 3。 */
  maxRepairs?: number;
  /** 用户已确认要生成（决策 D187）：确认轮不再把载有确认问题的回复当成追问。 */
  confirmed?: boolean;
  signal?: AbortSignal;
  /** 生成过程的进度回调：模型正文增量、阶段、每轮的协议。给页面流式展示用。 */
  onProgress?: (event: ProgressEvent) => void;
}

export interface GenerateResult {
  rounds: RoundRecord[];
  final: RoundRecord;
  /** 最后一版协议零错误、试运行通过。 */
  ok: boolean;
  /** 模型自己判断做不了（没写出协议）。 */
  declined: boolean;
  /** 试运行通过后提醒过模型一次（结果里有可疑之处）。 */
  reminded: boolean;
}

/** 最多列给模型的问题条数：多了它反而抓不住重点。 */
const MAX_ISSUES = 12;

/** 把编译器（或试运行）的问题说成一段修改要求。 */
export function repairMessage(errors: readonly Issue[], truncated = false, runErrors: readonly Issue[] = []): string {
  const lines: string[] = [];
  if (truncated) {
    lines.push("你上一次的输出太长，被截断了，协议不完整。请精简说明，去掉协议里多余的空行与注释，重新输出完整的协议。");
  }
  const list = (items: readonly Issue[]): void => {
    items.slice(0, MAX_ISSUES).forEach((issue, index) => {
      const where = [issue.path === undefined ? "" : `位置：${issue.path}`, issue.stepId === undefined ? "" : `步骤：${issue.stepId}`].filter(Boolean).join("，");
      lines.push(`${index + 1}. ${issue.message}${where === "" ? "" : `（${where}）`}`);
      if (issue.hint !== undefined) lines.push(`   提示：${issue.hint}`);
    });
    if (items.length > MAX_ISSUES) lines.push(`……另有 ${items.length - MAX_ISSUES} 处同类问题，一并修正。`);
  };
  const again = "请修正后重新输出：说明、完整的协议、json。只改需要改的地方，其余保持不变。";
  if (errors.length > 0) {
    lines.push(`编译器检查了你上一版协议，发现 ${errors.length} 处问题。${again}问题如下：`);
    list(errors);
  }
  if (runErrors.length > 0) {
    lines.push(`${errors.length > 0 ? "" : "协议编译通过了，"}但用默认入参试运行时报错。${again}报错如下：`);
    list(runErrors);
  }
  return lines.join("\n");
}

/** 试运行跑通了，但结果里有可疑之处、或协议里多了需求没要的东西：提醒模型核对，只提醒一次。 */
export function remindMessage(notes: readonly string[]): string {
  const suspicious = notes.some((note) => /空值|0 行/.test(note));
  return [
    `协议编译通过，用默认入参试运行也跑通了，但有 ${notes.length} 处请你核对：`,
    ...notes.slice(0, MAX_ISSUES).map((note, index) => `${index + 1}. ${note}`),
    ...(suspicious ? ["整列为空、零行多数是相邻期（lag、lead）或关联的数据没取到：例如 where 只留了当期这一期、分组之后引用了已被聚合掉的列、关联键对不上。"] : []),
    "需要改就改完再输出；确实应该如此、不用改的，原样再输出一次协议，并在说明里讲明原因。",
  ].join("\n");
}

/** 话说了一半（没有协议，也没有按格式给的 json）：追问一次。做不了的需求按格式一定带 json（notDone 里写明做不了什么）。 */
export function reaskMessage(truncated: boolean): string {
  return truncated
    ? "你上一次的输出太长，被截断了，协议没有出来。请精简说明，去掉协议里多余的空行与注释，按格式重新输出：一两句说明、完整的协议（xml 代码块）、json（done 与 notDone）。"
    : "你这次没有给出协议。能做的需求请按格式回复：一两句说明、完整的协议（xml 代码块）、json（done 与 notDone）；做不了的需求只给说明和 json，并在 notDone 里写明做不了什么。";
}

const NONE: Issue[] = [];
const NO_NOTES: string[] = [];

const record = (round: number, result: CompleteResult, parsed: ParsedReply, compiled: { errors: Issue[]; warnings: Issue[] }): RoundRecord => ({
  round,
  raw: result.text,
  prose: parsed.prose,
  ...(parsed.xml === undefined ? {} : { xml: parsed.xml }),
  ...(parsed.meta === undefined ? {} : { meta: parsed.meta }),
  errors: parsed.xml === undefined ? NONE : compiled.errors,
  warnings: parsed.xml === undefined ? NONE : compiled.warnings,
  runErrors: NONE,
  notes: NO_NOTES,
  elapsedMs: result.elapsedMs,
  tokensIn: result.tokensIn,
  tokensOut: result.tokensOut,
  stopReason: result.stopReason,
});

export async function generate(options: GenerateOptions): Promise<GenerateResult> {
  const maxRepairs = options.maxRepairs ?? 3;
  const progress = options.onProgress;
  const messages: Turn[] = [{ role: "user", content: options.request }];
  const rounds: RoundRecord[] = [];
  let reminded = false;
  let reasked = false;
  const cancelled = (): boolean => options.signal?.aborted === true;
  for (let round = 1; ; round++) {
    if (cancelled()) throw new DspError({ code: "CONFLICT", message: "对话已被取消", hint: "需要的话重新发送" });
    progress?.({ kind: "stage", stage: "thinking", round });
    const result = await options.complete(
      messages,
      (delta) => progress?.({ kind: "text", text: delta }),
      (delta) => progress?.({ kind: "thinking", text: delta }),
      options.signal,
    );
    if (cancelled()) throw new DspError({ code: "CONFLICT", message: "对话已被取消", hint: "需要的话重新发送" });
    let parsed = parseReply(result.text);
    // 确认问题（D187）这一轮绝不带协议：即使模型多写了 xml，也按“先确认、不生成”处理，不编译、不试运行
    if (options.confirmed !== true && parsed.meta?.questions?.some((question) => question.purpose === "confirm") === true) parsed = { ...parsed, xml: undefined };
    if (parsed.xml === undefined) {
      const current = record(round, result, parsed, { errors: NONE, warnings: NONE });
      rounds.push(current);
      progress?.({ kind: "artifact", round });
      const truncated = result.stopReason === "max_tokens";
      // 没给协议也没给 json，或者输出被截断：多半是话说了一半，追问一次再判它是不是做不了
      if ((parsed.meta === undefined || truncated) && !reasked && round <= maxRepairs) {
        reasked = true;
        messages.push({ role: "assistant", content: result.text }, { role: "user", content: reaskMessage(truncated) });
        continue;
      }
      return { rounds, final: current, ok: false, declined: true, reminded };
    }
    progress?.({ kind: "artifact", round, xml: parsed.xml });
    progress?.({ kind: "stage", stage: "compiling", round });
    const compiled = await options.compile(parsed.xml);
    const current = record(round, result, parsed, compiled);
    rounds.push(current);
    const truncated = result.stopReason === "max_tokens";
    if (current.errors.length === 0 && !truncated && options.run !== undefined) {
      progress?.({ kind: "stage", stage: "testing", round });
      current.runErrors = await options.run(parsed.xml);
    }
    if (current.errors.length === 0 && current.runErrors.length === 0 && !truncated) {
      const notes = options.inspect !== undefined && !reminded && round <= maxRepairs
        ? await (progress?.({ kind: "stage", stage: "inspecting", round }), options.inspect(parsed.xml))
        : NO_NOTES;
      if (notes.length === 0) return { rounds, final: current, ok: true, declined: false, reminded };
      reminded = true;
      current.notes = notes;
      messages.push({ role: "assistant", content: result.text }, { role: "user", content: remindMessage(notes) });
      continue;
    }
    if (round > maxRepairs) return { rounds, final: current, ok: false, declined: false, reminded };
    messages.push({ role: "assistant", content: result.text }, { role: "user", content: repairMessage(current.errors, truncated, current.runErrors) });
  }
}
