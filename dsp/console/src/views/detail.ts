/**
 * 服务详情页的外框：头部、操作按钮、页签切换、版本选择。页签内容在 detail-tabs.ts。
 */
import { activateFlow, deleteServiceFlow, renameFlow, rollbackFlow, runScheduleFlow, toggleEnabled } from "../actions.ts";
import { api } from "../api.ts";
import { setCrumbs } from "../chrome.ts";
import { statusTags } from "../components.ts";
import { go, user } from "../state.ts";
import { button, confirm, fmt, h, person, riskTag, tag } from "../ui.ts";
import { tabPanel } from "./detail-tabs.ts";

export const TABS: ReadonlyArray<readonly [string, string]> = [["overview", "概览"], ["steps", "步骤"], ["protocol", "协议"], ["versions", "版本"], ["calls", "调用记录"], ["debug", "调试与试调用"]];

export interface DetailContext {
  detail: import("../../../src/adapters/console/types.ts").ServiceDetail;
  tab: string;
  href(tab: string, version?: number): string;
  refresh(): void;
}

export async function renderService(main: HTMLElement, params: URLSearchParams, segs: readonly string[]): Promise<void> {
  const id = segs[1] ?? "";
  const tab = params.get("tab") ?? "overview";
  const rawVersion = params.get("version");
  const detail = await api.service(id, rawVersion === null ? undefined : Number(rawVersion));
  setCrumbs([{ label: "数据服务", href: "#/services" }, { label: detail.service.name }]);
  document.title = `${detail.service.name} · 协议工坊`;

  const ctx: DetailContext = {
    detail,
    tab,
    href: (name, version = detail.version) => `#/service/${encodeURIComponent(id)}?tab=${name}&version=${version}`,
    refresh: () => { void renderService(main, params, segs); },
  };
  main.replaceChildren(h("div", { class: "stack" }, header(ctx), body(ctx)));
}

function header(ctx: DetailContext): HTMLElement {
  const s = ctx.detail.service;
  const actions = h("div", { class: "view-actions" });
  const pending = s.pendingVersion ?? (s.status === "draft" ? s.latestVersion : undefined);
  const me = user();
  const canManage = me !== null && (me.isAdmin || me.id === s.ownerId);
  if (pending !== undefined) {
    const blocked = pending === ctx.detail.version && !ctx.detail.gate.canActivate;
    actions.appendChild(button(`激活 v${pending}`, { kind: "primary", iconName: "check", disabled: blocked,
      title: blocked ? (ctx.detail.gate.hint ?? "当前账号不能激活这个版本") : undefined,
      onClick: () => { void activateFlow(s.id, pending, ctx.refresh); } }));
  }
  if (s.status !== "draft") {
    actions.appendChild(s.enabled
      ? button("禁用", { iconName: "x", onClick: () => { void toggleEnabled(s, ctx.refresh); } })
      : button("启用", { iconName: "refresh", onClick: () => { void toggleEnabled(s, ctx.refresh); } }));
  }
  if (ctx.detail.versions.some((version) => version.state === "retired")) {
    // 更早的版本都与生效版本不兼容时不能一键回退：按钮留着，但不可点，并说明原因
    const to = ctx.detail.rollbackTo;
    actions.appendChild(button("回退到上一版", { iconName: "history", disabled: to === undefined,
      title: to === undefined ? "更早的版本都与当前生效版本不兼容，不能一键回退；要回去，请到「版本」页签里点旧版本旁的「激活此版本」" : `回到 v${to}`,
      onClick: () => { void rollbackFlow(s, to, ctx.refresh); } }));
  }
  if (ctx.detail.expose.some((expose) => expose.kind === "schedule")) actions.appendChild(button("手动触发定时", { iconName: "clock", onClick: () => { void runScheduleFlow(s, ctx.refresh); } }));
  if (canManage) {
    actions.appendChild(button("重命名", { iconName: "code", onClick: () => { void renameFlow(s.id, s.name, ctx.refresh); } }));
    actions.appendChild(button("删除服务", { kind: "danger", iconName: "x", onClick: () => { void deleteServiceFlow(s.id, s.name, ctx.refresh); } }));
  }
  const latestVersion = Math.max(...ctx.detail.versions.map((version) => version.version), ctx.detail.version);
  const baseNote = ctx.detail.version !== latestVersion
    ? `当前查看的是 v${ctx.detail.version}，历史版本不能直接作为修改基线；将基于最新版本 v${latestVersion} 生成新版本。` : undefined;
  actions.appendChild(button("生成新版本", { iconName: "message", title: baseNote, onClick: () => {
    const enter = (): void => go(`#/create?service=${encodeURIComponent(s.id)}&name=${encodeURIComponent(s.name)}`);
    if (baseNote === undefined) enter();
    else void confirm({ title: "生成新版本", body: [h("p", null, baseNote)], okLabel: `基于最新版本 v${latestVersion} 继续` }).then((ok) => { if (ok) enter(); });
  } }));
  actions.appendChild(button("监控", { iconName: "chart", onClick: () => go(`#/monitor?serviceId=${encodeURIComponent(s.id)}`) }));

  return h("section", { class: "panel" },
    h("div", { class: "svc-head" },
      h("div", { class: "title" }, h("h1", null, s.name), h("span", { class: "mono muted" }, s.id), h("span", { class: "ver" }, `v${ctx.detail.version}`), statusTags(s), riskTag(ctx.detail.facts.risk)),
      h("p", null, s.description === "" ? "（没有描述）" : s.description),
      h("div", { class: "meta" },
        h("span", null, "负责人 ", person(s.ownerName)),
        h("span", null, `创建于 ${fmt.time(s.createdAt)}`),
        h("span", null, `最近更新 ${fmt.time(s.updatedAt)}`),
        s.calls7d === undefined ? "" : h("span", null, `近 7 天调用 ${fmt.num(s.calls7d)} 次，错误率 ${fmt.pct(s.errorRate7d ?? 0)}`),
        ctx.detail.facts.nondeterministic ? tag("不缓存", "tag-warn") : "",
        ctx.detail.facts.dependsOnCaller ? tag("结果依赖调用者", "tag-second") : ""),
      actions));
}

function body(ctx: DetailContext): HTMLElement {
  const tabs = h("div", { class: "tabs", role: "tablist" });
  for (const [key, label] of TABS) {
    tabs.appendChild(h("button", { type: "button", role: "tab", "aria-selected": key === ctx.tab ? "true" : "false", onClick: () => go(ctx.href(key)) }, label));
  }
  const select = h("select", { "aria-label": "查看的版本", onChange: (event: Event) => go(ctx.href(ctx.tab, Number((event.currentTarget as HTMLSelectElement).value))) });
  for (const version of ctx.detail.versions) {
    const label = version.state === "active" ? "生效" : version.state === "draft" ? "草稿" : "历史";
    const compat = version.compat === undefined || version.state === "active" ? "" : version.compat.compatible ? " · 兼容" : " · 不兼容";
    const option = h("option", { value: String(version.version) }, `v${version.version} · ${label}${compat}`);
    if (version.version === ctx.detail.version) option.selected = true;
    select.appendChild(option);
  }
  return h("section", { class: "panel" }, h("div", { class: "toolbar" }, tabs, h("label", { class: "row small muted" }, "查看版本", select)), h("div", { class: "tab-panel" }, tabPanel(ctx, ctx.detail.service.id)));
}
