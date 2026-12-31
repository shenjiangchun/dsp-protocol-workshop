/**
 * 试运行与结果核对：编译过了不等于跑得通，跑得通也不等于结果对。
 * 从 agent.ts 拆出来（D187 加意图确认后 agent.ts 接近 500 行上限）。
 */
import type { Issue } from "../../../../core/errors.ts";
import type { Product } from "../../../../core/types.ts";
import type { Table } from "../../../../core/table.ts";
import type { Principal } from "../../../../core/types.ts";
import type { ConsoleState } from "../../state.ts";

const NONE: string[] = [];
const NO_ISSUE: Issue[] = [];
/** 结果可疑之处最多列几条。 */
const MAX_NOTES = 6;

/** 一次试运行的结论：拦得住的问题，和跑通了但结果可疑的地方。 */
export interface DryRun {
  xml: string;
  issues: Issue[];
  notes: string[];
  /** 跑通时的产物（决策 D160：表格结果作为样例附在回复里，机密/秘密级不附）。 */
  outputs?: Record<string, Product>;
}

const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === "";

/** 跑通了但结果可疑：输出里整列都是空值，或者一行都没有。 */
function suspectNotes(xml: string, outputs: Record<string, Product>): string[] {
  const notes: string[] = [];
  const seen: unknown[] = [];
  for (const [name, product] of Object.entries(outputs)) {
    if (product.type !== "table" || seen.includes(product.value)) continue;
    seen.push(product.value);
    const table = product.value as Table;
    if (table.rows.length === 0) {
      notes.push(`输出 ${name} 用默认入参试运行出来是 0 行`);
      continue;
    }
    for (const column of table.columns) {
      if (table.rows.every((row) => isEmpty(row[column.name]))) notes.push(`输出 ${name} 的列 ${column.name} 在所有行里都是空值`);
    }
  }
  return notes.slice(0, MAX_NOTES);
}

/** 用默认入参试运行：编译过了不等于跑得通，跑得通也不等于结果对。调试运行不写调用记录。 */
export async function dryRun(state: ConsoleState, xml: string, principal?: Principal): Promise<DryRun> {
  // 试运行身份（决策 D167）：页面创建流程用登录用户的身份试运行，权限判定与页面「调试」一致；没给按 owner debug 兜底（本机演示）
  const result = await state.runtime.runDebug({ xml, inputs: {}, ...(principal === undefined ? {} : { principal }) });
  if (result.status === "ok") return { xml, issues: NO_ISSUE, notes: suspectNotes(xml, result.outputs), outputs: result.outputs };
  if (result.status === "invalid") {
    return { xml, issues: result.issues.length > 0 ? result.issues : [{ code: "INPUT", message: "用默认入参调用时入参校验没通过", hint: "给每个入参写默认值，或者去掉 required" }], notes: NONE };
  }
  if (result.status === "cancelled") return { xml, issues: NO_ISSUE, notes: NONE };
  const error = result.trace?.error;
  return {
    xml,
    issues: [{ code: (error?.code ?? "TOOL") as Issue["code"], message: error?.message ?? "试运行失败", ...(error?.hint === undefined ? {} : { hint: error.hint }), ...(error?.stepId === undefined ? {} : { stepId: error.stepId }) }],
    notes: NONE,
  };
}

/**
 * 试运行结果的样例（决策 D160）：表格给前 3 行；文件与文本只报产物类型。超过 600 字截断。
 * 这是给调用方看的数据，不进提示词，也不会被模型回传（机密/秘密级的协议不附，只在调试面板看）。
 */
export function sampleText(outputs: Record<string, Product>): string | undefined {
  const lines: string[] = [];
  for (const [name, product] of Object.entries(outputs)) {
    if (product.type !== "table") {
      lines.push(`- ${name}：${product.type === "file" ? "文件产物" : "文本/JSON 产物"}`);
      continue;
    }
    const table = product.value as Table;
    const head = table.columns.map((column) => column.name).join("、");
    const rows = table.rows.slice(0, 3).map((row) => table.columns.map((column) => String(row[column.name] ?? "")).join("、"));
    lines.push(`- ${name}：${table.rows.length} 行（列：${head}）`);
    if (rows.length > 0) lines.push(...rows.map((row) => `    ${row}`));
  }
  const text = lines.join("\n");
  return lines.length === 0 ? undefined : `试运行结果样例（默认入参，前 3 行）：\n${text}`.slice(0, 600);
}
