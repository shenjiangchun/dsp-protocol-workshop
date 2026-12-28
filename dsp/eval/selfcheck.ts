// eval/selfcheck.ts — 评测集自检：每条的参考答案算得出来、行数合理；比对函数对已知的正确结果判对、对错误结果判错
import { createConsoleState } from "../src/adapters/console/index.ts";
import { EXAMPLES } from "../src/adapters/console/agent/model/examples.ts";
import { CASES } from "./cases.ts";
import type { RunExpect } from "./cases.ts";
import { NOW } from "./oracle.ts";
import { matchRows } from "./match.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const state = await createConsoleState({ history: false, now: () => NOW });
const lines: string[] = [];
let failed = 0;

// 1. 每条的参考答案
for (const item of CASES) {
  if (item.kind === "refuse") continue;
  for (const expect of (item.runs ?? [{ inputs: {} }]) as RunExpect[]) {
    if (expect.rows === undefined) continue;
    const rows = expect.rows();
    lines.push(`${item.id} ${JSON.stringify(expect.inputs)} → ${rows.length} 行；首行 ${JSON.stringify(rows[0])}`);
    if (rows.length === 0 && item.id !== "c13") failed++;
  }
}

// 2. 比对函数：提示词里的示例本来就对（各大区销售汇总 ≈ c19），把数改错就要判错
const run = async (xml: string, inputs: Record<string, unknown>): Promise<{ columns: string[]; rows: Record<string, unknown>[] }> => {
  const result = await state.runtime.runDebug({ xml, inputs });
  const table = result.outputs.items?.value as { columns?: { name: string }[]; rows?: Record<string, unknown>[] } | undefined;
  return { columns: (table?.columns ?? []).map((column) => column.name), rows: table?.rows ?? [] };
};
const summary = EXAMPLES["query:各大区销售汇总"];
if (summary === undefined) throw new Error("示例缺失");
const actual = await run(summary, {});
const c19 = CASES.find((item) => item.id === "c19")?.runs?.[0]?.rows?.() ?? [];
const verdict = matchRows(actual.rows, c19);
lines.push(`比对自检：示例对 c19 → ${verdict.length === 0 ? "对上" : verdict.join("；")}`);
if (verdict.length !== 0) failed++;
const wrong = actual.rows.map((row, at) => (at === 0 ? { ...row, amount: Number(row.amount) + 1 } : row));
const verdict2 = matchRows(wrong, c19);
lines.push(`比对自检：改错一个数 → ${verdict2.length === 0 ? "没发现（不应该）" : "发现"}`);
if (verdict2.length === 0) failed++;
const shuffled = actual.rows.map((row) => Object.fromEntries(Object.entries(row).reverse())).reverse();
const verdict3 = matchRows(shuffled, c19);
lines.push(`比对自检：打乱列序与行序 → ${verdict3.length === 0 ? "对上" : verdict3.join("；")}`);
if (verdict3.length !== 0) failed++;
// 占比写成百分数也要认
const percentStyle = actual.rows.map((row) => ({ ...row, attainment: Number(row.attainment) * 100 }));
const verdict4 = matchRows(percentStyle, c19);
lines.push(`比对自检：达成率写成百分数 → ${verdict4.length === 0 ? "对上" : verdict4.join("；")}`);
if (verdict4.length !== 0) failed++;

writeFileSync(join(import.meta.dirname, "out", "selfcheck.txt"), `${lines.join("\n")}\n${failed === 0 ? "自检通过" : `${failed} 处不对`}\n`, "utf8");
process.exit(failed === 0 ? 0 : 1);
