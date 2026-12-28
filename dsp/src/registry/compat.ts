/**
 * 入参与输出的兼容性比较。升级与回退时用：新版能不能直接替换旧版，不让调用方出错。
 *
 * 入参：旧版每个入参在新版里必须还在、类型相同；新版不能把可选改成必填；默认值不能变；
 * 取值范围不能收紧；新版新增必填入参是破坏性变更。
 * 输出：旧版每个输出在新版里必须还在，交付方式与产物类型不能变；接口的 returns 指向的输出必须仍然存在。
 */
import type { InputParamPlan, Plan } from "../protocol/plan.ts";
import { describeProduct } from "../runtime-contract.ts";

export interface CompareResult {
  compatible: boolean;
  /** 破坏性变更的说明，每条一句话。兼容时为空数组。 */
  breaking: string[];
}

interface Bounds {
  lo?: number;
  hi?: number;
}

const RANGE = /^\s*(-?\d+(?:\.\d+)?)?\s*,\s*(-?\d+(?:\.\d+)?)?\s*$/;

/** 解析 `下界,上界`。解析不出来返回 undefined。 */
function parseRange(range: string | undefined): Bounds | undefined {
  if (range === undefined) return undefined;
  const m = RANGE.exec(range);
  if (m === null) return undefined;
  const lo = m[1] !== undefined ? Number(m[1]) : undefined;
  const hi = m[2] !== undefined ? Number(m[2]) : undefined;
  return lo === undefined && hi === undefined ? undefined : { lo, hi };
}

/** 新范围比旧范围严：下界抬高、上界压低，或从没有限制变成有限制。 */
function tightens(oldBounds: Bounds | undefined, newBounds: Bounds | undefined): boolean {
  if (oldBounds === undefined) return newBounds !== undefined;
  if (newBounds === undefined) return false;
  if (newBounds.lo !== undefined && (oldBounds.lo === undefined || newBounds.lo > oldBounds.lo)) return true;
  if (newBounds.hi !== undefined && (oldBounds.hi === undefined || newBounds.hi < oldBounds.hi)) return true;
  return false;
}

/** 带默认值的必填入参，调用方不给也不会出错，按可选看待。 */
export function isRequired(param: InputParamPlan): boolean {
  return param.required && (param.defaultValue === undefined || param.defaultValue === "");
}

const show = (value: string | undefined): string => (value === undefined || value === "" ? "无" : value);
const quote = (value: string | undefined): string => (value === undefined || value === "" ? "未设置" : `「${value}」`);

function compareInputs(oldPlan: Plan, newPlan: Plan, breaking: string[]): void {
  const oldByName = new Map(oldPlan.inputs.map((p) => [p.name, p]));
  const newByName = new Map(newPlan.inputs.map((p) => [p.name, p]));
  for (const old of oldPlan.inputs) {
    const next = newByName.get(old.name);
    if (next === undefined) {
      breaking.push(`入参「${old.name}」在新版中被移除`);
      continue;
    }
    if (next.type !== old.type) breaking.push(`入参「${old.name}」的类型由 ${old.type} 改为 ${next.type}`);
    if (next.multiple !== old.multiple) {
      breaking.push(`入参「${old.name}」的${next.multiple ? "单值改成了多值" : "多值改成了单值"}`);
    }
    if (!isRequired(old) && isRequired(next)) breaking.push(`入参「${old.name}」由可选改为必填`);
    if (show(old.defaultValue) !== show(next.defaultValue)) {
      breaking.push(`入参「${old.name}」的默认值由${quote(old.defaultValue)}改为${quote(next.defaultValue)}`);
    }
    const oldBounds = parseRange(old.range);
    const newBounds = parseRange(next.range);
    const rangeChanged = `（${show(old.range)} 改为 ${show(next.range)}）`;
    if (oldBounds !== undefined && newBounds !== undefined) {
      if (tightens(oldBounds, newBounds)) breaking.push(`入参「${old.name}」的取值范围收紧${rangeChanged}`);
    } else if (newBounds !== undefined) {
      // 从没有限制变成有限制。
      breaking.push(`入参「${old.name}」的取值范围收紧${rangeChanged}`);
    } else if (show(next.range) !== "无" && (oldBounds === undefined || show(old.range) !== show(next.range))) {
      // 新版把范围改成了无法比较的写法。新版去掉范围是放宽，不算破坏。
      breaking.push(`入参「${old.name}」的取值范围被改写${rangeChanged}`);
    }
    if (show(old.source) !== show(next.source)) {
      breaking.push(`入参「${old.name}」的来源由${quote(old.source)}改为${quote(next.source)}`);
    }
  }
  for (const next of newPlan.inputs) {
    if (isRequired(next) && !oldByName.has(next.name)) breaking.push(`新版新增了必填入参「${next.name}」`);
  }
}

function compareOutputs(oldPlan: Plan, newPlan: Plan, breaking: string[]): void {
  const newByName = new Map(newPlan.outputs.map((o) => [o.name, o]));
  for (const old of oldPlan.outputs) {
    const next = newByName.get(old.name);
    if (next === undefined) {
      breaking.push(`输出「${old.name}」在新版中被移除`);
      continue;
    }
    if (next.as !== old.as) breaking.push(`输出「${old.name}」的交付方式由 ${old.as} 改为 ${next.as}`);
    const before = describeProduct(oldPlan, old.from);
    const after = describeProduct(newPlan, next.from);
    if (before.type !== after.type) {
      breaking.push(`输出「${old.name}」的产物类型由 ${before.type ?? "未知"} 改为 ${after.type ?? "未知"}`);
    }
    if (before.media !== undefined && after.media !== undefined && before.media !== after.media) {
      breaking.push(`输出「${old.name}」的媒体类型由 ${before.media} 改为 ${after.media}`);
    }
  }
  for (const expose of oldPlan.expose) {
    if (expose.kind === "api" && expose.returns !== undefined && !newByName.has(expose.returns)) {
      breaking.push(`接口 ${expose.method} ${expose.path} 的 returns 指向的输出「${expose.returns}」在新版中不存在`);
    }
  }
}

/** 新版能不能直接替换旧版。 */
export function compare(oldPlan: Plan, newPlan: Plan): CompareResult {
  const breaking: string[] = [];
  compareInputs(oldPlan, newPlan, breaking);
  compareOutputs(oldPlan, newPlan, breaking);
  return { compatible: breaking.length === 0, breaking };
}
