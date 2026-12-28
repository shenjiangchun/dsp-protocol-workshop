/**
 * 把一份协议说成人话：页面右侧“我理解的需求”里的几行，以及可以接着说的建议。
 * 模型版智能体没有模板与槽位，所以这几行直接从协议里读。
 */
import { allSteps } from "../../../../protocol/graph.ts";
import type { InputParam, ProtocolDoc, StepNode } from "../../../../protocol/model.ts";
import { extractSqlRefs } from "../../../../protocol/sqlrefs.ts";
import type { SpecLine } from "../types.ts";
import { loadXml } from "../../views.ts";

const TYPE_NAME: Readonly<Record<InputParam["type"], string>> = {
  string: "文本", number: "小数", integer: "整数", boolean: "是否", date: "日期", daterange: "日期区间", enum: "枚举", dimension: "维度", file: "文件",
};

const clip = (text: string, max = 60): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function sqlText(step: StepNode): string {
  const body = step.body;
  if (body.kind !== "sql") return "";
  const datasource = step.datasource === undefined ? "" : `${step.datasource} 的 `;
  if (body.query === undefined) {
    const tables = extractSqlRefs(body.sql).tables;
    return `查 ${datasource}${tables.join("、") || "（手写 SQL）"}，手写 SQL`;
  }
  const query = body.query;
  const groups = [...query.columns.filter((column) => column.kind === "dim" || column.kind === "bucket").map((column) => column.name)];
  const aggs = query.columns.filter((column) => column.kind === "agg").map((column) => `${column.func}(${column.name})`);
  const wins = query.columns.filter((column) => column.kind === "win").map((column) => `${column.func} → ${column.name}`);
  const parts = [`查 ${datasource}${query.table}`];
  if (groups.length > 0) parts.push(`按 ${groups.join("、")} 分组`);
  if (aggs.length > 0) parts.push(`汇总 ${aggs.join("、")}`);
  if (wins.length > 0) parts.push(`窗口 ${wins.join("、")}`);
  const filters = query.where.length + query.having.length;
  if (filters > 0) parts.push(`带 ${filters} 项筛选`);
  if (query.take !== undefined) parts.push(`取前 ${query.take}`);
  return parts.join("，");
}

function formulaText(step: StepNode): string {
  const body = step.body;
  if (body.kind !== "formula") return "";
  return body.ops
    .map((op) => {
      switch (op.op) {
        case "join": return `关联 ${op.left} 与 ${op.right}`;
        case "aggregate": return `按 ${op.by.join("、")} 汇总 ${op.columns.length} 项`;
        case "derive": return op.func === undefined ? `派生 ${op.name}` : `${op.func} → ${op.name}`;
        case "filter": return "筛选";
        case "sort": return "排序";
        case "limit": return "取前几行";
        default: return op.op;
      }
    })
    .join(" → ");
}

function stepText(step: StepNode): string {
  switch (step.body.kind) {
    case "sql": return sqlText(step);
    case "formula": return formulaText(step);
    case "protocol": return `调用 ${step.body.call.id}（${step.body.call.alias ?? step.body.call.version ?? "最新"}）`;
    case "expr": return `表达式：${clip(step.body.expr)}`;
    case "render": return `做成 ${step.to ?? ""} 文件${step.body.template !== undefined ? "（带模板）" : ""}`;
    case "http": return `调外部接口 ${step.body.request.method} ${clip(step.body.request.url)}`;
    case "llm": return "调大模型";
    default: return step.tool;
  }
}

/** 协议 → 几行人话；连根元素都解析不出来时为 undefined。 */
export function describeXml(xml: string): SpecLine[] | undefined {
  const doc = loadXml(xml).doc;
  if (doc === undefined) return undefined;
  return describe(doc);
}

export function describe(doc: ProtocolDoc): SpecLine[] {
  const lines: SpecLine[] = [{ k: "服务", v: `${doc.meta.name}（${doc.id}）${doc.meta.description === undefined ? "" : `：${doc.meta.description}`}` }];
  const sources = new Set<string>();
  for (const step of allSteps(doc)) {
    if (step.body.kind === "sql") sources.add(`${step.datasource ?? "?"}.${step.body.query?.table ?? (extractSqlRefs(step.body.sql).tables.join("、") || "?")}`);
  }
  if (sources.size > 0) lines.push({ k: "数据来源", v: [...sources].join("、") });
  lines.push({ k: "入参", v: doc.inputs.length === 0 ? "无" : doc.inputs.map((param) => `${param.name}（${TYPE_NAME[param.type]}${param.default === undefined ? "" : `，默认 ${param.default}`}）`).join("、") });
  lines.push({ k: "计算", v: allSteps(doc).map((step) => `${step.id}：${stepText(step)}`).join("；") || "（没有步骤）" });
  lines.push({ k: "输出", v: doc.outputs.map((output) => `${output.name}（来自 ${output.from}）`).join("、") || "无" });
  const expose = doc.expose
    .map((item) => (item.kind === "api" ? `${item.method} ${item.urlPath}` : item.kind === "mcp" ? `MCP ${item.tool}` : item.kind === "event" ? `事件 ${item.topic}` : `定时 ${item.cron}`))
    .join("、");
  lines.push({ k: "暴露", v: expose === "" ? "只在控制台里用" : expose });
  return lines;
}

const START = ["各大区近 12 个月的销售汇总和目标达成率", "做一个客户销售排行，默认取前 10 名", "客户活动汇总，统计最近 90 天", "客户联系明细，可以按关键字搜"];

/** 接着说的建议：按这份协议还没有的东西挑四条。 */
export function suggestFor(doc: ProtocolDoc | undefined): string[] {
  if (doc === undefined) return [...START];
  const out: string[] = [];
  const push = (text: string): void => {
    if (out.length < 4) out.push(text);
  };
  const kinds = new Set(doc.expose.map((item) => item.kind));
  if (doc.meta.risk !== "confidential") {
    if (!kinds.has("api")) push("同时暴露成一个 HTTP 接口，路径你来定");
    if (!kinds.has("mcp")) push("再暴露成 MCP");
    if (!kinds.has("schedule")) push("每天早上八点定时生成一份");
  }
  if (doc.policies.cacheTtlMs === undefined) push("结果缓存 5 分钟");
  push("讲讲这份协议每一步在做什么");
  return out;
}
