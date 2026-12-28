/**
 * 暴露方式要与需求一致：需求里提到给大模型、智能体当工具，才暴露 MCP；提到定时、每天几点，才加定时任务；
 * 说“去掉 MCP”是在说不要它，不能反过来当成要了（asksFor）。
 *
 * 提示词里的规则与示例都这么写，模型仍会偶尔自行加 <mcp>（评测里一度 33 条新建有 32 条多暴露了 MCP），
 * 所以智能体再守一道：没要求的暴露方式提醒模型一次，要了的没写也提醒一次。评测程序（eval/run.ts）用同一套判据计分。
 */
import { allSteps } from "../../../../protocol/graph.ts";
import type { ProtocolDoc } from "../../../../protocol/model.ts";

/** 需求里出现这些说法才算要了 MCP 或定时；“每天的活动次数”里的“每天”是粒度，不算。 */
export const ASKED: Readonly<Record<"mcp" | "schedule", { test: RegExp; name: string; asked: string }>> = {
  mcp: { test: /mcp|大模型|智能体|助手|当工具/i, name: "MCP", asked: "给大模型、智能体当工具" },
  schedule: { test: /定时|cron|每天(?:早上|上午|中午|晚上|夜里|凌晨|\s*\d+\s*点)|每(?:个)?(?:分钟|小时)|每周|工作日/i, name: "定时", asked: "定时、每天几点、每隔多久" },
};

/** 否定的说法：“去掉 MCP”“MCP 改成接口”“定时任务不要了”。这种提法是在说不要它，不算要了。 */
const NOT_WANTED = "去掉|去除|删掉|删除|移除|取消|不要|不用|不需要|别|不再|关闭|拿掉|撤掉";
const NEGATED_BEFORE = new RegExp(`(?:${NOT_WANTED})[^，。；,;、]{0,6}$`);
const NEGATED_AFTER = new RegExp(`^\\s*(?:任务|接口|工具|入口|暴露|都|也|全|那个)?\\s*(?:任务|接口|工具|入口|暴露)?\\s*(?:${NOT_WANTED}|改成|改为|换成|改走|换掉)`);
/** “只保留 HTTP 接口”“只走接口”：只留了别的方式时，其余方式都是要去掉的。 */
const KEEP_ONLY = /(?:只保留|只留|只要|仅需|仅保留|仅留|只开放|只提供|只走|只用)[^，。；,;、]{0,8}/g;
/** 明说要加：“另外加个 MCP”。整句在说只留别的方式时，只有带这些说法的这一处才算要了。 */
const ADD_BEFORE = /(?:加|补上?|要|需要|提供|开放|开个?|保留|留下?|上|做成|当作|也给|也给个)[^，。；,;、]{0,6}$/;

/**
 * 需求是不是要了这种暴露方式：提到了它，而且不是在说去掉它。
 * “去掉 MCP，只保留 HTTP 接口”提到了 MCP，但要的是删掉它——只按关键词判会反过来让模型把它加上。
 */
export function asksFor(said: string, kind: "mcp" | "schedule"): boolean {
  const { test } = ASKED[kind];
  const keptOnly = [...said.matchAll(KEEP_ONLY)].map((match) => match[0]).join(" ");
  const onlyOther = keptOnly !== "" && !test.test(keptOnly);
  for (const match of said.matchAll(new RegExp(test.source, "gi"))) {
    const before = said.slice(0, match.index);
    if (NEGATED_BEFORE.test(before) || NEGATED_AFTER.test(said.slice(match.index + match[0].length))) continue;
    if (onlyOther && !ADD_BEFORE.test(before)) continue;
    return true;
  }
  return false;
}

/** 需求没要、协议里却暴露了的方式。机密服务本来就不能暴露，不看。 */
export function unwantedExposure(said: string, doc: ProtocolDoc | undefined): Array<{ kind: "mcp" | "schedule"; name: string; asked: string }> {
  if (doc === undefined || doc.meta.risk === "confidential") return [];
  const kinds = new Set(doc.expose.map((item) => item.kind));
  return (["mcp", "schedule"] as const).filter((kind) => kinds.has(kind) && !asksFor(said, kind)).map((kind) => ({ kind, name: ASKED[kind].name, asked: ASKED[kind].asked }));
}

/** 需求里说了要文件、要下载、要一份正文：协议做了文件（render 步骤）时，输出要能直接交付给调用方。 */
export const FILE_WORDS = /下载|导出|做成\s*(?:csv|excel|文件)|生成一份|写一份|简报|报告/;

/**
 * 协议做了文件、输出却交不到调用方手里：输出还是 inline（调用接口只拿到一段 JSON），或者没有接口用 returns 指向它。
 * 提示词里写了 as 放在 <output> 上、returns 放在 <api> 上，模型仍会放错位置或漏掉，所以再守一道。
 */
export function missingDelivery(said: string, doc: ProtocolDoc | undefined): string[] {
  if (doc === undefined || !FILE_WORDS.test(said)) return [];
  const render = allSteps(doc).find((step) => step.tool === "render");
  const output = render === undefined ? undefined : doc.outputs.find((item) => item.from.startsWith(`${render.id}.`));
  if (output === undefined) return [];
  const problems: string[] = [];
  if (output.as === "inline") {
    problems.push(`输出「${output.name}」还是 inline，调用接口拿到的只是一段 JSON：用户要的是直接拿到结果。给 <output name="${output.name}"> 加 as（文件、下载用 as="download"，md、txt 这类正文用 as="content"）；as 写在 <output> 上，不写在 <api> 上`);
  }
  if (!doc.expose.some((item) => item.kind === "api" && item.returns === output.name)) {
    problems.push(`没有接口用 returns 指向「${output.name}」：在 <api> 上写 returns="${output.name}"，调用接口才直接拿到它`);
  }
  return problems;
}

/** 需求里要了、协议里却没有的暴露方式（“每分钟统计一次”没写成 <schedule> 这类）。 */
export function missingExposure(said: string, doc: ProtocolDoc | undefined): Array<"mcp" | "schedule"> {
  if (doc === undefined) return [];
  const kinds = new Set(doc.expose.map((item) => item.kind));
  return (["mcp", "schedule"] as const).filter((kind) => asksFor(said, kind) && !kinds.has(kind));
}

/** 用户明确不要查询接口（“不要查询接口”“只要文件/下载”）：协议里不该有 <api>。 */
const NO_API = /不要(?:查询)?接口|不做接口|别.{0,8}接口|不(?:要|给|写|留).{0,6}接口|只要(?:文件|下载)|仅(?:要)?(?:文件|下载)/;

export function apiNotWanted(said: string, doc: ProtocolDoc | undefined): string[] {
  if (doc === undefined || !NO_API.test(said)) return [];
  if (!doc.expose.some((item) => item.kind === "api")) return [];
  return ["用户明确不要查询接口：把 <expose> 里的 <api> 去掉；做完的文件在控制台里取"];
}
