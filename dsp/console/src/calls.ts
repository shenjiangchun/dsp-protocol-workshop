/**
 * 调用记录表与下钻弹层：服务详情的“调用记录”页签与监控页共用。
 */
import type { AuditRow, CallRow } from "../../src/adapters/console/types.ts";
import { api } from "./api.ts";
import { ERROR_LABEL, copyButton, fmt, h, modal, table, tag } from "./ui.ts";
import { kv } from "./components.ts";
import type { Child } from "./ui.ts";

export const TRIGGER_NAME: Readonly<Record<string, string>> = { api: "接口", mcp: "MCP", schedule: "定时", debug: "调试" };

export function statusPill(row: Pick<CallRow, "status" | "errorCode" | "cached">): HTMLElement {
  const label = row.status === "ok" ? (row.cached === true ? "命中缓存" : "成功") : row.status === "cancelled" ? "已取消" : (ERROR_LABEL[row.errorCode ?? ""] ?? row.errorCode ?? "失败");
  return h("span", { class: `status-pill ${row.status === "ok" ? "is-ok" : row.status === "cancelled" ? "" : "is-bad"}` }, label);
}

function stepsSummary(row: CallRow): Child {
  if (row.steps.length === 0) return h("span", { class: "muted" }, "没有执行步骤");
  const failed = row.steps.find((step) => step.status === "failed");
  const ok = row.steps.filter((step) => step.status === "ok").length;
  return h("span", { class: "small" }, `${ok}/${row.steps.length} 步成功`, failed === undefined ? "" : h("span", { class: "danger-text" }, `，${failed.stepId} 失败`));
}

/** 调用记录表。点一行下钻。 */
export function callsTable(rows: readonly CallRow[], options: { showService?: boolean; empty?: string } = {}): HTMLElement {
  const body = rows.map((row): Child[] => [
    h("span", { class: "mono small nowrap-text" }, fmt.time(row.startedAt)),
    tag(TRIGGER_NAME[row.trigger] ?? row.trigger, row.trigger === "schedule" ? "tag-schedule" : row.trigger === "mcp" ? "tag-mcp" : "tag-api"),
    options.showService === true ? h("div", { class: "svc" }, h("b", null, row.serviceName), h("span", { class: "mono" }, `v${row.version}`)) : h("span", null, row.callerId),
    statusPill(row),
    h("span", { class: "num" }, fmt.ms(row.elapsedMs)),
    h("span", { class: "num" }, String(row.dbCalls)),
    stepsSummary(row),
    row.callerServiceId === undefined ? h("span", { class: "muted" }, "—") : tag(`由「${row.callerServiceName ?? row.callerServiceId}」嵌套调用`, "tag-second"),
    h("button", { class: "link-btn", type: "button", onClick: () => { void callDetail(row); } }, "详情"),
  ]);
  const head = ["时间", "触发", options.showService === true ? "服务" : "调用者", "状态", "耗时", "查库", "步骤", "嵌套", ""];
  const wrap = table(head, body, { className: "calls-table", empty: options.empty ?? "这段时间没有调用记录。" });
  return wrap;
}

/** 下钻：一次调用的全部记录，连同它触发的嵌套调用。 */
export async function callDetail(row: CallRow): Promise<void> {
  const basics = kv([
    ["运行号", h("span", { class: "mono" }, row.runId)],
    ["服务", `${row.serviceName}（${row.serviceId}）v${row.version}`],
    ["触发方式", TRIGGER_NAME[row.trigger] ?? row.trigger],
    ["调用者", row.callerId],
    ["状态", statusPill(row)],
    ["开始时间", fmt.time(row.startedAt)],
    ["耗时", fmt.ms(row.elapsedMs)],
    ["查库 / 外部调用", `${row.dbCalls} / ${row.httpCalls}`],
    ["错误码", row.errorCode === undefined ? "—" : `${row.errorCode}（${ERROR_LABEL[row.errorCode] ?? ""}）`],
    ["来源", row.callerServiceId === undefined ? "顶层调用" : `由「${row.callerServiceName ?? row.callerServiceId}」嵌套触发`],
  ]);
  const stepTable = table(["步骤", "工具", "状态", "行数", "截断", "耗时"], row.steps.map((step) => [
    h("span", { class: "mono" }, step.stepId), h("span", { class: "mono muted" }, step.tool === "" ? "—" : step.tool),
    h("span", { class: step.status === "failed" ? "danger-text" : step.status === "skipped" ? "muted" : "" }, step.status === "ok" ? "成功" : step.status === "skipped" ? "跳过" : "失败"),
    h("span", { class: "num" }, step.rows === null ? "—" : String(step.rows)), step.truncated ? "是" : "否", h("span", { class: "num" }, fmt.ms(step.elapsedMs)),
  ]), { empty: "没有执行步骤（入参校验、限流或鉴权阶段就结束了）。" });
  const handle = modal({ title: "调用详情", wide: true, body: [basics, h("h3", { class: "mt-2" }, "步骤明细"), stepTable] });

  if (row.callerServiceId !== undefined) {
    handle.body.appendChild(h("div", { class: "note-line" }, "这是一次嵌套调用：由外层服务的 protocol 步骤触发，单独记一条，带 callerServiceId。"));
    return;
  }
  const nestedTitle = h("h3", { class: "mt-2" }, "这次调用触发的嵌套调用");
  const nestedBox = h("div", { class: "stack" }, "正在查…");
  handle.body.append(nestedTitle, nestedBox);
  try {
    const page = await api.calls({ from: row.startedAt, to: row.endedAt, limit: 200 });
    const children = page.calls.filter((call) => call.callerServiceId === row.serviceId && call.startedAt >= row.startedAt && call.startedAt <= row.endedAt);
    nestedBox.replaceChildren(children.length === 0 ? h("p", { class: "muted small" }, "这次运行没有嵌套调用其他服务。") : table(["被调服务", "版本", "状态", "耗时", "查库"], children.map((call) => [
      `${call.serviceName}（${call.serviceId}）`, `v${call.version}`, statusPill(call), h("span", { class: "num" }, fmt.ms(call.elapsedMs)), String(call.dbCalls),
    ])));
  } catch (err) {
    nestedBox.replaceChildren(h("p", { class: "danger-text" }, err instanceof Error ? err.message : String(err)));
  }
  handle.foot.prepend(copyButton(() => row.runId, "复制运行号"));
}

/** 审计流水表（详情页“版本”页签用流水形式，这里给表格形式备用）。 */
export function auditTable(audit: readonly AuditRow[]): HTMLElement {
  return table(["时间", "操作", "服务", "版本", "操作人"], audit.map((event) => [
    h("span", { class: "mono small" }, fmt.time(event.at)), event.type, event.serviceName, event.version === undefined ? "—" : `v${event.version}`, event.actorId,
  ]), { empty: "还没有操作记录。" });
}
