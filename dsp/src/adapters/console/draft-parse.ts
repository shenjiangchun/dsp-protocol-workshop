/**
 * 页面交回来的草稿（Draft）解析：/console/api/agent/converse 与 agent/finish 共用。
 * 字段琐碎、还要逐项验类型，收在这个文件里（api.ts 有 500 行上限）。
 *
 * 数据源范围（D162）、澄清答案与澄清轮次（D163）以前漏在了 api.ts 的草稿解析外面——
 * 页面把回答带上来、服务端却重建草稿丢掉了它们（决策 D181）。
 */
import type { Draft, HistoryEntry, Mods } from "./agent/types.ts";

type Body = Record<string, unknown>;
const isRecord = (value: unknown): value is Body => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const isHistoryEntry = (value: unknown): value is HistoryEntry => isRecord(value) && (value.role === "user" || value.role === "agent") && typeof value.text === "string";

/** 澄清答案：问题 id → 单值或数组；形状不对的项跳过。 */
function parseAnswers(value: unknown): Record<string, string | string[]> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string | string[]> = {};
  for (const [id, answer] of Object.entries(value)) {
    if (typeof answer === "string") out[id] = answer;
    else if (Array.isArray(answer)) out[id] = answer.filter((item): item is string => typeof item === "string");
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 把请求体里的 draft 转成 Draft：认得的字段逐项验类型，认不得的丢掉。 */
export function parseDraft(value: unknown): Draft {
  const raw = isRecord(value) ? value : undefined;
  const draft: Draft = { mods: isRecord(raw?.mods) ? (raw.mods as Mods) : {} };
  if (str(raw?.template) !== undefined) draft.template = str(raw?.template) as Draft["template"];
  if (str(raw?.serviceId) !== undefined) draft.serviceId = str(raw?.serviceId);
  // 模型版智能体用的两样：当前这版协议、最近几轮对话
  if (str(raw?.xml) !== undefined) draft.xml = str(raw?.xml) as Draft["xml"];
  if (Array.isArray(raw?.history)) draft.history = raw.history.filter(isHistoryEntry).map((entry) => ({ role: entry.role, text: entry.text }));
  // 数据源范围（D162）与澄清（D163）：页面随草稿带回来的三样，一样都不能丢
  if (Array.isArray(raw?.datasourceIds)) draft.datasourceIds = raw.datasourceIds.filter((id): id is string => typeof id === "string");
  const answers = parseAnswers(raw?.answers);
  if (answers !== undefined) draft.answers = answers;
  if (typeof raw?.clarifyRounds === "number" && Number.isInteger(raw.clarifyRounds) && raw.clarifyRounds >= 0) draft.clarifyRounds = raw.clarifyRounds;
  // 意图确认（D187）：等待确认状态与待确认的原始诉求随草稿往返
  if (raw?.awaitingGenerateConfirm === true) draft.awaitingGenerateConfirm = true;
  if (str(raw?.pendingRequest) !== undefined) draft.pendingRequest = str(raw?.pendingRequest);
  return draft;
}
