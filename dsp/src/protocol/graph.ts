// 依赖图：步骤名唯一性、成环检测、拓扑序，以及编排树里“谁能引用谁”的可见性规则。
//
// 编排树：flow 是一个块（节点列表）；控制结构把节点包成子块。
//   choose：每个 when 与 otherwise 各是一个分支，分支之间互斥——执行时只走其中一条；
//   parallel：每个 branch 是一个分支，分支之间并发——互相取不到产物；
//   forEach、repeat：只有一个循环体，循环体外能看到循环体内步骤的产物（数组）。
// 可见性：被引用的步骤要在文档顺序上位于引用者之前，并且两者不是同一个 choose 或 parallel 的不同分支。

import type { Issue } from "../core/errors.ts";
import type { FlowNode, ProtocolDoc, StepNode } from "./model.ts";
import { makeIssue } from "./model.ts";

/** 一个步骤在编排树里的位置：步骤本身、文档顺序号，以及从外到内包着它的容器（控制结构节点、分支、循环体）。 */
export interface StepEntry {
  step: StepNode;
  /** 文档顺序，从 0 开始。 */
  index: number;
  chain: object[];
}

/** 深度优先（先序）遍历全部步骤，含控制结构里的，按文档顺序。 */
export function allSteps(doc: ProtocolDoc): StepNode[] {
  return flowEntries(doc).map((entry) => entry.step);
}

/** 全部步骤及其在编排树里的位置，按文档顺序。 */
export function flowEntries(doc: ProtocolDoc): StepEntry[] {
  const out: StepEntry[] = [];
  const visit = (nodes: FlowNode[], chain: object[]): void => {
    for (const node of nodes) {
      if (node.kind === "step") {
        out.push({ step: node, index: out.length, chain });
      } else if (node.kind === "choose") {
        for (const branch of node.branches) visit(branch.body, [...chain, node, branch]);
        if (node.otherwise !== undefined) visit(node.otherwise, [...chain, node, node.otherwise]);
      } else if (node.kind === "parallel") {
        for (const branch of node.branches) visit(branch.body, [...chain, node, branch]);
      } else {
        visit(node.body, [...chain, node]);
      }
    }
  };
  visit(doc.flow, []);
  return out;
}

/** 两个步骤的相对位置。 */
export type StepRelation =
  | "same-block" // 在同一个块里，按文档顺序先后执行
  | "sequential" // 不在同一个块里，但按文档顺序先后执行（其中一个在已结束的控制结构里）
  | "exclusive" // 在同一个 choose 的不同分支里，互斥
  | "concurrent"; // 在同一个 parallel 的不同分支里，并发

export function relate(a: StepEntry, b: StepEntry): StepRelation {
  const x = a.chain;
  const y = b.chain;
  let k = 0;
  while (k < x.length && k < y.length && x[k] === y[k]) k++;
  if (k === x.length && k === y.length) return "same-block";
  const parent: object | undefined = x[k - 1];
  if (parent !== undefined && parent !== null) {
    const kind = (parent as Partial<FlowNode>).kind;
    if (kind === "choose") return "exclusive";
    if (kind === "parallel") return "concurrent";
  }
  return "sequential";
}

/** 在 site 这个位置，target 的产物是否已经可得：target 在前，且不在互斥或并发的分支里。 */
export function visibleFrom(site: StepEntry, target: StepEntry): boolean {
  if (target.index >= site.index) return false;
  const relation = relate(site, target);
  return relation === "same-block" || relation === "sequential";
}

// ───────────── 引用名 ─────────────

/** 引用名里步骤名或入参名的部分：`base.items` → `base`，`inputs.roster` → `inputs`。 */
export function refHead(ref: string): string {
  const dot = ref.indexOf(".");
  return dot < 0 ? ref : ref.slice(0, dot);
}

/** 一个步骤里引用到的其他步骤名（不含入参，含自身；按首次出现的顺序，不重复）。 */
export function stepDeps(step: StepNode): string[] {
  const refs: string[] = [...step.from];
  for (const input of step.ins) refs.push(input.from);
  if (step.body.kind === "formula") {
    for (const op of step.body.ops) {
      if (op.op === "join") refs.push(op.left, op.right);
      else if (op.op === "union") refs.push(...op.with);
    }
  } else if (step.body.kind === "render" && step.body.sheets !== undefined) {
    for (const sheet of step.body.sheets) refs.push(sheet.from);
  }
  const out: string[] = [];
  for (const ref of refs) {
    const head = refHead(ref);
    if (head !== "" && head !== "inputs" && !out.includes(head)) out.push(head);
  }
  return out;
}

// ───────────── 依赖图 ─────────────

export interface GraphResult {
  /** 拓扑序：被依赖的步骤在前。成环时环里的步骤按声明顺序附在最后。 */
  order: string[];
  issues: Issue[];
}

function outSignature(step: StepNode): string {
  return step.outs.map((out) => `${out.name}:${out.type ?? ""}:${out.media ?? ""}:${out.source ?? ""}`).join("|");
}

/** 同名步骤能否共存：只有 choose 的互斥分支之间允许同名，且产物声明必须一致。 */
function checkSharedName(name: string, entries: StepEntry[]): Issue[] {
  const issues: Issue[] = [];
  for (let i = 1; i < entries.length; i++) {
    const later = entries[i];
    if (later === undefined) continue;
    const at = { path: later.step.path, line: later.step.line, stepId: name };
    for (let j = 0; j < i; j++) {
      const earlier = entries[j];
      if (earlier === undefined) continue;
      if (relate(later, earlier) !== "exclusive") {
        issues.push(
          makeIssue(
            "SEMANTIC",
            "STEP_DUPLICATE",
            `步骤名 "${name}" 重复（第 ${earlier.step.line} 行已经有一个）：步骤名全流程唯一，只有 choose 的互斥分支里可以同名`,
            "给两个步骤取不同的名字；如果它们是同一个逻辑产物在不同条件下的两种算法，放进 choose 的两个分支里",
            at,
          ),
        );
      } else if (outSignature(later.step) !== outSignature(earlier.step)) {
        issues.push(
          makeIssue(
            "SEMANTIC",
            "STEP_VARIANT_MISMATCH",
            `互斥分支里的同名步骤 "${name}" 产物声明不一致（第 ${earlier.step.line} 行的那个不同）：引用它的步骤在两个分支下要拿到同样的产物`,
            "让两个分支里的 <out> 声明完全一致（名称、类型、媒体类型），或把它们改成不同的步骤名",
            at,
          ),
        );
      }
    }
  }
  return issues;
}

/** 深度优先找环。每个环报一次：环上的节点按最小者居先归一化后去重。 */
function findCycles(names: string[], edges: Map<string, string[]>, groups: Map<string, StepEntry[]>): Issue[] {
  const issues: Issue[] = [];
  const OPEN = 1;
  const DONE = 2;
  const state = new Map<string, number>();
  const path: string[] = [];
  const reported = new Set<string>();
  const visit = (name: string): void => {
    state.set(name, OPEN);
    path.push(name);
    for (const next of edges.get(name) ?? []) {
      const status = state.get(next) ?? 0;
      if (status === 0) visit(next);
      else if (status === OPEN) {
        const loop = path.slice(path.indexOf(next));
        // 归一化：从环里最小的节点开始转一圈，同一个环不论从哪里进入都只报一次。
        const start = loop.indexOf([...loop].sort()[0] ?? "");
        const canonical = [...loop.slice(start), ...loop.slice(0, start)].join("→");
        if (reported.has(canonical)) continue;
        reported.add(canonical);
        const entry = groups.get(name)?.[0];
        issues.push(
          makeIssue(
            "SEMANTIC",
            "STEP_CYCLE",
            `依赖成环：${[...loop, next].join(" → ")}`,
            "去掉环里的一条依赖：被依赖的步骤不能反过来依赖依赖它的步骤。需要逐轮传递结果时用 repeat，在循环体里用 i 取上一轮的产物",
            {
              path: entry?.step.path ?? `flow/step[@id='${name}']`,
              line: entry?.step.line,
              stepId: name,
              detail: { cycle: [...loop, next] },
            },
          ),
        );
      }
    }
    path.pop();
    state.set(name, DONE);
  };
  for (const name of names) if ((state.get(name) ?? 0) === 0) visit(name);
  return issues;
}

/** 步骤名唯一性检查、成环检测与拓扑序。互斥分支里的同名步骤合并成一个节点。 */
export function buildGraph(doc: ProtocolDoc): GraphResult {
  const entries = flowEntries(doc);
  const groups = new Map<string, StepEntry[]>();
  const names: string[] = [];
  for (const entry of entries) {
    const name = entry.step.id;
    if (name === "") continue; // 没有 id 的步骤由加载器的形状检查报告
    const group = groups.get(name);
    if (group === undefined) {
      groups.set(name, [entry]);
      names.push(name);
    } else {
      group.push(entry);
    }
  }

  const issues: Issue[] = [];
  for (const [name, group] of groups) if (group.length > 1) issues.push(...checkSharedName(name, group));

  const edges = new Map<string, string[]>();
  const pending = new Map<string, number>(); // 尚未完成的被依赖步骤数
  for (const name of names) {
    edges.set(name, []);
    pending.set(name, 0);
  }
  for (const entry of entries) {
    const list = edges.get(entry.step.id);
    if (list === undefined) continue;
    for (const dep of stepDeps(entry.step)) if (groups.has(dep)) list.push(dep);
  }
  // 同一对步骤之间的多条引用只算一条依赖。
  for (const name of names) {
    const unique = [...new Set(edges.get(name))];
    edges.set(name, unique);
    pending.set(name, unique.length);
  }
  issues.push(...findCycles(names, edges, groups));

  // 拓扑序：每次取声明顺序最靠前的就绪步骤，所以声明顺序本身就是合法顺序时，结果与声明顺序一致。
  const order: string[] = [];
  const done = new Set<string>();
  while (order.length < names.length) {
    const ready = names.find((name) => !done.has(name) && (pending.get(name) ?? 0) === 0);
    if (ready === undefined) break; // 剩下的都在环里
    done.add(ready);
    order.push(ready);
    for (const name of names) {
      if (!done.has(name) && (edges.get(name) ?? []).includes(ready)) {
        pending.set(name, Math.max(0, (pending.get(name) ?? 1) - 1));
      }
    }
  }
  for (const name of names) if (!done.has(name)) order.push(name);
  return { order, issues };
}
