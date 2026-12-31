/**
 * 数据服务列表：左边选数据源，右边列出它上面的服务；可以激活、禁用、调试、查看，也可以从这里新建。
 */
import type { DatasourceView, ServiceListItem } from "../../../src/adapters/console/types.ts";
import { activateFlow, toggleEnabled } from "../actions.ts";
import { api } from "../api.ts";
import { exposeTags, person, statusTags } from "../components.ts";
import { go } from "../state.ts";
import { RISK_NAME, button, fmt, h, icon, stateBox, tag } from "../ui.ts";
import type { Child } from "../ui.ts";

const STATUS_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ["all", "全部状态"], ["mine", "待我激活"], ["pending", "草稿 · 待激活"], ["active", "已激活"], ["disabled", "已禁用"],
];

/** 列表页的 URL：#/services?ds=…&q=…&status=…（标准查询串；三者为空时就是 #/services）。 */
function hashOf(ds: string, keyword: string, status: string): string {
  const params = new URLSearchParams();
  if (ds !== "") params.set("ds", ds);
  if (keyword.trim() !== "") params.set("q", keyword.trim());
  if (status !== "all") params.set("status", status);
  const text = params.toString();
  return `#/services${text === "" ? "" : `?${text}`}`;
}

export async function renderServices(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const ds = params.get("ds") ?? "";
  const keyword = (params.get("q") ?? "").trim();
  const rawStatus = params.get("status") ?? "all";
  const status = STATUS_OPTIONS.some(([key]) => key === rawStatus) ? rawStatus : "all";
  const [data, sources] = await Promise.all([api.services(ds === "" ? undefined : ds), api.datasources()]);
  await draw(main, data.services, sources.datasources, ds, keyword, sources.total, status);
}

async function draw(main: HTMLElement, services: readonly ServiceListItem[], datasources: readonly DatasourceView[], ds: string, keyword: string, totalServices: number, status: string): Promise<void> {
  let currentQuery = keyword;
  let currentStatus = status;
  const refresh = (): void => {
    go(hashOf(ds, currentQuery, currentStatus));
  };
  const total = services.length;

  // 左栏：数据源
  const dsList = h("div", { class: "ds-list" }, h("h2", null, "数据源"));
  const dsButton = (id: string, name: string, meta: string, count: number, iconName: string): HTMLButtonElement =>
    h("button", { class: "ds-item", type: "button", "aria-pressed": id === ds ? "true" : "false", onClick: () => go(hashOf(id, currentQuery, currentStatus)) },
      h("span", { class: "ic" }, icon(iconName)),
      h("span", { class: "body" }, h("span", { class: "top" }, h("span", { class: "name" }, name), h("span", { class: "count" }, `${count} 个服务`)), h("span", { class: "meta" }, meta)));
  dsList.appendChild(dsButton("", "全部数据源", `${datasources.length} 个数据源 · ${datasources.reduce((sum, item) => sum + item.tables.length, 0)} 张表`, totalServices, "layers"));
  for (const item of datasources) {
    dsList.appendChild(dsButton(item.id, item.name, `${item.dialect} · ${item.tables.length} 张表 · 默认${RISK_NAME[item.defaultRisk] ?? item.defaultRisk}`, item.serviceCount, "database"));
  }
  dsList.appendChild(h("div", { class: "ds-note" }, "数据源配置来自语义管理平台。这里只读；选中后只显示直接查它的服务（只嵌套调用别的服务的不算）。"));

  // 右栏：服务表
  const search = h("input", {
    type: "search", placeholder: "按名称或标识过滤", "aria-label": "按名称或标识过滤", value: keyword,
    onInput: (event: Event) => {
      const value = (event.currentTarget as HTMLInputElement).value;
      window.history.replaceState(null, "", hashOf(ds, value, currentStatus));
      filterRows(value);
    },
  });
  search.style.width = "240px";
  const statusSel = h("select", { "aria-label": "按状态筛选" }, ...STATUS_OPTIONS.map(([key, label]) => h("option", { value: key }, label)));
  statusSel.value = status;
  statusSel.addEventListener("change", () => {
    currentStatus = statusSel.value;
    window.history.replaceState(null, "", hashOf(ds, search.value, currentStatus));
    filterRows(search.value);
  });
  const searchBox = h("div", { class: "search" }, icon("search"), search);
  const rowsBox = h("div");
  const tbody = h("tbody");
  const visibleCount = h("span", { class: "muted small" });

  const renderRows = (list: readonly ServiceListItem[]): void => {
    tbody.replaceChildren();
    for (const item of list) tbody.appendChild(row(item, refresh));
    if (list.length === 0) {
      // 区分「搜索/筛选没有匹配」与「这个数据源本来没有服务」
      const filtered = currentQuery.trim() !== "" || currentStatus !== "all";
      const empty = filtered
        ? stateBox("empty", "没有符合条件的服务", "换个关键词、状态或数据源筛选；也可以清空搜索框看全部服务。")
        : stateBox("empty", "这个数据源上还没有服务", "从「新建服务」开始：说一句话，调试满意后完成。");
      tbody.appendChild(h("tr", null, h("td", { colspan: "7" }, empty)));
    }
    visibleCount.textContent = `${list.length} / ${total} 个服务`;
  };
  const filterRows = (q: string): void => {
    currentQuery = q.trim();
    const needle = currentQuery.toLowerCase();
    const list = services.filter((item) => {
      if (needle !== "" && !`${item.name} ${item.id}`.toLowerCase().includes(needle)) return false;
      if (currentStatus === "mine") return item.canActivate === true && (item.status === "draft" || item.pendingVersion !== undefined);
      if (currentStatus === "pending") return item.status === "draft" || item.pendingVersion !== undefined;
      if (currentStatus === "active" || currentStatus === "disabled") return item.status === currentStatus;
      return true;
    });
    renderRows(list);
  };
  filterRows(keyword);

  const tableEl = h("table", null,
    h("thead", null, h("tr", null, ...["服务", "状态", "暴露方式", "密级", "近 7 天调用", "负责人", "操作"].map((title) => h("th", { scope: "col" }, title)))),
    tbody);
  rowsBox.appendChild(h("div", { class: "table-wrap" }, tableEl));

  const card = h("section", { class: "panel" },
    h("div", { class: "panel-head" }, h("h2", null, ds === "" ? "全部服务" : `用到「${datasources.find((item) => item.id === ds)?.name ?? ds}」的服务`), visibleCount, statusSel, searchBox,
      button("新建服务", { kind: "primary", iconName: "plus", onClick: () => go("#/create") })),
    rowsBox,
    h("div", { class: "foot-note" }, "列表显示每个服务当前生效的版本（没激活过的是最新版本）。页面上的写操作只有激活与禁用；新版本通过「新建服务」的对话生成。直接打开的服务没有权限时不会出现在列表里。"));

  main.replaceChildren(
    h("div", { class: "view-head" },
      h("div", { class: "lead" }, h("h1", null, "数据服务"), h("p", null, "选择数据源，查看、激活、禁用、调试上面的数据服务。协议 2.0 的服务同时暴露为接口、MCP 工具或定时任务。"))),
    h("div", { class: "services-layout" }, h("aside", { class: "panel ds-list-host" }, dsList), card));
}

function row(item: ServiceListItem, refresh: () => void): HTMLTableRowElement {
  const versionChip = item.activeVersion === undefined ? h("span", { class: "ver" }, `v${item.latestVersion}`) : h("span", { class: "ver" }, `v${item.activeVersion}`);
  const name = h("div", { class: "svc-name" },
    h("div", { class: "idline" }, h("b", null, h("a", { href: `#/service/${encodeURIComponent(item.id)}`, class: "svc-link" }, item.name)), versionChip),
    h("span", { class: "mono small" }, item.id),
    h("small", { title: item.description }, item.description));
  const calls: Child = item.calls7d === undefined
    ? h("span", { class: "muted" }, "—")
    : h("div", { class: "svc-exp" }, h("span", { class: "num" }, fmt.num(item.calls7d)), h("span", { class: `sub ${(item.errorRate7d ?? 0) > 0.02 ? "danger-text" : ""}` }, `错误率 ${fmt.pct(item.errorRate7d ?? 0)}`));
  const actions = h("div", { class: "row-actions" });
  const canTouch = item.status !== "draft";
  if ((item.pendingVersion !== undefined || item.status === "draft") && item.canActivate !== false) {
    actions.appendChild(button("激活", { size: "sm", iconName: "check", onClick: () => { void activateFlow(item.id, item.pendingVersion ?? item.latestVersion, refresh); } }));
  }
  actions.appendChild(button("调试", { size: "sm", iconName: "play", onClick: () => go(`#/service/${encodeURIComponent(item.id)}?tab=debug&version=${item.latestVersion}`) }));
  if (canTouch) {
    actions.appendChild(item.enabled
      ? button("禁用", { size: "sm", onClick: () => { void toggleEnabled(item, refresh); } })
      : button("启用", { size: "sm", iconName: "refresh", onClick: () => { void toggleEnabled(item, refresh); } }));
  }
  const riskTagEl = tag(RISK_NAME[item.risk] ?? item.risk, `tag-risk-${item.risk}`);
  return h("tr", null,
    h("td", null, name),
    h("td", null, statusTags(item)),
    h("td", null, exposeTags(item.expose, { compact: true })),
    h("td", null, riskTagEl),
    h("td", null, calls),
    h("td", null, person(item.ownerName)),
    h("td", null, actions));
}
