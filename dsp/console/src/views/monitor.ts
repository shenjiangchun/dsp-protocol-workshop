/**
 * 调用监控：指标卡、调用趋势、错误分布、服务排行、最近调用（可下钻）。
 * 时间范围四档：近 24 小时按小时分桶，近 7、30、90 天按天分桶（服务端按跨度决定）。
 */
import { callsTable } from "../calls.ts";
import { api } from "../api.ts";
import { go, state } from "../state.ts";
import { button, fmt, h, stateBox } from "../ui.ts";
import type { MonitorView } from "../../../src/adapters/console/types.ts";

const SVG = "http://www.w3.org/2000/svg";

/** 页面上可选的时间范围：参数值与按钮上的字。默认近 7 天。 */
export const RANGES: ReadonlyArray<readonly [string, string]> = [["24h", "近 24 小时"], ["7d", "近 7 天"], ["30d", "近 30 天"], ["90d", "近 90 天"]];
const DEFAULT_RANGE = "7d";

const rangeLabel = (range: string): string => RANGES.find(([key]) => key === range)?.[1] ?? rangeLabel(DEFAULT_RANGE);

function svgEl(tag: string, attrs: Record<string, string | number> = {}): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
}

/** 横轴与悬浮提示上的时刻：小时桶写 14:00，天桶写 12/27。 */
function axisLabel(iso: string, bucket: MonitorView["bucket"]): string {
  const d = new Date(iso);
  if (bucket === "hour") return `${String(d.getHours()).padStart(2, "0")}:00`;
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

/**
 * 调用趋势柱状图：柱高是调用次数，底部红色是其中的错误次数。
 * 画在固定宽度的 viewBox 里，再按容器宽度缩放，不会撑破面板。窄屏（窗口不到 720px）改用窄一点的 viewBox：
 * 同样的缩放比例下字还认得出，横轴只标四个时刻。柱子多（90 天）时横轴最多标八个时刻。
 */
function trendChart(view: MonitorView): SVGElement {
  const narrow = window.innerWidth < 720;
  const W = narrow ? 360 : 760;
  const H = 280;
  const padL = 44;
  const padR = 12;
  const padT = 14;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const buckets = view.buckets;
  const max = Math.max(1, ...buckets.map((bucket) => bucket.calls));
  const svg = svgEl("svg", { class: "chart", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "调用趋势" });
  for (const ratio of [0, 0.5, 1]) {
    const y = padT + innerH - innerH * ratio;
    svg.appendChild(svgEl("line", { class: "axis-y", x1: padL, x2: W - padR, y1: y, y2: y }));
    const label = svgEl("text", { x: padL - 8, y: y + 4, "text-anchor": "end" });
    label.textContent = fmt.num(Math.round(max * ratio));
    svg.appendChild(label);
  }
  const bw = buckets.length === 0 ? 0 : innerW / buckets.length;
  const every = Math.max(1, Math.ceil(buckets.length / (narrow ? 4 : 8)));
  buckets.forEach((bucket, index) => {
    const x = padL + index * bw;
    const callsH = (bucket.calls / max) * innerH;
    const errH = (bucket.errors / max) * innerH;
    const group = svgEl("g");
    const title = svgEl("title");
    title.textContent = `${axisLabel(bucket.start, view.bucket)}${view.bucket === "hour" ? " 起" : ""}：${fmt.num(bucket.calls)} 次调用，${fmt.num(bucket.errors)} 次错误，P95 ${fmt.ms(bucket.p95Ms)}`;
    group.appendChild(title);
    if (bucket.calls > 0) {
      group.appendChild(svgEl("rect", { class: "bar", x: x + bw * 0.12, y: padT + innerH - callsH, width: bw * 0.76, height: Math.max(callsH, 1), rx: 2 }));
      if (bucket.errors > 0) group.appendChild(svgEl("rect", { class: "bar-err", x: x + bw * 0.12, y: padT + innerH - errH, width: bw * 0.76, height: Math.max(errH, 1.5) }));
    }
    svg.appendChild(group);
    if (index % every === 0) {
      const text = svgEl("text", { class: "bar-label", x: x + bw / 2, y: H - 12, "text-anchor": "middle" });
      text.textContent = axisLabel(bucket.start, view.bucket);
      svg.appendChild(text);
    }
  });
  return svg;
}

function kpi(label: string, value: string, sub?: ReturnType<typeof h>, accent = false): HTMLElement {
  const box = h("div", { class: "kpi panel" }, h("span", { class: "label" }, label), h("span", { class: `value ${accent ? "accent" : ""}` }, value));
  if (sub !== undefined) box.appendChild(sub);
  return box;
}

export async function renderMonitor(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const serviceId = params.get("serviceId") ?? "";
  const range = RANGES.some(([key]) => key === params.get("range")) ? (params.get("range") ?? DEFAULT_RANGE) : DEFAULT_RANGE;
  const href = (next: { serviceId?: string; range?: string }): string => {
    const q = new URLSearchParams();
    const sid = next.serviceId ?? serviceId;
    const r = next.range ?? range;
    if (sid !== "") q.set("serviceId", sid);
    if (r !== DEFAULT_RANGE) q.set("range", r);
    const text = q.toString();
    return `#/monitor${text === "" ? "" : `?${text}`}`;
  };
  // 范围交给服务端按档取（到当前时刻）；默认那档不带参数
  const view = await api.monitor({ serviceId, range: range === DEFAULT_RANGE ? undefined : range });
  await draw(main, view, href, serviceId, range);
}

async function draw(main: HTMLElement, view: MonitorView, href: (next: { serviceId?: string; range?: string }) => string, serviceId: string, range: string): Promise<void> {
  const label = rangeLabel(range);
  const seg = h("div", { class: "seg", role: "group", "aria-label": "时间范围" },
    ...RANGES.map(([key, text]) => h("button", { type: "button", "aria-pressed": key === range ? "true" : "false", onClick: () => go(href({ range: key })) }, text)));
  const select = h("select", { "aria-label": "服务", onChange: (event: Event) => go(href({ serviceId: (event.currentTarget as HTMLSelectElement).value })) },
    h("option", { value: "" }, "全部服务"), ...view.services.map((service) => h("option", { value: service.id, selected: service.id === serviceId ? "" : undefined }, service.name)));
  const current = view.services.find((service) => service.id === serviceId);

  const kpis = h("div", { class: "kpis" },
    kpi("调用次数", fmt.num(view.calls), h("span", { class: "delta" }, `${label}${current === undefined ? " · 全部服务" : ` · ${current.name}`}${view.nestedCalls === 0 ? "" : `，另有 ${fmt.num(view.nestedCalls)} 次被嵌套调用`}`), true),
    kpi("错误率", fmt.pct(view.errorRate), h("span", { class: `delta ${(view.errorRate > 0.02 ? "down" : "")}` }, `${fmt.num(view.errors)} 次失败`)),
    kpi("P50 耗时", fmt.ms(view.p50Ms), h("span", { class: "delta" }, "一半的调用比它快")),
    kpi("P95 耗时", fmt.ms(view.p95Ms), h("span", { class: "delta" }, "95% 的调用比它快")),
    kpi("缓存命中率", fmt.pct(view.cacheRate), h("span", { class: "delta" }, "命中缓存的调用不重新计算")));

  const maxCode = Math.max(1, ...view.byCode.map((item) => item.count));
  const errors = h("div", { class: "hbar" });
  if (view.byCode.length === 0) errors.appendChild(h("p", { class: "muted small" }, "这段时间没有错误。"));
  for (const item of view.byCode) {
    errors.appendChild(h("div", { class: "hbar-row" },
      h("span", { title: item.code }, `${item.label} `, h("span", { class: "mono muted small" }, item.code)),
      h("span", { class: "track" }, h("span", { class: "fill is-bad", style: `width:${(item.count / maxCode) * 100}%` })),
      h("span", { class: "num" }, fmt.num(item.count))));
  }

  const ranking = h("div", { class: "table-wrap" }, h("table", null,
    h("thead", null, h("tr", null, ...["服务", "调用", "其中嵌套", "错误", "错误率", "P50", "P95", "操作"].map((title) => h("th", { scope: "col" }, title)))),
    h("tbody", null, ...view.byService.map((item) => h("tr", null,
      h("td", null, h("a", { href: `#/service/${encodeURIComponent(item.serviceId)}?tab=calls` }, item.name)),
      h("td", { class: "num" }, fmt.num(item.calls)),
      h("td", { class: "num muted" }, fmt.num(item.nested)),
      h("td", { class: `num ${item.errors > 0 ? "danger-text" : ""}` }, fmt.num(item.errors)),
      h("td", { class: "num" }, fmt.pct(item.errorRate)),
      h("td", { class: "num" }, fmt.ms(item.p50Ms)),
      h("td", { class: "num" }, fmt.ms(item.p95Ms)),
      h("td", null, h("button", { class: "link-btn", type: "button", onClick: () => go(href({ serviceId: item.serviceId })) }, "只看它")))))));

  const recent = h("div", { class: "panel-body stack" }, h("div", { class: "muted small" }, "正在加载…"));
  void api.calls({ serviceId, limit: 30 }).then((page) => {
    recent.replaceChildren(
      h("div", { class: "row small muted" }, h("span", null, `最近 ${page.calls.length} 条，新的在前；点「详情」看每一步与嵌套调用。`), page.note === "" ? "" : h("span", { class: "tag tag-warn" }, "含合成的演示历史")),
      callsTable(page.calls, { showService: true }));
  }).catch((err: unknown) => recent.replaceChildren(h("p", { class: "danger-text" }, err instanceof Error ? err.message : String(err))));

  const seeded = state.session?.notice ?? "";
  main.replaceChildren(
    h("div", { class: "view-head" },
      h("div", { class: "lead" }, h("h1", null, "调用监控"), h("p", null, "接口、MCP 与定时触发的调用都在这里；嵌套调用的记录单独计，不计入对外调用次数。")),
      h("div", { class: "view-actions nowrap" }, seg, h("label", { class: "row small" }, "服务", select), button("刷新", { iconName: "refresh", onClick: () => go(href({})) }))),
    kpis,
    h("div", { class: "monitor-grid" },
      h("section", { class: "panel" },
        h("div", { class: "panel-head" }, h("h2", null, "调用趋势"), h("span", { class: "sub" }, view.bucket === "hour" ? "按小时" : "按天"), h("div", { class: "legend" }, h("span", null, h("i", { class: "sw-primary" }), "调用次数"), h("span", null, h("i", { class: "sw-danger" }), "其中失败"))),
        h("div", { class: "chart-wrap" }, view.buckets.every((bucket) => bucket.calls === 0) ? stateBox("empty", "这段时间没有调用", "发起一次试调用，或等定时任务触发。") : trendChart(view))),
      h("section", { class: "panel" },
        h("div", { class: "panel-head" }, h("h2", null, "错误分布")),
        h("div", { class: "panel-body" }, errors))),
    h("section", { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", null, "服务排行"), h("span", { class: "sub" }, "按调用次数，含被其他服务嵌套调用的部分")),
      ranking),
    h("section", { class: "panel" },
      h("div", { class: "panel-head" }, h("h2", null, "最近调用"), h("span", { class: "sub" }, seeded === "" ? "" : "错误码含义见错误分布")),
      recent));
}
