/**
 * 调试面板：填入参 → 运行 → 看每一步的状态与产物。创建流与详情页共用。
 *
 * 调试走 /console/api/debug：不经注册表、不写调用记录；被嵌套调用的协议取注册表里已激活的版本。
 */
import type { DebugStep, DebugView, InputView, OutputSample } from "../../src/adapters/console/types.ts";
import { api, describeError } from "./api.ts";
import { inputForm } from "./components.ts";
import type { InputForm } from "./components.ts";
import { button, errorCard, h, icon, jsonBlock, sampleTable, spinner, tag } from "./ui.ts";

export interface DebugPanelOptions {
  /** 要运行的协议；没有时按钮不可点。 */
  getXml: () => string | undefined;
  /** 运行成功后回调（创建流用它记下“这次调试的入参”）。 */
  onResult?: (result: DebugView, inputs: Record<string, unknown>) => void;
  title?: string;
}

export interface DebugPanel {
  el: HTMLElement;
  /** 换一份入参定义与步骤清单（协议更新后）。尽量保留已填的值。 */
  setProtocol(inputs: readonly InputView[], steps: ReadonlyArray<Pick<DebugStep, "key" | "id" | "tool" | "summary"> & { datasource?: string }>): void;
  run(): Promise<DebugView | undefined>;
  /** 最近一次成功运行时的入参。 */
  readonly lastOk: Record<string, unknown> | undefined;
}

const STATUS_TEXT: Readonly<Record<string, string>> = { ok: "成功", skipped: "跳过", failed: "失败", idle: "未运行" };

export function debugPanel(options: DebugPanelOptions): DebugPanel {
  const stepsBox = h("ol", { class: "step-list" });
  const outputsBox = h("div", { class: "stack" });
  const formBox = h("div", { class: "stack" });
  const statusLine = h("div", { class: "row small muted" });
  let form: InputForm | undefined;
  let steps: ReadonlyArray<Pick<DebugStep, "key" | "id" | "tool" | "summary"> & { datasource?: string }> = [];
  let running = false;
  let lastOk: Record<string, unknown> | undefined;

  const runButton = button("运行调试", { kind: "primary", iconName: "play", onClick: () => { void run(); } });
  const el = h("section", { class: "panel debug bare", "aria-label": options.title ?? "调试" },
    h("div", { class: "panel-head" }, h("h2", { class: "grow" }, options.title ?? "调试运行"), h("span", { class: "sub" }, "调试不写调用记录"), runButton),
    h("div", { class: "debug-body" }, formBox, stepsBox, outputsBox, statusLine));

  function setProtocol(inputs: readonly InputView[], next: typeof steps): void {
    steps = next;
    form = inputForm(inputs, form?.values() ?? {});
    formBox.replaceChildren(h("h3", null, "入参"), form.el);
    drawSteps([]);
  }

  function drawSteps(meta: ReadonlyArray<DebugStep>): void {
    stepsBox.replaceChildren();
    steps.forEach((step, index) => {
      const state = meta.find((item) => item.key === step.key);
      const status = state?.status ?? "idle";
      const cls = status === "ok" ? "" : status === "failed" ? "is-fail" : status === "idle" ? "is-idle" : "";
      const iconEl = icon(status === "ok" ? "check" : status === "failed" ? "x" : status === "idle" ? (running ? "spinner" : "clock") : "arrow", `icon ${status === "idle" && running ? "spin" : ""}`);
      const rows = state?.rows === null || state?.rows === undefined ? "" : `${state.rows} 行`;
      const ms = status === "idle" ? "" : `${Math.round(state?.elapsedMs ?? 0)} ms`;
      const detail = status === "idle" ? (running ? "等待中" : "未运行") : [rows, ms, state?.truncated ? "已截断" : ""].filter((part) => part !== "").join(" · ");
      stepsBox.appendChild(h("li", { class: `step-item ${cls}` },
        h("span", { class: "ix" }, String(index + 1)),
        h("div", { class: "main" },
          h("div", { class: "hd" }, h("b", { class: "mono" }, step.id), h("span", { class: "tool" }, step.tool), step.datasource === undefined ? "" : h("span", { class: "muted small" }, step.datasource)),
          h("span", null, step.summary)),
        h("div", { class: "run" }, iconEl, h("b", null, STATUS_TEXT[status]), h("span", null, detail))));
    });
    if (steps.length === 0) stepsBox.appendChild(h("li", { class: "empty" }, "协议里没有步骤，或者还没有解析出来。"));
  }

  function drawOutput(sample: OutputSample): HTMLElement {
    return h("div", { class: "stack" },
      h("div", { class: "row" }, h("h3", null, sample.name), tag(sample.type, "tag-info"), sample.truncated ? tag("内容已截断", "tag-warn") : ""),
      sample.columns.length > 0 ? sampleTable(sample) : jsonBlock(sample.text ?? ""));
  }

  async function run(): Promise<DebugView | undefined> {
    const xml = options.getXml();
    if (form === undefined || xml === undefined) {
      outputsBox.replaceChildren(errorCard({ code: "INPUT", message: "还没有协议可以调试", hint: "先在对话里描述要做什么" }, { warn: true }));
      return undefined;
    }
    const inputs = form.values();
    running = true;
    runButton.disabled = true;
    drawSteps([]);
    outputsBox.replaceChildren(spinner("正在编译并运行…"));
    statusLine.replaceChildren();
    const started = performance.now();
    let result: DebugView | undefined;
    try {
      result = await api.debug(xml, inputs);
    } catch (err) {
      const described = describeError(err);
      outputsBox.replaceChildren(errorCard({ code: described.code, message: described.title, hint: described.hint }));
    } finally {
      running = false;
      runButton.disabled = false;
    }
    if (result === undefined) return undefined;
    drawSteps(result.steps);
    const blocks: HTMLElement[] = [];
    const first = result.issues[0];
    if (result.issues.length > 0) {
      blocks.push(errorCard({
        code: result.error?.code ?? first?.code ?? "INPUT",
        message: result.error?.message ?? first?.message ?? "",
        hint: result.error?.hint ?? first?.hint,
        path: result.error?.path ?? first?.path,
        stepId: result.error?.stepId ?? first?.stepId,
      }, { title: result.status === "invalid" ? "入参或协议没有通过校验，没有运行" : undefined }));
    }
    if (result.status === "ok") blocks.unshift(h("div", { class: "ok-box" }, icon("check"), `运行成功：${result.steps.filter((step) => step.status === "ok").length} 个步骤，${result.trace?.dbCalls ?? 0} 次查库，${Math.round(result.elapsedMs)} ms`));
    for (const warning of result.warnings) blocks.push(errorCard(warning, { title: warning.message, warn: true }));
    if (result.outputs.length === 0 && result.status !== "invalid") blocks.push(h("div", { class: "empty" }, "这次运行没有产物。"));
    for (const sample of result.outputs) blocks.push(drawOutput(sample));
    outputsBox.replaceChildren(...blocks);
    statusLine.replaceChildren(
      h("span", null, `入参：${Object.keys(result.inputs).length === 0 ? "（空，取默认值）" : JSON.stringify(result.inputs)}`),
      h("span", { class: "grow" }),
      h("span", null, `页面计时 ${Math.round(performance.now() - started)} ms`));
    if (result.status === "ok") {
      lastOk = inputs;
      options.onResult?.(result, inputs);
    }
    return result;
  }

  return { el, setProtocol, run, get lastOk(): Record<string, unknown> | undefined { return lastOk; } };
}
