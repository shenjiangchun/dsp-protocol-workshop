// 引用解析：from、in、outputs、expect、join、union 等位置上的引用是否指向存在的步骤与产物。
//
// 规则（错误码 SEMANTIC），对应 sdd/specs/001-protocol/design.md 的“语义规则”表第一行：
//   · 引用存在：步骤名指向一个步骤；`步骤名.产物名` 里的产物名要在该步骤的 <out> 声明里（没有声明时产物叫 out）
//   · `inputs.名` 只对 file 类型的入参有效：文件入参由平台解析成表格，才能在流程里当表格引用
// 可见性（见 graph.ts）：被引用的步骤要在文档顺序上位于引用者之前，且不在互斥或并发的分支里。
// 步骤之外的引用（outputs、tests 的 expect）在流程跑完后才解析，只要求存在。
//
// 另有三条设计稿里写了、表的第一行没细列的引用检查：
//   · in、join、union、sheets/sheet 引用的步骤必须写进本步骤的 from（依赖只在 from 一处声明，决策 D05）
//   · sheets/sheet 的 from 是引用（XSD 里是 RefType），同样要存在
//   · onError="fallback" 时 fallback 指向的步骤要存在
// 定时推送 deliver 的 with 也是引用列表（XSD 里是 RefListType），同样只要求存在。

import type { Issue } from "../core/errors.ts";
import { flowEntries, relate, visibleFrom } from "./graph.ts";
import type { StepEntry } from "./graph.ts";
import { makeIssue } from "./model.ts";
import type { ProtocolDoc, StepNode } from "./model.ts";

/** 一个步骤名解析后的结果。互斥分支里的同名步骤合并成一项。 */
export interface ResolvedStep {
  /** 步骤名。 */
  name: string;
  /** 同名的全部步骤：通常一个；choose 的互斥分支里可以各有一个。 */
  variants: StepNode[];
  /** 具名产物的集合；步骤没有声明 <out> 时为 { "out" }。同名步骤的声明取并集。 */
  products: Set<string>;
  /** 依赖的步骤名（from、in、join、union、sheet 里引用到的），按首次出现的顺序。 */
  deps: string[];
  /** 依赖的 file 入参名。 */
  inputs: string[];
  /** 引用了本步骤产物的其他步骤名（from、in、join、union、sheet）。 */
  usedBy: string[];
}

export interface RefResult {
  refs: Map<string, ResolvedStep>;
  issues: Issue[];
}

/** 一个引用在某处解析失败的原因。 */
export type RefProblem =
  | "missing" // 没有这个步骤
  | "self" // 步骤引用了自己
  | "product" // 步骤没有这个产物
  | "later" // 步骤定义在引用者之后
  | "exclusive" // 在 choose 的另一个分支里
  | "concurrent" // 在 parallel 的另一个分支里
  | "inputs-bare" // 只写了 inputs，没有入参名
  | "input-missing" // 没有这个入参
  | "input-not-file"; // 入参不是 file 类型

export type RefCheck = { ok: true; step?: string; input?: string } | { ok: false; reason: RefProblem; products?: string[] };

/** 引用名里步骤名或入参名的部分：`base.items` → `base`，`inputs.roster` → `inputs`。 */
function headOf(ref: string): string {
  const dot = ref.indexOf(".");
  return dot < 0 ? ref : ref.slice(0, dot);
}

function productsOf(variants: StepNode[]): Set<string> {
  const products = new Set<string>();
  for (const step of variants) {
    if (step.outs.length === 0) products.add("out");
    for (const out of step.outs) products.add(out.name);
  }
  return products;
}

/** 引用所在的位置：元素路径、行号、所属步骤；在步骤里时带上引用者在编排树里的位置。 */
export interface RefSite {
  path: string;
  line: number;
  stepId?: string;
  entry?: StepEntry;
}

/**
 * 解析一个引用名，只判断不报错。带 entry（引用者在步骤里）时按可见性判断；否则只要求存在。
 * groups 是按步骤名分组的编排树位置；params 是入参。
 */
export function checkRef(ref: string, groups: ReadonlyMap<string, StepEntry[]>, params: ReadonlyMap<string, { type: string }>, site: RefSite): RefCheck {
  const head = headOf(ref);
  const rest = ref.slice(head.length + 1);
  if (head === "inputs") {
    const param = params.get(rest);
    if (rest === "") return { ok: false, reason: "inputs-bare" };
    if (param === undefined) return { ok: false, reason: "input-missing" };
    return param.type === "file" ? { ok: true, input: rest } : { ok: false, reason: "input-not-file" };
  }
  const variants = groups.get(head);
  if (variants === undefined || variants.length === 0) return { ok: false, reason: "missing" };
  const entry = site.entry;
  if (entry !== undefined) {
    if (head === site.stepId) return { ok: false, reason: "self" };
    if (!variants.some((target) => visibleFrom(entry, target))) {
      if (variants.every((target) => target.index >= entry.index)) return { ok: false, reason: "later" };
      const earlier = variants.find((target) => target.index < entry.index);
      const relation = earlier === undefined ? "exclusive" : relate(entry, earlier);
      return { ok: false, reason: relation === "concurrent" ? "concurrent" : "exclusive" };
    }
  }
  const products = productsOf(variants.map((target) => target.step));
  if (ref.includes(".") && !products.has(rest)) return { ok: false, reason: "product", products: [...products] };
  return { ok: true, step: head };
}

const WHERE: Readonly<Record<string, string>> = {
  from: "from", in: "in 的 from", output: "outputs 的 from", expect: "expect 的 from",
  join: "join", union: "union 的 with", sheet: "sheet 的 from", fallback: "fallback", deliver: "deliver 的 with",
};

function describe(check: { reason: RefProblem; products?: string[] }, ref: string, where: string): [string, string] {
  const head = headOf(ref);
  const rest = ref.slice(head.length + 1);
  switch (check.reason) {
    case "missing":
      return [`${where} 引用了不存在的步骤 "${ref}"`, "检查步骤名是否写错，或先补上这个步骤"];
    case "self":
      return [`${where} 引用了步骤自己（"${ref}"）`, "步骤不能依赖自己的产物；需要上一轮的结果时用 repeat，在循环体里用 i 取轮次"];
    case "product":
      return [
        `${where} 引用的产物 "${ref}" 不存在：步骤 "${head}" 没有名为 "${rest}" 的产物（它声明的产物：${(check.products ?? []).join("、") || "无"}）`,
        `把 "${rest}" 改成已有的产物名，或在步骤 "${head}" 里用 <out name="${rest}" …/> 声明它`,
      ];
    case "later":
      return [`${where} 引用的步骤 "${head}" 定义在本步骤之后：被依赖的步骤要写在前面`, `把步骤 "${head}" 移到本步骤之前`];
    case "exclusive":
      return [`${where} 引用的步骤 "${head}" 在 choose 的另一个分支里：本步骤执行时它不存在`, `把步骤 "${head}" 移到 choose 外面，或在两个分支里用同一步骤名各声明一次`];
    case "concurrent":
      return [`${where} 引用的步骤 "${head}" 在 parallel 的另一个分支里：两个分支并发执行，互相取不到产物`, `把步骤 "${head}" 移到 parallel 之前`];
    case "inputs-bare":
      return [`${where} 的 "inputs" 不是步骤：引用文件入参要写 inputs.入参名`, "写成 inputs.入参名，入参的类型要是 file"];
    case "input-missing":
      return [`${where} 引用的入参 "${rest}" 不存在`, "检查入参名是否写错，或先在 <inputs> 里声明它"];
    default:
      return [
        `${where} 引用的入参 "${rest}" 不是 file 类型：只有文件入参解析成的表格才能在流程里引用`,
        `把入参 "${rest}" 的类型改成 file；取它的值时在表达式里用 inputs.${rest}`,
      ];
  }
}

/** 一个步骤里的引用位置：[种类, 引用, 路径, 行号, 是否要求写进 from]。 */
interface StepRef {
  kind: string;
  ref: string;
  path: string;
  line: number;
  /** in、join、union、sheet 引用的步骤必须同时出现在本步骤的 from 里。 */
  needsFrom: boolean;
}

function stepRefs(step: StepNode): StepRef[] {
  const refs: StepRef[] = step.from.map((ref) => ({ kind: "from", ref, path: step.path, line: step.line, needsFrom: false }));
  for (const input of step.ins) refs.push({ kind: "in", ref: input.from, path: input.path, line: input.line, needsFrom: true });
  if (step.body.kind === "formula") {
    for (const op of step.body.ops) {
      if (op.op === "join") refs.push({ kind: "join", ref: op.left, path: op.path, line: op.line, needsFrom: true }, { kind: "join", ref: op.right, path: op.path, line: op.line, needsFrom: true });
      else if (op.op === "union") for (const ref of op.with) refs.push({ kind: "union", ref, path: op.path, line: op.line, needsFrom: true });
    }
  } else if (step.body.kind === "render" && step.body.sheets !== undefined) {
    for (const sheet of step.body.sheets) refs.push({ kind: "sheet", ref: sheet.from, path: sheet.path, line: sheet.line, needsFrom: true });
  }
  if (step.onError === "fallback" && step.fallback !== undefined) refs.push({ kind: "fallback", ref: step.fallback, path: step.path, line: step.line, needsFrom: false });
  return refs;
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key);
  if (set === undefined) map.set(key, new Set([value]));
  else set.add(value);
}

/** 解析全部引用，返回按步骤名索引的结果与问题。 */
export function resolveRefs(doc: ProtocolDoc): RefResult {
  const issues: Issue[] = [];
  const entries = flowEntries(doc);
  const groups = new Map<string, StepEntry[]>();
  for (const entry of entries) {
    if (entry.step.id === "") continue; // 没有 id 的步骤由形状检查报告
    const group = groups.get(entry.step.id);
    if (group === undefined) groups.set(entry.step.id, [entry]);
    else group.push(entry);
  }
  const params = new Map<string, { type: string }>(doc.inputs.map((param) => [param.name, { type: param.type }]));
  const depsOf = new Map<string, Set<string>>();
  const inputsOf = new Map<string, Set<string>>();
  const usersOf = new Map<string, Set<string>>();
  const report = (check: RefCheck, ref: string, kind: string, site: RefSite): void => {
    if (check.ok) return;
    const [message, hint] = describe(check, ref, WHERE[kind] ?? kind);
    issues.push(makeIssue("SEMANTIC", "REF_DANGLING", message, hint, site));
  };

  for (const entry of entries) {
    const step = entry.step;
    // from 里的步骤名不必解析就能取出来，用来核对 in、join、union、sheet 的依赖是否声明过。
    const fromHeads = new Set(step.from.map(headOf));
    for (const { kind, ref, path, line, needsFrom } of stepRefs(step)) {
      const site: RefSite = { path, line, stepId: step.id };
      // 备用步骤不是数据依赖，只要求存在。
      if (kind !== "fallback") site.entry = entry;
      const check = checkRef(ref, groups, params, site);
      report(check, ref, kind, site);
      if (!check.ok || step.id === "") continue;
      if (check.step !== undefined && check.step !== step.id) {
        add(depsOf, step.id, check.step);
        add(usersOf, check.step, step.id);
      }
      if (check.input !== undefined) add(inputsOf, step.id, check.input);
      if (needsFrom && check.step !== undefined && !fromHeads.has(check.step)) {
        issues.push(
          makeIssue(
            "SEMANTIC",
            "REF_NOT_IN_FROM",
            `${WHERE[kind]} 引用了步骤 "${check.step}"，但本步骤的 from 里没有它：依赖只在 from 一处声明`,
            `在 <step id="${step.id}"> 的 from 里加上 ${check.step}`,
            site,
          ),
        );
      }
    }
  }

  // 步骤之外的引用：outputs 与 tests 的 expect 在流程跑完后才解析，只要求存在。
  for (const output of doc.outputs) {
    const site: RefSite = { path: output.path, line: output.line };
    report(checkRef(output.from, groups, params, site), output.from, "output", site);
  }
  for (const trigger of doc.expose) {
    const deliver = trigger.kind === "schedule" ? trigger.deliver : undefined;
    if (deliver === undefined) continue;
    for (const ref of deliver.with ?? []) {
      const site: RefSite = { path: deliver.path, line: deliver.line };
      report(checkRef(ref, groups, params, site), ref, "deliver", site);
    }
  }
  for (const testCase of doc.tests) {
    for (const expect of testCase.expects) {
      const site: RefSite = { path: expect.path, line: expect.line };
      report(checkRef(expect.from, groups, params, site), expect.from, "expect", site);
    }
  }

  const refs = new Map<string, ResolvedStep>();
  for (const [name, group] of groups) {
    const variants = group.map((target) => target.step);
    refs.set(name, {
      name,
      variants,
      products: productsOf(variants),
      deps: [...(depsOf.get(name) ?? [])],
      inputs: [...(inputsOf.get(name) ?? [])],
      usedBy: [...(usersOf.get(name) ?? [])],
    });
  }
  return { refs, issues };
}
