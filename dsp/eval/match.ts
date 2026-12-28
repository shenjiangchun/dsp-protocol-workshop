/**
 * 结果比对：期望的每一行都要在实际结果里找到对应的一行。
 *
 * 只看值，不看列名、列序与行序：模型给列起的名字各不相同，行序在没要求排序时也不该算错。
 * 一行对上 = 这一行期望的每个值都出现在实际的那一行里（字符串相等；数值在容差内，比例也接受百分数）。
 * 行数必须相等，每一行只能配一次。
 */
import type { ExpectRow, ExpectValue } from "./oracle.ts";

type Cell = string | number | null;
/** 期望值：字符串（相等）或带容差的数值。 */
type Want = string | ExpectValue;

const normalize = (value: unknown): Cell => {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return String(value);
};

const asNumber = (cell: Cell): number | undefined => {
  if (typeof cell === "number") return cell;
  if (typeof cell === "string" && cell.trim() !== "" && Number.isFinite(Number(cell))) return Number(cell);
  return undefined;
};

export function matches(cell: Cell, want: Want): boolean {
  if (typeof want === "string") return cell === want;
  if (typeof want.v === "string") return cell === want.v;
  const actual = asNumber(cell);
  if (actual === undefined) return false;
  const tol = want.tol ?? 0;
  return Math.abs(actual - want.v) <= tol || (want.ratio === true && Math.abs(actual - want.v * 100) <= tol * 100);
}

const show = (want: Want): string => {
  if (typeof want === "string") return want;
  if (typeof want.v === "string") return want.v;
  return `${want.v}（±${want.tol ?? 0}${want.ratio ? "，可为百分数" : ""}）`;
};

/** 返回问题清单；空就是全部对上。 */
export function matchRows(actual: readonly Record<string, unknown>[], expected: readonly ExpectRow[]): string[] {
  if (actual.length !== expected.length) return [`行数不对：期望 ${expected.length} 行，实际 ${actual.length} 行`];
  const cells = actual.map((row) => Object.values(row).map(normalize));
  const used = new Set<number>();
  const missing: string[] = [];
  let unmatched = 0;
  expected.forEach((want) => {
    const wants = Object.entries(want);
    let found = -1;
    for (let at = 0; at < cells.length && found < 0; at++) {
      if (!used.has(at) && wants.every(([, value]) => (cells[at] ?? []).some((cell) => matches(cell, value)))) found = at;
    }
    if (found < 0) {
      unmatched += 1;
      if (missing.length < 3) missing.push(wants.map(([name, value]) => `${name}=${show(value)}`).join("，"));
    } else {
      used.add(found);
    }
  });
  return unmatched === 0 ? [] : [`有 ${unmatched} 行对不上，例如：${missing.join("；")}`];
}
