/**
 * 多个页面共用的小部件：状态标签、暴露方式标签、入参表单、步骤清单、审计流水。
 */
import type { AuditRow, ExposeView, InputView, ServiceListItem, StepView } from "../../src/adapters/console/types.ts";
import { LAYER_NAME, TOOL_NAME, TYPE_NAME, fmt, h, icon, kv, person, tag } from "./ui.ts";
import type { Child } from "./ui.ts";

export { kv, person };

/** 服务状态：已激活 / 已禁用 / 草稿，外加待激活的新版本、须第二人、编译问题。 */
export function statusTags(item: { status: string; activeVersion?: number; pendingVersion?: number; needsSecondPerson: boolean; issues: number }): HTMLElement {
  const box = h("div", { class: "status-tags" });
  if (item.status === "active") box.appendChild(tag(item.activeVersion === undefined ? "已激活" : `已激活 v${item.activeVersion}`, "tag-on", "check"));
  else if (item.status === "disabled") box.appendChild(tag(item.activeVersion === undefined ? "已禁用" : `已禁用（v${item.activeVersion}）`, "tag-off"));
  else box.appendChild(tag("草稿 · 未激活", "tag-warn"));
  if (item.pendingVersion !== undefined) box.appendChild(tag(`v${item.pendingVersion} 待激活`, "tag-info"));
  if (item.needsSecondPerson) box.appendChild(tag("须第二人激活", "tag-second"));
  if (item.issues > 0) box.appendChild(tag(`${item.issues} 处编译问题`, "tag-danger", "alert"));
  return box;
}

export function exposeTags(expose: readonly ExposeView[], options: { compact?: boolean } = {}): HTMLElement {
  const box = h("div", { class: "exp-tags" });
  if (expose.length === 0) {
    box.appendChild(h("span", { class: "muted small" }, "不对外暴露"));
    return box;
  }
  for (const item of expose) {
    if (item.kind === "api") box.appendChild(tag(`${item.method} ${options.compact ? "" : item.path}`, "tag-api", "link"));
    else if (item.kind === "mcp") box.appendChild(tag(`MCP ${options.compact ? "" : item.tool}`, "tag-mcp", "bolt"));
    else box.appendChild(tag(`定时 ${item.detail}${options.compact ? "" : item.args && Object.keys(item.args).length > 0 ? `（${Object.entries(item.args).map(([k, v]) => `${k}=${v}`).join("，")}）` : ""}`, "tag-schedule", "clock"));
  }
  return box;
}

export function toolTag(tool: string): HTMLElement {
  return h("span", { class: "tool" }, TOOL_NAME[tool] ?? tool);
}

export function layerTag(layer: string): HTMLElement {
  return tag(LAYER_NAME[layer] ?? layer, "tag-layer");
}

/** 入参表单。values() 给出填写后的值；空着的不给，让默认值生效。 */
export interface InputForm {
  el: HTMLElement;
  values(): Record<string, unknown>;
  fill(values: Record<string, unknown>): void;
}

/** 字节 → base64（分块拼接，几 MB 的文件也不会把参数栈撑爆）。 */
function base64Of(bytes: Uint8Array): string {
  let text = "";
  for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(text);
}

export function inputForm(inputs: readonly InputView[], initial: Record<string, unknown> = {}): InputForm {
  const controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
  // 文件入参：选了文件就读成 base64，调用时按 { name, media, base64 } 给
  const picked = new Map<string, { name: string; media: string; base64: string }>();
  const grid = h("div", { class: "params" });
  if (inputs.length === 0) grid.appendChild(h("p", { class: "muted small", style: "grid-column:1 / -1" }, "这个服务没有入参。"));
  for (const param of inputs) {
    const type = TYPE_NAME[param.type] ?? param.type;
    const hints: string[] = [];
    if (param.default !== undefined) hints.push(`默认 ${param.default}`);
    if (param.range !== undefined) hints.push(`范围 ${param.range}`);
    hints.push(param.required ? "必填" : "可选", type, param.multiple ? "可多值" : "");
    let control: HTMLInputElement | HTMLSelectElement;
    if (param.type === "boolean") {
      control = h("select", { "data-name": param.name }, h("option", { value: "" }, "（不传）"), h("option", { value: "true" }, "true"), h("option", { value: "false" }, "false"));
    } else if (param.type === "file") {
      const picker = h("input", { type: "file", "data-name": param.name, accept: (param.accept ?? []).join(","), "aria-label": param.label ?? param.name });
      const columns = param.fields === undefined ? "" : ` · 列：${Object.entries(param.fields).map(([name, type]) => (type === "string" ? name : `${name}:${type}`)).join("、")}`;
      hints.push(`接受的类型 ${(param.accept ?? []).join("、") || "由解析器决定"}${columns}`);
      picker.addEventListener("change", () => {
        const chosen = picker.files?.[0];
        if (chosen === undefined) {
          picked.delete(param.name);
          return;
        }
        void chosen.arrayBuffer().then((buffer) => {
          picked.set(param.name, { name: chosen.name, media: chosen.type || "text/csv", base64: base64Of(new Uint8Array(buffer)) });
        });
      });
      control = picker;
    } else {
      control = h("input", {
        type: param.type === "integer" || param.type === "number" ? "number" : "text", step: param.type === "integer" ? "1" : "any", "data-name": param.name,
        placeholder: param.default === undefined ? (param.required ? "必填" : "不传") : String(param.default), "aria-label": param.label ?? param.name,
      });
    }
    if (initial[param.name] !== undefined) control.value = String(initial[param.name]);
    controls.set(param.name, control);
    grid.appendChild(h("div", { class: "field" },
      h("label", null, param.label ?? param.name, h("span", { class: "mono muted small" }, ` ${param.name}`)),
      control,
      h("span", { class: "hint" }, hints.filter((part) => part !== "").join(" · "))));
  }
  const parse = (param: InputParamLike, raw: string): unknown => {
    if (param.type === "integer" || param.type === "number") return Number(raw);
    if (param.type === "boolean") return raw === "true";
    return raw;
  };
  return {
    el: grid,
    values(): Record<string, unknown> {
      const out: Record<string, unknown> = {};
      for (const param of inputs) {
        if (param.type === "file") {
          const file = picked.get(param.name);
          if (file !== undefined) out[param.name] = file;
          continue;
        }
        const raw = controls.get(param.name)?.value.trim() ?? "";
        if (raw === "") continue;
        out[param.name] = parse(param, raw);
      }
      return out;
    },
    fill(values: Record<string, unknown>): void {
      for (const [name, value] of Object.entries(values)) {
        const control = controls.get(name);
        if (control !== undefined && value !== undefined) control.value = String(value);
      }
    },
  };
}

interface InputParamLike {
  type: string;
}

/** 协议步骤清单：序号、标识、工具、计算层、一句话说明、配置、正文。 */
export function stepList(steps: readonly StepView[], options: { detail?: boolean } = {}): HTMLElement {
  const list = h("ol", { class: "step-list" });
  steps.forEach((step, index) => {
    const cfg = h("ul", { class: "cfg" });
    for (const line of step.config) cfg.appendChild(h("li", { class: "mono" }, line));
    if (step.datasource !== undefined) cfg.prepend(h("li", { class: "mono" }, `datasource=${step.datasource}`));
    const main = h("div", { class: "main" },
      h("div", { class: "hd" }, h("b", { class: "mono" }, step.id), toolTag(step.tool), layerTag(step.layer), step.block === undefined ? "" : tag(step.block, "tag-info")),
      h("span", null, step.summary),
      step.from.length > 0 ? h("span", { class: "sub" }, `依赖：${step.from.join("、")}`) : "",
      step.outs.length > 0 ? h("span", { class: "sub" }, `产物：${step.outs.join("、")}`) : "",
      cfg);
    const toggle = options.detail === false ? undefined : codeToggle(step.detail);
    // 正文展开后占满整行：放在第三列的按钮下面
    const item = h("li", { class: "step-item" }, h("span", { class: "ix" }, String(index + 1)), main, toggle === undefined ? "" : toggle.button, toggle === undefined ? "" : toggle.pre);
    list.appendChild(item);
  });
  if (steps.length === 0) list.appendChild(h("li", { class: "empty" }, "协议里没有步骤。"));
  return list;
}

/** “看正文”按钮：点开显示 SQL 或公式原文。 */
function codeToggle(detail: string): { button: HTMLElement; pre: HTMLElement } {
  if (detail.trim() === "") return { button: h("span"), pre: h("span") };
  const pre = h("pre", { class: "code wrap step-code", hidden: "" }, detail.trim());
  const btn = h("button", { class: "link-btn", type: "button", onClick: () => {
    pre.hidden = !pre.hidden;
    btn.textContent = pre.hidden ? "看正文" : "收起正文";
  } }, "看正文");
  return { button: btn, pre };
}

/** 审计流水：谁在什么时候对哪个服务做了什么。 */
export function historyList(audit: readonly AuditRow[]): HTMLElement {
  const NAME: Readonly<Record<string, string>> = { save: "保存版本", activate: "激活", upgrade: "升级", rollback: "回退", disable: "禁用", enable: "启用", delete: "删除", rename: "重命名" };
  const list = h("div", { class: "hist" });
  if (audit.length === 0) list.appendChild(h("div", { class: "empty" }, "还没有操作记录。"));
  for (const event of audit) {
    list.appendChild(h("div", { class: "hist-item" },
      h("span", { class: "when" }, fmt.time(event.at)),
      h("span", { class: "who" }, event.actorId),
      h("span", null, tag(NAME[event.type] ?? event.type, event.type === "disable" ? "tag-off" : event.type === "activate" || event.type === "enable" ? "tag-on" : "tag-info")),
      h("span", null, `${event.serviceName}${event.version === undefined ? "" : ` v${event.version}`}`)));
  }
  return list;
}

export function hiddenIf(condition: boolean): Record<string, string> {
  return condition ? { hidden: "" } : {};
}

export { icon };
