/**
 * 新建服务页的对话辅助件（决策 D155/D163）：
 * thinkingBubble——等待中的气泡（状态行随阶段更新、思考过程折叠、结果后保留）；
 * questionCard——澄清问题卡片（单选/多选/文本，带「为什么问」，必填答完才能提交）。
 */
import type { AgentInfo, Change, ClarifyQuestion, ConversationTurn, ConverseView, DebugView, Draft, FinishView, PreviewView } from "../../../src/adapters/console/types.ts";
import { button, errorCard, h, icon, spinner, tag, xmlBlock } from "../ui.ts";
import type { Child } from "../ui.ts";

/** 对话气泡的内联排版：把反引号代码段与 **加粗** 变成元素，其余原样文本节点（不解析 HTML，安全）。 */
export function richText(text: string): Child[] {
  const out: Child[] = [];
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[1] !== undefined ? h("code", null, m[1]) : h("b", null, m[2] ?? ""));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** 等待中的气泡：状态行随阶段更新，思考过程默认折叠，模型正文与每轮的协议按进度填进去（决策 D155）。
 *  结果出来之后**不删掉**——finish 把转圈换成对勾，中间过程留在对话里随时展开回看。 */
export function thinkingBubble(initial: string): { root: HTMLElement; setStatus: (text: string) => void; log: (line: string) => void; logText: (text: string) => void; logThinking: (text: string) => void; logArtifact: (round: number, xml?: string) => void; finish: (text: string, removeIfEmpty?: boolean) => void } {
  const status = h("span", null, initial);
  const spinnerBox = spinner("");
  spinnerBox.appendChild(status);
  const logBox = h("div", { class: "thinking-log" });
  const details = h("details", { class: "thinking-details" }, h("summary", null, "思考过程"), logBox);
  let textPre: HTMLElement | undefined;
  let textBuf = "";
  let thinkingPre: HTMLElement | undefined;
  let thinkingBuf = "";
  const flushText = (): void => {
    if (textBuf.trim() === "") return;
    if (textPre === undefined) {
      logBox.appendChild(h("div", { class: "thinking-line muted" }, "模型输出："));
      textPre = h("pre", { class: "thinking-text thinking-output" });
      logBox.appendChild(textPre);
    }
    textPre.textContent = textBuf;
  };
  const flushThinking = (): void => {
    if (thinkingBuf.trim() === "") return;
    if (thinkingPre === undefined) {
      logBox.appendChild(h("div", { class: "thinking-line muted" }, "推理过程："));
      thinkingPre = h("pre", { class: "thinking-text thinking-thinking" });
      logBox.appendChild(thinkingPre);
    }
    thinkingPre.textContent = thinkingBuf;
  };
  const root = h("div", { class: "msg msg-agent msg-thinking" },
    h("div", { class: "msg-avatar", "aria-hidden": "true" }, icon("bolt")),
    h("div", { class: "msg-body stack" }, spinnerBox, details));
  return {
    root,
    setStatus(text) {
      status.textContent = text;
    },
    log(line) {
      logBox.appendChild(h("div", { class: "thinking-line" }, line));
    },
    logText(text) {
      textBuf += text;
      flushText();
    },
    logThinking(text) {
      thinkingBuf += text;
      flushThinking();
    },
    logArtifact(round, xml) {
      flushText();
      flushThinking();
      textPre = undefined;
      textBuf = "";
      thinkingPre = undefined;
      thinkingBuf = "";
      if (xml === undefined) {
        logBox.appendChild(h("div", { class: "thinking-line" }, `第 ${round} 轮：模型没有给出协议`));
        return;
      }
      logBox.appendChild(h("details", { class: "thinking-details" }, h("summary", null, `第 ${round} 轮协议`), h("pre", { class: "thinking-text thinking-protocol" }, xml)));
    },
    finish(text, removeIfEmpty = false) {
      flushText();
      flushThinking();
      textPre = undefined;
      textBuf = "";
      thinkingPre = undefined;
      thinkingBuf = "";
      // 这一轮根本没调模型（例如先给出确认卡片）或什么过程都没有：不留一个展开后空白的按钮
      if (removeIfEmpty && logBox.childElementCount === 0) {
        root.remove();
        return;
      }
      if (logBox.childElementCount === 0) details.hidden = true;
      // 转圈换成对勾：气泡留在对话里，中间过程与推理可随时展开回看
      spinnerBox.replaceChildren(icon("check"), status);
      status.textContent = text;
    },
  };
}

/** 澄清问题卡片（决策 D163）：单选/多选/文本，带「为什么问」；必填答完才能提交。 */
export function questionCard(questions: readonly ClarifyQuestion[], onSubmit: (answers: Record<string, string | string[]>) => void): HTMLElement {
  const answers: Record<string, string | string[]> = {};
  let submitted = false;
  let card: HTMLElement;
  const submit = button("提交答案", { kind: "primary", disabled: true, onClick: () => {
    // 提交后这张卡片就定稿了：禁用所有输入与按钮，旧卡片再点也不会重复发起对话
    if (submitted) return;
    submitted = true;
    submit.disabled = true;
    submit.textContent = "已提交";
    card.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, select, textarea, button").forEach((el) => { el.disabled = true; });
    card.classList.add("is-submitted");
    onSubmit(answers);
  } });
  const answered = (question: ClarifyQuestion): boolean => {
    const value = answers[question.id];
    return value !== undefined && value !== "" && (!Array.isArray(value) || value.length > 0);
  };
  const gate = (): void => {
    submit.disabled = questions.some((question) => question.required && !answered(question));
  };
  const rows = questions.map((question) => {
    const reason = question.reason === undefined ? "" : h("div", { class: "small muted" }, `为什么问：${question.reason}`);
    if (question.kind === "text") {
      const input = h("input", { type: "text", class: "q-input", placeholder: "直接输入…", onInput: () => { answers[question.id] = (input as HTMLInputElement).value; gate(); } });
      return h("div", { class: "q-row" }, h("b", null, `${question.question}${question.required ? "（必填）" : ""}`), reason, input);
    }
    const options = (question.options ?? []).map((option) => {
      if (question.kind === "single") {
        return h("label", { class: "q-option" },
          h("input", { type: "radio", name: `q-${question.id}`, onChange: () => { answers[question.id] = option.value; gate(); } }),
          h("span", null, option.label), option.description === undefined ? "" : h("span", { class: "small muted" }, option.description));
      }
      return h("label", { class: "q-option" },
        h("input", { type: "checkbox", onChange: () => {
          const values = Array.isArray(answers[question.id]) ? [...(answers[question.id] as string[])] : [];
          const at = values.indexOf(option.value);
          if (at >= 0) values.splice(at, 1);
          else values.push(option.value);
          answers[question.id] = values;
          gate();
        } }),
        h("span", null, option.label), option.description === undefined ? "" : h("span", { class: "small muted" }, option.description));
    });
    return h("div", { class: "q-row" }, h("b", null, `${question.question}${question.required ? "（必填）" : ""}`), reason, h("div", { class: "q-options" }, ...options));
  });
  card = h("div", { class: "q-card" },
    h("div", { class: "small muted" }, "先确认几件事："),
    ...rows,
    h("div", null, submit));
  return card;
}

/** 我理解的需求卡片（新建页与回放共用）。 */
export function specCard(spec: ConverseView["spec"]): HTMLElement {
  if (spec === undefined) return h("span");
  return h("div", { class: "spec" }, h("div", { class: "spec-head" }, icon("info"), h("b", null, "我理解的需求")), h("div", { class: "spec-section" }, h("dl", { class: "kv" }, ...spec.flatMap((line) => [h("dt", null, line.k), h("dd", null, line.v)]))));
}

function codeDiff(change: Change): HTMLElement {
  const box = h("div", { class: "stack mt-1" });
  if (change.before !== undefined) box.appendChild(h("pre", { class: "code wrap small", style: "border-left:3px solid var(--danger)" }, change.before));
  if (change.after !== undefined) box.appendChild(h("pre", { class: "code wrap small", style: "border-left:3px solid var(--success)" }, change.after));
  return box;
}

/** 改动对比页的内容与计数（不直接改 DOM，调用方负责 replaceChildren）。 */
export function changesView(view: ConverseView): { nodes: HTMLElement[]; count: number; showCount: boolean } {
  const changes = view.changes ?? [];
  const nodes: HTMLElement[] = [];
  if (view.mode === "create") {
    nodes.push(h("div", { class: "state-box is-empty" }, icon("info", "icon icon-lg"), h("h3", null, "新建服务，没有对比基线"), h("p", null, "完成后它会成为这个服务的 v1；之后再改，这里会逐项列出相对当前版本的改动。")));
  } else if (changes.length === 0) {
    nodes.push(h("div", { class: "state-box is-empty" }, icon("check", "icon icon-lg"), h("h3", null, `与当前版本（v${view.baseVersion ?? "?"}）相比没有改动`), h("p", null, "说一处要改的地方，例如“加 5 分钟缓存”。")));
  } else {
    const list = h("ul", { class: "diff" });
    for (const change of changes) {
      list.appendChild(h("li", { class: change.kind },
        h("span", { class: "mark" }, change.kind === "add" ? "+" : change.kind === "del" ? "−" : "±"),
        h("div", null,
          h("span", null, h("span", { class: "id" }, change.id), " ", h("span", { class: "what" }, change.what)),
          change.before === undefined && change.after === undefined ? "" : codeDiff(change))));
    }
    nodes.push(h("div", { class: "row" }, h("h3", null, `相对当前版本 v${view.baseVersion ?? "?"}`), tag(`${changes.length} 处改动`, "tag-info")), list);
  }
  return { nodes, count: changes.length, showCount: view.mode === "upgrade" && changes.length > 0 };
}

export const timeText = (iso: string): string => {
  const at = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

/** 未完成草稿的本地暂存（刷新/误关页面后恢复；键按服务分）。 */
export interface DraftSnapshot {
  xml?: string;
  draft: Draft;
  lastView?: ConverseView;
  understood: string[];
  /** 澄清/确认卡片状态（D189）：没有协议时也能在刷新后恢复问题卡片。 */
  pendingView?: ConverseView;
}

export function saveDraftSnapshot(key: string, snapshot: DraftSnapshot): void {
  try {
    localStorage.setItem(`dsp-create-draft:${key}`, JSON.stringify(snapshot));
  } catch {
    //  localStorage 满了或不可用：不影响对话
  }
}

export function loadDraftSnapshot(key: string): DraftSnapshot | undefined {
  try {
    const raw = localStorage.getItem(`dsp-create-draft:${key}`);
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as DraftSnapshot;
    const hasXml = typeof parsed?.xml === "string" && parsed.xml.includes("<protocol");
    const pending = parsed?.pendingView;
    const hasPending = pending !== undefined && typeof pending.draft === "object" && pending.draft !== null && Array.isArray(pending.questions) && pending.questions.length > 0;
    return hasXml || hasPending ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function clearDraftSnapshot(key: string): void {
  try {
    localStorage.removeItem(`dsp-create-draft:${key}`);
  } catch {
    // 忽略
  }
}

/** 会话记录的本地缓存：服务重启后进程内的会话记录会清空，这里把看过的记录留在浏览器里。 */
export function mergeHistory(serviceId: string | undefined, serverTurns: readonly ConversationTurn[]): ConversationTurn[] {
  const KEY = "dsp-create-history";
  let local: ConversationTurn[] = [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(parsed)) local = parsed as ConversationTurn[];
  } catch {
    local = [];
  }
  const map = new Map<string, ConversationTurn>();
  const keyOf = (turn: ConversationTurn): string => `${turn.at}|${turn.message}|${turn.serviceId ?? ""}`;
  for (const turn of local) map.set(keyOf(turn), turn);
  for (const turn of serverTurns) map.set(keyOf(turn), turn);
  const merged = [...map.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50);
  try {
    localStorage.setItem(KEY, JSON.stringify(merged));
  } catch {
    // 忽略
  }
  return serviceId === undefined ? merged.slice(0, 15) : merged.filter((turn) => turn.serviceId === serviceId).slice(0, 15);
}

export const EXAMPLES = ["各大区近 12 个月的销售汇总和目标达成率", "做一个客户销售排行，默认取前 10 名", "客户活动汇总，统计最近 90 天", "客户联系明细，可以按关键字搜"];
/** 模型版不限于四个模板，示例可以更随意；避开已装好的服务名，点了就是新建。 */
export const MODEL_EXAMPLES = ["各大区近 12 个月的销售汇总和目标达成率", "各大区销售额的月度趋势，看近 24 个月", "按活动类型统计近 90 天的活动次数和总花费", "查一下最近联系过的客户联系人和职位"];
export const OFFLINE: AgentInfo = { kind: "offline", label: "离线规则版 · 未接模型网关", description: "" };

/** 把最后一次调试固化成验收用例（文件入参的 base64 值保留为对象，由服务端的 fixTestCase 转 data URL）。 */
export function buildFixedCase(inputs: Record<string, unknown>, result: DebugView): { inputs: Record<string, unknown>; label: string; rowsMin?: number; rowsMax?: number; values?: Array<{ field: string; equals: string }> } | undefined {
  const sample = result.outputs[0];
  if (sample === undefined) return undefined;
  const tabular = sample.type === "table";
  const label = `调试固化：${Object.keys(inputs).length === 0 ? "默认入参" : Object.entries(inputs).map(([key, value]) => `${key}=${typeof value === "object" && value !== null && "base64" in value ? String((value as { name?: string }).name ?? "文件") : String(value)}`).join("，")}`;
  return {
    inputs,
    label,
    ...(tabular ? { rowsMin: 1, rowsMax: Math.max(1, sample.rowCount) } : {}),
    ...(tabular && sample.rowCount === 1 ? { values: sample.columns.map((column, i) => ({ field: column.name, equals: String(sample.rows[0]?.[i] ?? "") })) } : {}),
  };
}

/** 完成保存后的结果区：说明 + 保存并激活 / 去详情页 / 再建一个。 */
export function finishResultNodes(result: FinishView, fixedLabel: string | undefined, onActivate: () => void, onDetail: () => void, onAgain: () => void): { modalBox: HTMLElement; finishBar: HTMLElement } {
  const next = h("div", { class: "stack" },
    h("p", null, result.next),
    result.compat === undefined ? "" : h("p", { class: "small" }, result.compat.compatible ? "与当前生效版本兼容：激活时直接切换。" : `与当前生效版本不兼容：${result.compat.breaking.join("；")}。激活时要显式确认。`),
    h("p", { class: "small muted" }, fixedLabel === undefined ? "" : `这次调试固化为验收用例「${fixedLabel}」。`));
  const modalBox = h("div", { class: "ok-box" }, icon("check"), h("div", null, h("b", null, `${result.mode === "create" ? "已新建服务" : "已保存新版本"}：${result.name} v${result.version}`), next));
  const direct = result.activatable && !result.needsSecondPerson;
  const finishBar = h("div", { class: "finish-bar" }, h("span", null, `已保存 ${result.serviceId} v${result.version}`),
    direct ? button("保存并激活", { kind: "primary", iconName: "check", onClick: onActivate }) : "",
    button("去详情页", { kind: direct ? "ghost" : "primary", iconName: "arrow", onClick: onDetail }),
    button("再建一个", { onClick: onAgain }));
  return { modalBox, finishBar };
}

/** 草稿区空状态。 */
export function emptyDraftBox(): HTMLElement {
  return h("div", { class: "state-box is-empty" }, icon("code", "icon icon-lg"), h("h3", null, "还没有协议草稿"), h("p", null, "在左边说一句话，智能体会生成协议并在这里通过编译器检查。"));
}

/** 草稿元信息行：服务/名称/编译状态/步数与用例数。 */
export function draftMetaNodes(preview: PreviewView | undefined, draft: Draft): HTMLElement[] {
  const warnings = preview?.warnings ?? [];
  return [
    h("span", null, "服务 ", h("span", { class: "mono" }, preview?.id ?? draft.serviceId ?? "—")),
    h("span", null, "名称 ", h("b", null, preview?.name ?? draft.serviceId ?? "")),
    h("span", null, preview?.issues.length ? tag(`${preview.issues.length} 处编译问题`, "tag-danger") : tag("编译通过", "tag-on")),
    ...(warnings.length > 0 ? [tag(`${warnings.length} 条告警`, "tag-warn")] : []),
    h("span", { class: "muted" }, `${preview?.steps.length ?? 0} 步 · ${preview?.tests.length ?? 0} 个用例`),
  ];
}

/** 草稿区内容：编译问题/告警卡片 + XML。 */
export function draftContentNodes(xml: string, preview: PreviewView | undefined): HTMLElement[] {
  const blocks: HTMLElement[] = [];
  for (const issue of preview?.issues ?? []) blocks.push(errorCard(issue, { title: issue.message }));
  for (const warning of preview?.warnings ?? []) blocks.push(errorCard(warning, { title: warning.message, warn: true }));
  blocks.push(xmlBlock(xml));
  return blocks;
}
