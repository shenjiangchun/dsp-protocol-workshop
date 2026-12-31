/**
 * 每轮交给模型的用户消息：环境信息（数据源、表、列、维度、已有服务）、当前协议、最近的对话、这一句要求。
 *
 * 模型只看得到这里给出的东西。现在环境信息来自演示数据；接上平台之后，这一段换成从语义管理平台读
 * 术语、指标、表与字段定义，其余不变。机密列只给列名，不给样例值。
 */
import type { Row } from "../../../../core/table.ts";
import type { InputParam, ProtocolDoc } from "../../../../protocol/model.ts";
import type { CheckEnv } from "../../../../protocol/rules.ts";
import type { RetrievalItem } from "../../../../platform/retrieval.ts";
import { CONSOLE_DATASOURCES, REGION_CODES, demoRowsOf } from "../../demodata.ts";
import type { DemoRisk, DemoTable } from "../../demodata.ts";
import { latestOf } from "../../services.ts";
import type { ConsoleState } from "../../state.ts";
import type { HistoryEntry } from "../types.ts";
import { loadXml } from "../../views.ts";

const FENCE = "```";
const SAMPLE_ROWS = 2;
const MAX_SERVICES = 12;
const MAX_HISTORY = 8;

const TYPE_NAME: Readonly<Record<InputParam["type"], string>> = {
  string: "文本", number: "小数", integer: "整数", boolean: "是否", date: "日期", daterange: "日期区间", enum: "枚举", dimension: "维度", file: "文件",
};
const RISK_NAME: Readonly<Record<DemoRisk, string>> = { low: "低敏", internal: "内部", secret: "秘密", confidential: "机密" };

/** 样例行：有月份或日期列的取最新的几行，其余取头几行。 */
function sampleRows(rows: readonly Row[]): Row[] {
  const first = rows[0];
  if (first === undefined) return [];
  const key = Object.keys(first).find((name) => name === "month" || name === "date" || name.endsWith("_date"));
  if (key === undefined) return rows.slice(0, SAMPLE_ROWS);
  let latest: string | undefined;
  for (const row of rows) {
    const value = row[key];
    if (typeof value === "string" && (latest === undefined || value > latest)) latest = value;
  }
  return rows.filter((row) => row[key] === latest).slice(0, SAMPLE_ROWS);
}

/** 样例里机密列只留一个说明，不给值。 */
function sampleLine(table: DemoTable, row: Row): string {
  const shown: Record<string, unknown> = {};
  for (const column of table.columns) shown[column.name] = column.risk === "confidential" ? "（机密列，不给样例）" : row[column.name] ?? null;
  return JSON.stringify(shown);
}

/** 数据源、表、列与样例：环境信息的主体。datasourceIds 给定时只列范围内的数据源（决策 D162）。 */
export function catalogText(now: Date, env?: CheckEnv, datasourceIds?: readonly string[]): string {
  const lines = ["## 环境信息", "", "### 数据源与表"];
  lines.push("数据源标识（datasource 属性）只能用下面清单里的 id 并原样照抄（内网可能是数字 id），不能写方言名（mysql、gaussdb、hive 等）、表名或自己编的词。");
  const allowed = datasourceIds === undefined ? undefined : new Set(datasourceIds);
  for (const ds of CONSOLE_DATASOURCES) {
    if (allowed !== undefined && !allowed.has(ds.id)) continue;
    lines.push(`- 数据源 ${ds.id}（${ds.name}，方言 ${ds.dialect}，默认密级：${RISK_NAME[ds.defaultRisk]}）：${ds.description}`);
    for (const table of ds.tables) {
      lines.push(`  - 表 ${table.name}：${table.comment}`);
      for (const column of table.columns) {
        const risk = column.risk === undefined || column.risk === ds.defaultRisk ? "" : `【${RISK_NAME[column.risk]}列】`;
        lines.push(`    - ${column.name}（${column.type}）${column.comment}${risk}`);
      }
      for (const row of sampleRows(demoRowsOf(table.name, now) ?? [])) lines.push(`    - 样例：${sampleLine(table, row)}`);
    }
  }
  lines.push("", dimensionText());
  const external = externalText(env);
  if (external !== "") lines.push("", external);
  return lines.join("\n");
}

const REGION_LABEL: Readonly<Record<string, string>> = { east: "华东", south: "华南", north: "华北", west: "西部" };

/** 维度（enum 入参的 source）一节：带中文显示名，用户说「华东区」时模型才能映射到编码 east（决策 D185）。 */
export function dimensionText(): string {
  const values = REGION_CODES.map((code) => `${code}=${REGION_LABEL[code] ?? code}`).join("、");
  return `### 维度（enum 入参的 source）\n- d.region.code：大区编码，取值 ${values}。用户用中文大区名（如华东区）限定时，把对应编码（east）写进默认值或筛选条件；不确定就澄清，不能把 region 留空冒充全量。`;
}

/** 外部接口一节（决策 D164 修订）：检索命中替代全量目录时这一节必须保留——http 步骤的地址与参数只在这里写。 */
export function externalText(env?: CheckEnv): string {
  const demoApi = env?.tools.has("http") === true ? (env.outboundPrefixes ?? []).find((prefix) => prefix.endsWith("/demo-api/")) : undefined;
  if (demoApi === undefined) return "";
  return [
    "### 外部接口（http 步骤只能访问放行的地址前缀）",
    `- GET ${demoApi}exchange-rate?date=YYYY-MM-DD&base=USD：某一天美元（或 base 指定的币种）对各币种的汇率，返回 {"date":"YYYY-MM-DD","base":"USD","rates":{"USD":1,"CNY":7.1,"EUR":0.92,"JPY":148.5,"HKD":7.8}}；date 必须给，格式不对回 400`,
    `- GET ${demoApi}holidays?month=YYYY-MM：某个月的节假日，返回 {"month":"YYYY-MM","days":["YYYY-MM-DD", …]}`,
  ].join("\n");
}

/**
 * 检索命中替代全量目录时补上的一节（决策 D182）：模型要能看到 datasource 属性的合法取值——
 * 检索结果只列命中的资产，不补这张清单，模型就会编出 ds3 这样的数据源 id。
 * 只列范围内的数据源（决策 D162）；演示数据源有名字与描述就带上，没有就只写方言与默认密级。
 */
export function datasourceIdsText(env: CheckEnv, datasourceIds?: readonly string[]): string {
  const allowed = datasourceIds === undefined ? undefined : new Set(datasourceIds);
  const lines = ["### 数据源", "数据源标识（datasource 属性）只能用下面清单里的 id 并原样照抄（内网可能是数字 id），不能用方言名（gaussdb、mysql 等）、表名或自己编别的名字："];
  for (const [id, info] of env.datasources) {
    if (allowed !== undefined && !allowed.has(id)) continue;
    const known = CONSOLE_DATASOURCES.find((ds) => ds.id === id);
    const name = known === undefined ? "" : `${known.name}，`;
    lines.push(`- 数据源 ${id}（${name}方言 ${info.dialect}，默认密级：${RISK_NAME[info.defaultRisk ?? "secret"]}）${known === undefined ? "" : `：${known.description}`}`);
  }
  return lines.join("\n");
}

/**
 * 这个环境里对话能用的工具。查数四件套按环境给；render 只在环境配了渲染目标、http 只在登记了出站白名单、
 * script 只在沙箱通过隔离自检、llm 只在接了大模型时才教给模型；没列出的工具不要写。
 */
export function toolText(env: CheckEnv): string {
  const usable = ["sql", "formula", "expr", "protocol"].filter((tool) => env.tools.has(tool));
  const notes: string[] = [];
  if (env.tools.has("render") && env.renderTargets.size > 0) {
    usable.push("render");
    notes.push(`render：把上一步的表格或文本做成文件，能做的格式有 ${[...env.renderTargets].join("、")}。`);
  }
  if (env.tools.has("script") && env.sandboxVerified) {
    usable.push("script");
    notes.push("script：写一小段 javascript 处理 sql 与 formula 表达不了的逻辑；in 引用的表格按行数组传入，代码写 export default async function ({ 入参名 }) { return { out: … }; }。");
  }
  if (env.tools.has("llm") && env.llmAvailable) {
    usable.push("llm");
    notes.push("llm：调大模型生成文本（给每行数据写点评、总结这类）；prompt 是模板，用 {{#each}} 把表格行写进提示词，产物是文本。");
  }
  const prefixes = env.outboundPrefixes ?? [];
  if (env.tools.has("http") && prefixes.length > 0) {
    usable.push("http");
    notes.push(`http：调用外部接口，只放行这些地址前缀：${prefixes.join("、")}。接口的参数与返回见“外部接口”一节。`);
  }
  const blocked = [...env.tools].filter((tool) => !usable.includes(tool));
  return ["### 能用的工具", `${usable.join("、")}。`, ...notes, ...(blocked.length === 0 ? [] : [`${blocked.join("、")} 不要写（环境里没有，或不由对话生成）。`])].join("\n");
}

const paramText = (param: InputParam): string => {
  const parts = [TYPE_NAME[param.type]];
  if (param.default !== undefined) parts.push(`默认 ${param.default}`);
  if (param.required) parts.push("必填");
  if (param.source !== undefined) parts.push(param.source);
  return `${param.name}（${parts.join("，")}）`;
};

const exposeText = (doc: ProtocolDoc): string =>
  doc.expose
    .map((expose) => (expose.kind === "api" ? `${expose.method} ${expose.urlPath}` : expose.kind === "mcp" ? `MCP ${expose.tool}` : expose.kind === "event" ? `事件 ${expose.topic}` : `定时 ${expose.cron}`))
    .join("、");

/** 已有的服务：模型可以点名调用已生效的，也可以在它们的基础上改。 */
export async function servicesText(state: ConsoleState): Promise<string> {
  const services = (await state.runtime.registry.listServices()).slice(0, MAX_SERVICES);
  if (services.length === 0) return "### 已有的服务\n（还没有）";
  const lines = ["### 已有的服务"];
  for (const service of services) {
    const latest = latestOf(await state.runtime.registry.listVersions(service.id));
    const doc = latest === undefined ? undefined : loadXml(latest.xml).doc;
    const status = !service.enabled ? "已禁用" : service.activeVersion === undefined ? "还没激活，不能被调用" : `v${service.activeVersion} 生效中，可以被调用`;
    lines.push(`- ${service.id}「${service.displayName ?? service.name}」（最新 v${latest?.version ?? 0}，${status}）：${doc?.meta.description ?? ""}`);
    if (doc !== undefined) {
      const inputs = doc.inputs.map(paramText).join("、");
      const outputs = doc.outputs.map((output) => output.name).join("、");
      lines.push(`  入参：${inputs === "" ? "无" : inputs}；输出：${outputs}；暴露：${exposeText(doc) || "无"}`);
    }
  }
  return lines.join("\n");
}

/** 这一轮用户消息的几个部分。 */
export interface TurnParts {
  environment: string;
  /** 当前协议：修改已有服务，或在没保存的草稿上接着改时给出。 */
  current?: { xml: string; note: string };
  history: readonly HistoryEntry[];
  message: string;
}

export function turnText(parts: TurnParts): string {
  const sections = [parts.environment];
  if (parts.current !== undefined) sections.push(`### 当前协议\n${parts.current.note}\n\n${FENCE}xml\n${parts.current.xml.trim()}\n${FENCE}`);
  if (parts.history.length > 0) {
    const turns = parts.history.slice(-MAX_HISTORY).map((entry) => `${entry.role === "user" ? "用户" : "智能体"}：${entry.text}`);
    sections.push(["### 之前的对话", ...turns].join("\n"));
  }
  sections.push(`### 这次的要求\n${parts.message}`);
  return sections.join("\n\n");
}

export { FENCE, MAX_HISTORY };

/**
 * 语义检索的召回结果写成给模型看的文本（决策 D164）：按类分段，payload 只取关键字段。
 * 检索负责找相关，精确目录负责把关：这里给模型的是线索，不是事实源。
 */
export function retrievalText(items: readonly RetrievalItem[]): string {
  if (items.length === 0) return ""; // 没命中由调用方回退全量目录（决策 S10）
  const lines = ["### 语义检索命中的资产（按相关度排序）"];
  const seen = new Set<string>();
  let count = 0;
  const push = (line: string): void => {
    if (count >= 24) return;
    lines.push(line);
    count += 1;
  };
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const payload = (item.payload ?? {}) as Record<string, unknown>;
    switch (item.kind) {
      case "table": {
        const columns = Array.isArray(payload.columns) ? payload.columns.map(String).join("、") : "";
        const comment = typeof payload.comment === "string" ? payload.comment : "";
        push(`- 表 ${item.name}${comment === "" ? "" : `：${comment}`}${columns === "" ? "" : `（列：${columns}）`} [数据源 ${item.datasourceId}]`);
        break;
      }
      case "column": {
        const table = typeof payload.table === "string" ? payload.table : "";
        const comment = typeof payload.comment === "string" ? payload.comment : "";
        push(`- 列 ${table === "" ? item.name : `${table}.${item.name}`}${comment === "" ? "" : `：${comment}`} [数据源 ${item.datasourceId}]`);
        break;
      }
      case "metric": {
        const definition = typeof payload.definition === "string" ? payload.definition : "";
        push(`- 指标 ${item.name}${definition === "" ? "" : `：${definition}`} [数据源 ${item.datasourceId}]`);
        break;
      }
      case "term": {
        const definition = typeof payload.definition === "string" ? payload.definition : "";
        push(`- 术语 ${item.name}${definition === "" ? "" : `：${definition}`} [数据源 ${item.datasourceId}]`);
        break;
      }
      case "relation": {
        const raw = item.payload === undefined || item.payload === null ? "" : JSON.stringify(item.payload);
        const detail = raw === "" || raw === "{}" ? "" : `：${raw.slice(0, 260)}`;
        push(`- 可连接边 ${item.name}${detail} [数据源 ${item.datasourceId}]`);
        break;
      }
      case "enum": {
        push(`- 枚举 ${item.name} [数据源 ${item.datasourceId}]`);
        break;
      }
    }
  }
  if (count === 0) lines.push("（没有命中）");
  return lines.join("\n");
}
