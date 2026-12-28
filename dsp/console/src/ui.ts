/**
 * 页面的基础工具：建节点、图标、标签、提示、弹层、格式化、XML 高亮。不依赖任何框架。
 */

export type Child = Node | string | number | null | undefined | false;

type Attrs = Record<string, unknown>;

function isChild(value: unknown): value is Child {
  return value instanceof Node || typeof value === "string" || typeof value === "number";
}

/** 常用标签对应的元素类型，让 h("input") 直接得到 HTMLInputElement。 */
interface TagMap {
  input: HTMLInputElement; select: HTMLSelectElement; textarea: HTMLTextAreaElement; button: HTMLButtonElement; option: HTMLOptionElement;
  a: HTMLAnchorElement; tr: HTMLTableRowElement; td: HTMLTableCellElement; th: HTMLTableCellElement; table: HTMLTableElement; pre: HTMLPreElement;
  form: HTMLFormElement; label: HTMLLabelElement; img: HTMLImageElement; svg: SVGElement; ul: HTMLUListElement; ol: HTMLOListElement; li: HTMLLIElement;
}

/** 建一个元素。on 开头的属性当事件监听；值为 false 或 undefined 的属性不设。 */
export function h<K extends keyof TagMap>(tag: K, attrs?: Attrs | null, ...children: Child[]): TagMap[K];
export function h(tag: string, attrs?: Attrs | null, ...children: Child[]): HTMLElement;
export function h(tag: string, attrs?: Attrs | null, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === false || value === null) continue;
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === "class") {
      el.className = String(value);
    } else if (value === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(value));
    }
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
  }
}

export function icon(name: string, cls = "icon"): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

/** 图标 + 文字的按钮。 */
export function button(label: string, options: { kind?: "primary" | "danger" | "ghost"; size?: "sm"; className?: string; iconName?: string; onClick?: (event: MouseEvent) => void; disabled?: boolean; title?: string; type?: "button" | "submit"; ariaLabel?: string } = {}): HTMLButtonElement {
  const classes = ["btn"];
  if (options.kind === "primary") classes.push("btn-primary");
  if (options.kind === "danger") classes.push("btn-danger");
  if (options.kind === "ghost") classes.push("btn-ghost");
  if (options.size === "sm") classes.push("btn-sm");
  if (options.className !== undefined) classes.push(options.className);
  const el = h("button", { class: classes.join(" "), type: options.type ?? "button", title: options.title, disabled: options.disabled, onClick: options.onClick, "aria-label": options.ariaLabel });
  if (options.iconName !== undefined) el.appendChild(icon(options.iconName));
  el.appendChild(document.createTextNode(label));
  return el;
}

export function tag(text: string, cls: string, iconName?: string): HTMLElement {
  return h("span", { class: `tag ${cls}` }, iconName === undefined ? "" : icon(iconName), text);
}

// ───────────── 格式化 ─────────────

const NUM = new Intl.NumberFormat("zh-CN");

export const fmt = {
  num: (value: number | null | undefined): string => (value === null || value === undefined ? "—" : NUM.format(value)),
  pct: (rate: number | null | undefined, digits = 1): string => (rate === null || rate === undefined ? "—" : `${(rate * 100).toFixed(digits)}%`),
  ms: (value: number | null | undefined): string => (value === null || value === undefined ? "—" : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`),
  /** 本地时间：MM-DD HH:mm:ss */
  time: (iso: string | undefined): string => (iso === undefined ? "—" : local(new Date(iso), true)),
  /** 本地时间：HH:mm */
  short: (iso: string): string => {
    const d = new Date(iso);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  },
  bytes: (text: string): string => `${(new Blob([text]).size / 1024).toFixed(1)} KB`,
  /** 时长：不足一秒给毫秒，整分钟、整小时给单位，其余给秒 */
  duration: (ms: number): string => (ms < 1000 ? `${ms} ms` : ms % 3_600_000 === 0 ? `${ms / 3_600_000} 小时` : ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`),
};

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function local(d: Date, seconds: boolean): string {
  const base = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return seconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export const RISK_NAME: Readonly<Record<string, string>> = { low: "低敏", internal: "内部", secret: "秘密", confidential: "机密" };
export const ERROR_LABEL: Readonly<Record<string, string>> = {
  XML_PARSE: "XML 语法错误", SCHEMA: "结构不合规", SEMANTIC: "语义问题", EXPR: "表达式错误", SQL: "SQL 渲染或约束", INPUT: "入参不合法",
  AUTH: "未登录", FORBIDDEN: "无权限", RATE: "超过限流", NOT_FOUND: "不存在", CONFLICT: "状态冲突", TOOL: "工具执行失败", TIMEOUT: "超时",
  TRUNCATED: "结果被截断", LIMIT: "超过上限", INTERNAL: "内部错误",
};
export const LAYER_NAME: Readonly<Record<string, string>> = { datasource: "数据源层", memory: "内存层", external: "外部调用", model: "大模型", protocol: "协议嵌套" };
export const TOOL_NAME: Readonly<Record<string, string>> = { sql: "sql", formula: "formula", expr: "expr", script: "script", http: "http", render: "render", llm: "llm", protocol: "protocol" };
export const TYPE_NAME: Readonly<Record<string, string>> = {
  integer: "整数", number: "小数", string: "字符串", enum: "枚举", boolean: "布尔", date: "日期", datetime: "日期时间", file: "文件", json: "JSON", array: "数组",
};

export function riskTag(risk: string | undefined): HTMLElement {
  return tag(`密级：${RISK_NAME[risk ?? "low"] ?? risk}`, `tag-risk-${risk ?? "low"}`);
}

// ───────────── 提示与弹层 ─────────────

export function toast(message: string, kind: "ok" | "warn" | "danger" = "ok"): void {
  const host = document.getElementById("toast");
  if (host === null) return;
  const el = h("div", { class: `toast ${kind === "ok" ? "" : `is-${kind}`}`, role: kind === "ok" ? "status" : "alert" }, icon(kind === "ok" ? "check" : kind === "warn" ? "alert" : "x"));
  el.appendChild(h("span", null, message));
  host.appendChild(el);
  window.setTimeout(() => el.remove(), kind === "ok" ? 4200 : 8000);
}

export interface ModalAction {
  label: string;
  kind?: "primary" | "danger";
  onClick?: () => void | Promise<void>;
  disabled?: boolean;
}

export interface ModalHandle {
  close(): void;
  /** 弹层主体，可以在里面继续画内容。 */
  body: HTMLElement;
  foot: HTMLElement;
  /** 底部按钮，顺序与 actions 一致；要按状态改可用性时用。 */
  readonly buttons: readonly HTMLButtonElement[];
  setBusy(busy: boolean): void;
}

/** 居中弹层。点遮罩或右上角关闭按钮关闭。 */
export function modal(options: { title: string; wide?: boolean; body?: Node | Child[]; actions?: ModalAction[]; onClose?: () => void }): ModalHandle {
  const root = document.getElementById("modal-root") ?? document.body;
  const body = h("div", { class: "modal-body" });
  if (options.body !== undefined) append(body, options.body instanceof Node ? [options.body] : options.body);
  const foot = h("div", { class: "modal-foot" });
  const buttons: HTMLButtonElement[] = [];
  const box = h("div", { class: `modal ${options.wide ? "modal-wide" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": options.title },
    h("div", { class: "modal-head" }, h("h2", null, options.title), button("关闭", { kind: "ghost", iconName: "x", onClick: () => close() })),
    body, foot);
  const backdrop = h("div", { class: "modal-bg", onClick: (event: MouseEvent) => { if (event.target === backdrop) close(); } }, box);
  const close = (): void => {
    backdrop.remove();
    options.onClose?.();
  };
  for (const action of options.actions ?? []) {
    const btn = button(action.label, { kind: action.kind, disabled: action.disabled, onClick: async () => {
      try {
        await action.onClick?.();
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "danger");
      }
    } });
    buttons.push(btn);
    foot.appendChild(btn);
  }
  if ((options.actions ?? []).length === 0) foot.remove();
  root.appendChild(backdrop);
  const first = box.querySelector<HTMLElement>("button:not(:disabled), input, select, textarea");
  first?.focus();
  return {
    body,
    foot,
    buttons,
    close,
    setBusy(busy: boolean): void {
      for (const btn of buttons) {
        if (busy) {
          btn.dataset.enabled = btn.disabled ? "0" : "1";
          btn.disabled = true;
        } else {
          btn.disabled = btn.dataset.enabled === "0";
        }
      }
    },
  };
}

/** 确认框：返回一个 Promise，确定时 resolve(true)。 */
export function confirm(options: { title: string; body: Child[]; okLabel?: string; okKind?: "primary" | "danger" }): Promise<boolean> {
  return new Promise((resolve) => {
    let answer = false;
    const handle = modal({
      title: options.title,
      body: options.body,
      actions: [
        { label: "取消", onClick: () => handle.close() },
        {
          label: options.okLabel ?? "确定",
          kind: options.okKind ?? "primary",
          onClick: () => {
            answer = true;
            handle.close();
          },
        },
      ],
      onClose: () => resolve(answer),
    });
  });
}

// ───────────── 内容块 ─────────────

export function codeBlock(text: string, wrap = true): HTMLElement {
  return h("pre", { class: `code ${wrap ? "wrap" : ""}` }, text.trim());
}

/** XML 高亮：标签名、属性名、字符串、注释、CDATA。纯展示，用正则分段。 */
export function xmlBlock(xml: string): HTMLElement {
  const pre = h("pre", { class: "xml" });
  const re = /(<!--[\s\S]*?-->)|(<!\[CDATA\[[\s\S]*?\]\]>)|(<\/?)([\w:.-]+)|([\w:.-]+)(=)("(?:[^"]*)")|(<\/?>)/g;
  let last = 0;
  for (const m of xml.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) pre.appendChild(document.createTextNode(xml.slice(last, at)));
    const [whole, comment, cdata, open, name, attrName, eq, quoted, punct] = m;
    if (comment !== undefined) pre.appendChild(h("span", { class: "c" }, whole));
    else if (cdata !== undefined) pre.appendChild(h("span", { class: "s" }, whole));
    else if (open !== undefined) {
      pre.append(h("span", { class: "t" }, open), h("span", { class: "t" }, name ?? ""));
    } else if (attrName !== undefined) {
      pre.append(document.createTextNode(" "), h("span", { class: "a" }, attrName), document.createTextNode(eq ?? "="), h("span", { class: "s" }, quoted ?? ""));
    } else if (punct !== undefined) pre.appendChild(h("span", { class: "t" }, punct));
    else pre.appendChild(document.createTextNode(whole));
    last = at + whole.length;
  }
  if (last < xml.length) pre.appendChild(document.createTextNode(xml.slice(last)));
  return pre;
}

export function jsonBlock(value: unknown): HTMLElement {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return h("pre", { class: "json" }, text);
}

/** 带标题的内容卡片。 */
export function panel(title: string, options: { body?: Child[]; head?: Child[]; className?: string } = {}): HTMLElement {
  return h("section", { class: `cell ${options.className ?? ""}` },
    h("div", { class: "panel-head" }, h("h2", { class: "grow" }, title), ...(options.head ?? [])),
    h("div", { class: "panel-body" }, ...(options.body ?? [])));
}

export function table(headers: readonly string[], rows: readonly Child[][], options: { className?: string; empty?: string } = {}): HTMLElement {
  const wrap = h("div", { class: `table-wrap ${options.className ?? ""}` });
  if (rows.length === 0) {
    wrap.appendChild(h("div", { class: "empty" }, options.empty ?? "没有数据"));
    return wrap;
  }
  const t = h("table", null, h("thead", null, h("tr", null, ...headers.map((header) => h("th", { scope: "col" }, header)))));
  const tbody = h("tbody");
  for (const row of rows) tbody.appendChild(h("tr", null, ...row.map((cell) => h("td", null, cell))));
  t.appendChild(tbody);
  wrap.appendChild(t);
  return wrap;
}

export function stateBox(kind: "empty" | "error" | "loading", title: string, text?: string, actions?: Child[]): HTMLElement {
  const box = h("div", { class: `state-box is-${kind}` },
    kind === "loading" ? icon("spinner", "icon icon-lg spin") : icon(kind === "error" ? "alert" : "info", "icon icon-lg"),
    h("h3", null, title), text === undefined ? "" : h("p", null, text));
  for (const action of actions ?? []) if (isChild(action)) append(box, [action]);
  return box;
}

/** 错误卡片：错误码、说明、修复提示。 */
export function errorCard(error: { code: string; message: string; hint?: string; path?: string; stepId?: string }, options: { title?: string; warn?: boolean } = {}): HTMLElement {
  const rows: Child[] = [h("dt", null, "说明"), h("dd", null, error.message)];
  if (error.hint !== undefined) rows.push(h("dt", null, "怎么修"), h("dd", null, error.hint));
  if (error.path !== undefined || error.stepId !== undefined) rows.push(h("dt", null, "位置"), h("dd", { class: "mono" }, error.stepId === undefined ? error.path ?? "" : `步骤 ${error.stepId}${error.path === undefined ? "" : `（${error.path}）`}`));
  return h("div", { class: `err-card ${options.warn ? "is-warn" : ""}` },
    h("div", { class: "err-card-head" }, icon(options.warn ? "alert" : "x"), options.title ?? (options.warn ? "提醒" : "出错了"), h("span", { class: "code" }, error.code)),
    h("dl", { class: "err-card-body" }, ...rows));
}

export function issueList(issues: ReadonlyArray<{ code: string; message: string; hint?: string; path?: string }>): HTMLElement {
  return h("div", { class: "stack" }, ...issues.map((issue) => errorCard(issue, { title: issue.message, warn: false })));
}

export function copyButton(getText: () => string, label = "复制"): HTMLButtonElement {
  const btn = button(label, { size: "sm", iconName: "copy", onClick: async () => {
    try {
      await navigator.clipboard.writeText(getText());
      toast("已复制到剪贴板");
    } catch {
      toast("浏览器不允许访问剪贴板，请手动选中复制", "warn");
    }
  } });
  return btn;
}

/** 表格形式的产物样本。 */
export function sampleTable(sample: { columns: ReadonlyArray<{ name: string }>; rows: readonly unknown[][]; rowCount: number; truncated: boolean }): HTMLElement {
  const head = sample.columns.map((column) => column.name);
  const body = sample.rows.map((row) => row.map((cell) => (cell === null || cell === undefined ? h("span", { class: "muted" }, "空") : typeof cell === "object" ? JSON.stringify(cell) : String(cell))));
  const wrap = table(head, body, { empty: "0 行" });
  wrap.prepend(h("div", { class: "row", style: "padding:var(--s-2) var(--s-3);border-bottom:1px solid var(--divider);font-size:13px;color:var(--muted)" },
    h("span", null, `${sample.rowCount} 行 × ${sample.columns.length} 列`), sample.truncated ? tag("只显示前 50 行", "tag-warn") : ""));
  return wrap;
}

/** 键值对列表。 */
export function kv(pairs: ReadonlyArray<readonly [string, Child]>): HTMLElement {
  return h("dl", { class: "kv" }, ...pairs.flatMap(([key, value]) => [h("dt", null, key), h("dd", null, value)]));
}

/** 负责人：头像加名字。 */
export function person(name: string): HTMLElement {
  return h("span", { class: "file-demo" }, h("span", { class: "avatar", "aria-hidden": "true" }, name.slice(0, 1)), name);
}

export function spinner(text: string): HTMLElement {
  return h("div", { class: "thinking" }, icon("spinner", "icon spin"), text);
}
