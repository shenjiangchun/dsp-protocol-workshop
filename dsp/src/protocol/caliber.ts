/**
 * 口径指纹：一份协议引用的语义层定义，折算成一个稳定的短哈希（内容寻址）。
 *
 * “口径”指协议里引用的定义，共两类：
 *   · <semantics> 下的 binding（kind 为 metric、dimension、term，ref 指向语义平台上的定义），取 kind、ref、alias、version；
 *   · sql 步骤直接用到的表与列（<query> 与手写 <sql> 都算，按转写出来的 SQL 提取），带所在的数据源。
 * 规范化：绑定按 kind、ref、alias、version 排序去重，表按数据源与表名排序，列排序去重。所以步骤名、步骤顺序、
 * 协议 id 怎么写都不影响指纹：同样的引用得到同样的指纹，引用变一个字指纹就变。
 *
 * 指纹用来做漂移巡检：diffCaliber 逐条列出两份口径之间新增、删除、改了版本号的引用。
 * 语义平台上的定义本身变没变，这里查不到——那是接入时的 SemanticsPort 的事；接了平台的话实现
 * DefinitionFingerprints 交给装配层注入（见 adapters/console），没接时只比较版本之间。
 */
import { createHash } from "node:crypto";
import { allSteps } from "./graph.ts";
import type { BindingKind, ProtocolDoc, StepNode } from "./model.ts";
import { extractSqlRefs } from "./sqlrefs.ts";

/** 一个语义绑定去掉位置信息后的样子。 */
export interface CaliberBinding {
  kind: BindingKind;
  ref: string;
  alias?: string;
  version?: string;
}

/** sql 步骤用到的一张表：所在的数据源、表名、被引用的列。 */
export interface CaliberTable {
  datasource: string;
  table: string;
  columns: string[];
}

/** 一份协议的口径。caliberOf 给出的两个数组都已规范化（排序、去重）。 */
export interface Caliber {
  bindings: CaliberBinding[];
  tables: CaliberTable[];
}

/** 绑定的排序键：kind、ref、alias、version。 */
const bindingOrder = (a: CaliberBinding, b: CaliberBinding): number =>
  cmp(a.kind, b.kind) || cmp(a.ref, b.ref) || cmp(a.alias ?? "", b.alias ?? "") || cmp(a.version ?? "", b.version ?? "");

export interface CaliberOptions {
  /** 表名 → 登记的列名（校验环境的 registeredTables）。给了就能认出 SQL 里不带表名限定的登记列。 */
  registry?: ReadonlyMap<string, readonly string[]>;
}

const KIND_NAME: Readonly<Record<BindingKind, string>> = { metric: "指标", dimension: "维度", term: "术语" };
/** 指纹的长度（十六进制字符数）。12 位是 48 比特，展示与人工比对够用。 */
export const CALIBER_HASH_LENGTH = 12;
/** 规范形式的版本：写进哈希的输入里，以后改规范化规则时换掉它，新旧指纹不会撞在一起。 */
const SCHEMA = "dsp-caliber/1";

const lower = (value: string | undefined): string => (value ?? "").toLowerCase();

/** 码元序比较，不依赖区域设置：同样的输入在任何机器上排序结果一致。 */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out.sort((a, b) => cmp(lower(a), lower(b)) || cmp(a, b));
}

/** 绑定的身份：kind、ref、alias（改了版本号还是同一个引用）。 */
const bindingKey = (binding: CaliberBinding): string => `${binding.kind}\u0000${binding.ref}\u0000${binding.alias ?? ""}`;
/** 表的身份：数据源加表名，不分大小写。 */
const tableKey = (table: Pick<CaliberTable, "datasource" | "table">): string => `${lower(table.datasource)}\u0000${lower(table.table)}`;
const tableText = (table: Pick<CaliberTable, "datasource" | "table">): string => `${table.datasource === "" ? "" : `${table.datasource}.`}${table.table}`;

// ───────────── 折算 ─────────────

function sqlSteps(doc: ProtocolDoc | undefined): StepNode[] {
  return doc === undefined ? [] : allSteps(doc).filter((step) => step.body.kind === "sql");
}

/** 协议里的语义绑定：去掉位置信息，规范化。 */
export function bindingsOf(doc: ProtocolDoc | undefined): CaliberBinding[] {
  const out: CaliberBinding[] = [];
  for (const binding of doc?.semantics ?? []) {
    if (binding.ref === "") continue; // 没写 ref 的空绑定不算引用（形状检查会报它）
    const entry: CaliberBinding = { kind: binding.kind, ref: binding.ref };
    if (binding.alias !== undefined) entry.alias = binding.alias;
    if (binding.version !== undefined) entry.version = binding.version;
    out.push(entry);
  }
  return normalizeBindings(out);
}

function normalizeBindings(bindings: readonly CaliberBinding[]): CaliberBinding[] {
  const out = new Map<string, CaliberBinding>();
  for (const binding of bindings) {
    const key = `${binding.kind}\u0000${binding.ref}\u0000${binding.alias ?? ""}\u0000${binding.version ?? ""}`;
    if (!out.has(key)) out.set(key, binding);
  }
  return [...out.values()].sort(bindingOrder);
}

/** sql 步骤用到的表与列：同一个数据源的同名表合并，列排序去重。 */
export function tablesOf(doc: ProtocolDoc | undefined, options: CaliberOptions = {}): CaliberTable[] {
  const out: CaliberTable[] = [];
  for (const step of sqlSteps(doc)) {
    if (step.body.kind !== "sql") continue;
    const refs = extractSqlRefs(step.body.sql, options.registry);
    for (const table of refs.tables) out.push({ datasource: step.datasource ?? "", table, columns: [...(refs.columns[table] ?? [])] });
  }
  return normalizeTables(out);
}

function normalizeTables(tables: readonly CaliberTable[]): CaliberTable[] {
  const out = new Map<string, CaliberTable>();
  for (const table of tables) {
    const hit = out.get(tableKey(table));
    if (hit === undefined) out.set(tableKey(table), { datasource: table.datasource, table: table.table, columns: [...table.columns] });
    else hit.columns.push(...table.columns);
  }
  return [...out.values()]
    .map((entry): CaliberTable => ({ ...entry, columns: unique(entry.columns) }))
    .sort((a, b) => cmp(lower(a.datasource), lower(b.datasource)) || cmp(lower(a.table), lower(b.table)) || cmp(a.table, b.table));
}

/** 规范化：排序、去重、合并同名的表。手工拼出来的口径也要先过它，指纹才只看内容。 */
export function normalizeCaliber(caliber: Caliber): Caliber {
  return { bindings: normalizeBindings(caliber.bindings), tables: normalizeTables(caliber.tables) };
}

/** 一份协议的口径。 */
export function caliberOf(doc: ProtocolDoc | undefined, options: CaliberOptions = {}): Caliber {
  return { bindings: bindingsOf(doc), tables: tablesOf(doc, options) };
}

// ───────────── 指纹 ─────────────

/** 规范形式：数组的数组，顺序完全由内容决定。表、列、数据源不分大小写（SQL 的标识符就是这样），绑定原样。 */
function canonical(caliber: Caliber): string {
  const norm = normalizeCaliber(caliber);
  return JSON.stringify({
    bindings: norm.bindings.map((binding) => [binding.kind, binding.ref, binding.alias ?? "", binding.version ?? ""]),
    tables: norm.tables.map((table) => [lower(table.datasource), lower(table.table), table.columns.map(lower)]),
  });
}

/** 口径的短哈希（SHA-256 的前 12 位十六进制）。输入先规范化再算：同样的引用，不论顺序与重复，得到同样的指纹。 */
export function caliberFingerprint(caliber: Caliber): string {
  return createHash("sha256").update(`${SCHEMA}\n${canonical(caliber)}`, "utf8").digest("hex").slice(0, CALIBER_HASH_LENGTH);
}

/** 一份协议的口径指纹；协议解析不出来时按空口径算（空口径也有确定的指纹）。 */
export function fingerprintOf(doc: ProtocolDoc | undefined, options: CaliberOptions = {}): string {
  return caliberFingerprint(caliberOf(doc, options));
}

// ───────────── 差异 ─────────────

export type CaliberChange =
  | { kind: "binding-added"; binding: CaliberBinding; text: string }
  | { kind: "binding-removed"; binding: CaliberBinding; text: string }
  | { kind: "binding-version"; binding: CaliberBinding; before: string; after: string; text: string }
  | { kind: "table-added"; table: CaliberTable; text: string }
  | { kind: "table-removed"; table: CaliberTable; text: string }
  | { kind: "column-added"; datasource: string; table: string; column: string; text: string }
  | { kind: "column-removed"; datasource: string; table: string; column: string; text: string };

/** 变化的种类；页面按它着色。 */
export type CaliberChangeKind = CaliberChange["kind"];

const bindingText = (binding: CaliberBinding): string =>
  `${KIND_NAME[binding.kind]} ${binding.ref}${binding.alias === undefined ? "" : `（别名 ${binding.alias}）`}${binding.version === undefined ? "" : `，版本 ${binding.version}`}`;

/**
 * 从 previous 到 current，口径变了什么：逐条列出新增、删除、改了版本号的绑定，新增、删除的表，以及每张表新增、删除的列。
 * 顺序固定：绑定 → 表 → 列；没有差异时是空数组。
 */
export function diffCaliber(previous: Caliber, current: Caliber): CaliberChange[] {
  const out: CaliberChange[] = [];

  const before = new Map(previous.bindings.map((binding) => [bindingKey(binding), binding]));
  const after = new Map(current.bindings.map((binding) => [bindingKey(binding), binding]));
  for (const binding of after.values()) {
    const old = before.get(bindingKey(binding));
    if (old === undefined) out.push({ kind: "binding-added", binding, text: `新增引用 ${bindingText(binding)}` });
    else if ((old.version ?? "") !== (binding.version ?? "")) {
      const from = old.version ?? "未指定";
      const to = binding.version ?? "未指定";
      out.push({ kind: "binding-version", binding, before: old.version ?? "", after: binding.version ?? "", text: `${bindingText({ ...binding, version: undefined })} 的版本从 ${from} 改为 ${to}` });
    }
  }
  for (const binding of before.values()) {
    if (!after.has(bindingKey(binding))) out.push({ kind: "binding-removed", binding, text: `不再引用 ${bindingText(binding)}` });
  }

  const oldTables = new Map(previous.tables.map((table) => [tableKey(table), table]));
  const newTables = new Map(current.tables.map((table) => [tableKey(table), table]));
  for (const table of newTables.values()) {
    if (!oldTables.has(tableKey(table))) out.push({ kind: "table-added", table, text: `新增读表 ${tableText(table)}` });
  }
  for (const table of oldTables.values()) {
    if (!newTables.has(tableKey(table))) out.push({ kind: "table-removed", table, text: `不再读表 ${tableText(table)}` });
  }
  // 列：两张口径里都有的表之间比较（新增、删除的表不逐列列）
  for (const table of newTables.values()) {
    const old = oldTables.get(tableKey(table));
    if (old === undefined) continue;
    const oldColumns = new Set(old.columns.map((column) => column.toLowerCase()));
    const newColumns = new Set(table.columns.map((column) => column.toLowerCase()));
    for (const column of table.columns) {
      if (!oldColumns.has(column.toLowerCase())) out.push({ kind: "column-added", datasource: table.datasource, table: table.table, column, text: `表 ${tableText(table)} 新增用列 ${column}` });
    }
    for (const column of old.columns) {
      if (!newColumns.has(column.toLowerCase())) out.push({ kind: "column-removed", datasource: table.datasource, table: table.table, column, text: `表 ${tableText(table)} 不再用列 ${column}` });
    }
  }
  return out;
}

// ───────────── 语义平台的接缝 ─────────────

/** 语义平台上一个定义当前的样子。 */
export interface DefinitionCurrent {
  /** 平台上当前的版本号；平台不给版本时为空。 */
  version?: string;
  /** 平台对定义内容算的指纹，由平台自己定算法。 */
  fingerprint: string;
}

/**
 * 取语义平台上定义的当前版本与内容指纹。接入语义平台时由平台实现、装配层注入；
 * 平台上没有这个定义时返回 undefined。没有它时，巡检只比较版本之间。
 */
export interface DefinitionFingerprints {
  current(binding: CaliberBinding): Promise<DefinitionCurrent | undefined>;
}

/** 一个引用相对语义平台当前定义的状态。 */
export type DefinitionState = "same" | "changed" | "unpinned" | "missing";

/** 协议引用的版本与平台当前的版本对不对得上。 */
export function definitionState(binding: CaliberBinding, current: DefinitionCurrent | undefined): DefinitionState {
  if (current === undefined) return "missing";
  if (binding.version === undefined || current.version === undefined) return "unpinned";
  return binding.version === current.version ? "same" : "changed";
}
