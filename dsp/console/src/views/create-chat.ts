/**
 * 新建服务页的对话辅助件（决策 D155/D163）：
 * thinkingBubble——等待中的气泡（状态行随阶段更新、思考过程折叠、结果后保留）；
 * questionCard——澄清问题卡片（单选/多选/文本，带「为什么问」，必填答完才能提交）。
 */
import type { ClarifyQuestion } from "../../../src/adapters/console/types.ts";
import { button, h, icon, spinner } from "../ui.ts";

/** 等待中的气泡：状态行随阶段更新，思考过程默认折叠，模型正文与每轮的协议按进度填进去（决策 D155）。
 *  结果出来之后**不删掉**——finish 把转圈换成对勾，中间过程留在对话里随时展开回看。 */
export function thinkingBubble(initial: string): { root: HTMLElement; setStatus: (text: string) => void; log: (line: string) => void; logText: (text: string) => void; logThinking: (text: string) => void; logArtifact: (round: number, xml?: string) => void; finish: (text: string) => void } {
  const status = h("span", null, initial);
  const spinnerBox = spinner("");
  spinnerBox.appendChild(status);
  const logBox = h("div", { class: "thinking-log" });
  let textPre: HTMLElement | undefined;
  let textBuf = "";
  let thinkingPre: HTMLElement | undefined;
  let thinkingBuf = "";
  const flushText = (): void => {
    if (textBuf.trim() === "") return;
    if (textPre === undefined) {
      logBox.appendChild(h("div", { class: "thinking-line muted" }, "模型输出："));
      textPre = h("pre", { class: "thinking-text" });
      logBox.appendChild(textPre);
    }
    textPre.textContent = textBuf;
  };
  const flushThinking = (): void => {
    if (thinkingBuf.trim() === "") return;
    if (thinkingPre === undefined) {
      logBox.appendChild(h("div", { class: "thinking-line muted" }, "推理过程："));
      thinkingPre = h("pre", { class: "thinking-text" });
      logBox.appendChild(thinkingPre);
    }
    thinkingPre.textContent = thinkingBuf;
  };
  return {
    root: h("div", { class: "msg msg-agent" },
      h("div", { class: "msg-avatar", "aria-hidden": "true" }, icon("bolt")),
      h("div", { class: "msg-body stack" }, spinnerBox,
        h("details", { class: "thinking-details" }, h("summary", null, "思考过程"), logBox))),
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
      logBox.appendChild(h("details", { class: "thinking-details" }, h("summary", null, `第 ${round} 轮协议`), h("pre", { class: "thinking-text" }, xml)));
    },
    finish(text) {
      flushText();
      flushThinking();
      textPre = undefined;
      textBuf = "";
      thinkingPre = undefined;
      thinkingBuf = "";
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
