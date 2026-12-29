// 表达式与模板的编译期检查：交给表达式模块编译，并核对引用的名字在作用域内。
//
// 作用域里的根名字（设计 001）：
//   inputs、ctx；from 里引用到的步骤名（根名字）；in 声明的名字；循环里的 item 与 i（repeat 只有 i）。
// 行内表达式（formula 的 filter、derive 的逐行表达式）还能引用当前行的列名。输入列集可知时按列名严格核对
// （拼错报错并提示相近列名，决策 D172）；列集不可知（动态 SQL、http、script）保持放行，拿到结构后再校验。
// 模板（render、http 的参数与头、llm 的提示词、protocol 的实参）走模板模块，按目标转义。SQL 模板见 sql.ts。

import type { Issue } from "../core/errors.ts";
import { childrenOf, compileExpr, parseExpr, type ExprAst, type ExprFn } from "../expr/index.ts";
import { ExprError } from "../expr/errors.ts";
import { compileTemplate, type TemplateFn, type TemplateTarget } from "../template/index.ts";
import { flowEntries, refHead, relate, type StepEntry } from "./graph.ts";
import { makeIssue, type FlowNode, type IssueAt, type ProtocolDoc, type StepBody, type StepNode } from "./model.ts";
import { checkSqlTemplate } from "./sql.ts";

/** 每个作用域都有的名字。 */
export const BASE_NAMES: readonly string[] = ["inputs", "ctx"];

/** 一个表达式能引用的名字。 */
export interface ScopeNames {
  names: ReadonlySet<string>;
  /** 行内表达式：列名不在编译期核对。 */
  rowFields: boolean;
}

/** 编译结果：成功时带编译后的函数，失败时带问题。 */
export interface ExprCheck<T = ExprFn> {
  fn?: T;
  issues: Issue[];
}

const DEFAULT_HINT = "检查这一处的表达式：引用的名字要在作用域内（入参写 inputs.名，依赖写步骤名），函数要用已登记的";

/** 把编译错误转成一条问题：位置是协议里的元素，表达式内部的位置放进 detail。编译计划时也用它报同一类问题。 */
export function compileIssue(error: unknown, rule: string, what: string, where: IssueAt): Issue {
  const base = error instanceof ExprError ? error.toIssue() : undefined;
  const message = base?.message ?? (error instanceof Error ? error.message : String(error));
  let hint = base?.hint === undefined ? DEFAULT_HINT : base.hint;
  // 引用了作用域外的名字：多半是忘了写 from，多给一句提示。
  if (base !== undefined && /没有的名字/.test(base.message)) hint += "；要引用别的步骤的产物，把那个步骤名写进本步骤的 from";
  const expr = base !== undefined && base.line !== undefined ? { line: base.line, column: base.column ?? 0 } : undefined;
  return makeIssue(base?.code ?? "EXPR", rule, `${what}出错：${message}`, hint, { ...where, detail: expr === undefined ? undefined : { expr } });
}

/** 编译一段表达式。语法、未登记的函数、作用域外的名字都在这里报。 */
export function compileExpression(source: string, scope: ScopeNames, where: IssueAt, what: string): ExprCheck {
  try {
    const fn = compileExpr(source, { allowedNames: scope.rowFields ? undefined : new Set(scope.names) });
    return { fn, issues: [] };
  } catch (error) {
    return { issues: [compileIssue(error, "EXPR_COMPILE", what, where)] };
  }
}

/** 编译一段文本模板。给了 allowedNames 时，模板里引用作用域外的名字也报错。 */
export function compileTextTemplate(source: string, target: TemplateTarget, where: IssueAt, what: string, allowedNames?: ReadonlySet<string>): ExprCheck<TemplateFn> {
  try {
    return { fn: compileTemplate(source, { target, allowedNames }), issues: [] };
  } catch (error) {
    return { issues: [compileIssue(error, "TEMPLATE_COMPILE", what, where)] };
  }
}

/** 编辑距离（决策 D172 用）：拼错的列名与相近列名之间距离不超过 2。 */
function editDistance(a: string, b: string): number {
  const row: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const corner = prev;
      prev = row[j] ?? 0;
      row[j] = Math.min((row[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, corner + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return row[b.length] ?? 0;
}

const nearColumns = (name: string, columns: ReadonlySet<string>): string[] =>
  [...columns].filter((column) => editDistance(name, column) <= 2).slice(0, 3);

/**
 * 编译一段行内表达式（formula 的 filter、derive 的逐行表达式，决策 D172）：
 * 输入列集可知时按列名严格核对引用，拼错报错并提示相近列名；
 * 列集不可知（动态 SQL、http、script 等）保持放行——拿到真实表结构后再校验。
 */
export function compileRowExpression(source: string, names: ReadonlySet<string>, columns: ReadonlySet<string> | undefined, where: IssueAt, what: string): ExprCheck {
  if (columns === undefined) return compileExpression(source, { names, rowFields: true }, where, what);
  const allowed = new Set([...names, ...columns]);
  try {
    const fn = compileExpr(source, { allowedNames: allowed });
    return { fn, issues: [] };
  } catch (error) {
    const issue = compileIssue(error, "EXPR_COMPILE", what, where);
    const unknown: string[] = [];
    try {
      for (const path of memberPaths(source)) {
        const root = path.split(".")[0] ?? "";
        if (root !== "" && !names.has(root) && !columns.has(root) && !unknown.includes(root)) unknown.push(root);
      }
    } catch {
      // 语法错误时编译错误已报，这里不用补提示
    }
    const hints = unknown.flatMap((name) => nearColumns(name, columns).map((column) => `${name}→${column}`));
    if (hints.length > 0) issue.hint = `${issue.hint}；相近的列名：${hints.join("、")}`;
    return { issues: [issue] };
  }
}

/** 表达式里从根标识符出发的成员访问路径：ctx.caller.id 与 inputs.range.start → ["ctx.caller", "ctx.caller.id", "inputs.range", "inputs.range.start"]。 */
export function memberPaths(source: string | ExprAst): string[] {
  const ast = typeof source === "string" ? parseExpr(source) : source;
  const out = new Set<string>();
  /** 访问一个子树；返回以它结尾的路径（不是以标识符开头的成员链时返回空串）。 */
  const walk = (node: ExprAst): string => {
    switch (node.type) {
      case "member": {
        const base = walk(node.object);
        const path = node.object.type === "ident" ? `${node.object.name}.${node.property}` : base === "" ? "" : `${base}.${node.property}`;
        if (path !== "") out.add(path);
        return path;
      }
      case "index":
        walk(node.object);
        return "";
      case "call":
        for (const arg of node.args) walk(arg);
        return "";
      case "unary":
        walk(node.argument);
        return "";
      case "binary":
      case "logical":
        walk(node.left);
        walk(node.right);
        return "";
      case "cond":
        walk(node.test);
        walk(node.consequent);
        walk(node.alternate);
        return "";
      case "array":
        for (const element of node.elements) walk(element);
        return "";
      case "object":
        for (const property of node.properties) walk(property.value);
        return "";
      default:
        return "";
    }
  };
  walk(ast);
  return [...out];
}

/** 表达式是否引用了某个成员路径（含更深的位置）：对 ctx.caller.id 查 ctx.caller 也成立。 */
export function references(source: string, path: string): boolean {
  return memberPaths(source).some((member) => member === path || member.startsWith(`${path}.`));
}

/** 表达式里是否调用了某个函数（任意层级、任意位置）。语法错误时当作没有：这些问题由校验报告。 */
export function callsFunction(source: string, name: string): boolean {
  let ast: ExprAst;
  try {
    ast = parseExpr(source);
  } catch {
    return false;
  }
  const pending: ExprAst[] = [ast];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.type === "call" && node.callee === name) return true;
    pending.push(...childrenOf(node));
  }
  return false;
}

/** 表达式引用到的入参名：inputs.months → months；inputs.range.start → range。语法错误时抛 ExprError。 */
export function inputNames(source: string): string[] {
  const head = "inputs.";
  const names = new Set<string>();
  for (const member of memberPaths(source)) {
    if (member.startsWith(head)) names.add(member.slice(head.length).split(".")[0] ?? "");
  }
  return [...names];
}

/** 一段文本模板里的全部表达式：{{ 表达式 }}、{{#if 表达式}}、{{#each 表达式}} 各算一个。模板语法错误时返回空数组。 */
export function templateExpressions(source: string): string[] {
  const out: string[] = [];
  const pattern = /\{\{\s*(?:(#if|#each)\s+)?([^{}]*?)\s*\}\}/g;
  for (const match of source.matchAll(pattern)) {
    const body = (match[2] ?? "").trim();
    if (body === "" || body.startsWith("/") || body.startsWith(">")) continue;
    out.push(body);
  }
  return out;
}

// ───────────── 作用域 ─────────────

/** 所在的循环提供的名字：forEach 有 item 与 i，repeat 只有 i。 */
function loopNames(names: Set<string>, chain: readonly object[]): void {
  let inLoop = false;
  let hasItem = false;
  for (const node of chain) {
    const kind = (node as Partial<FlowNode>).kind;
    if (kind === "forEach") {
      inLoop = true;
      hasItem = true;
    } else if (kind === "repeat") {
      inLoop = true;
    }
  }
  if (inLoop) names.add("i");
  if (hasItem) names.add("item");
}

/** 一个步骤的作用域：入参、ctx、from 的根名字、in 的名字，以及所在循环的 item 与 i。 */
export function stepScope(step: StepNode, entry: Pick<StepEntry, "chain">): ScopeNames {
  const names = new Set<string>(BASE_NAMES);
  for (const ref of step.from) names.add(refHead(ref));
  for (const input of step.ins) names.add(input.name);
  loopNames(names, entry.chain);
  return { names, rowFields: false };
}

/** 编排的某个位置上能引用的步骤名：文档顺序在它之前，并且不在互斥或并发的分支里。 */
function visibleSteps(entries: readonly StepEntry[], chain: readonly object[], before: number): string[] {
  const site = { step: undefined as unknown as StepNode, index: before, chain: [...chain] } as StepEntry;
  return entries
    .filter((entry) => entry.index < before)
    .filter((entry) => relate(site, entry) !== "exclusive" && relate(site, entry) !== "concurrent")
    .map((entry) => entry.step.id);
}

/** 控制结构所在位置的作用域：inputs、ctx 与此前可见的步骤名。extra 是额外可见的名字（repeat 的 until 能看到循环体内的步骤名与 i）。 */
export function controlScope(entries: readonly StepEntry[], chain: readonly object[], before: number, extra: readonly string[] = []): ScopeNames {
  const names = new Set<string>(BASE_NAMES);
  for (const name of visibleSteps(entries, chain, before)) names.add(name);
  for (const name of extra) names.add(name);
  return { names, rowFields: false };
}

/** 一段编排里的全部步骤名（含嵌套的控制结构）。 */
export function stepIdsIn(nodes: readonly FlowNode[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly FlowNode[]): void => {
    for (const node of list) {
      if (node.kind === "step") out.push(node.id);
      else if (node.kind === "choose") {
        for (const branch of node.branches) walk(branch.body);
        if (node.otherwise !== undefined) walk(node.otherwise);
      } else if (node.kind === "parallel") {
        for (const branch of node.branches) walk(branch.body);
      } else walk(node.body);
    }
  };
  walk(nodes);
  return out;
}

// ───────────── 检查 ─────────────

const TEMPLATE_TARGETS: Readonly<Record<string, TemplateTarget>> = { md: "md", html: "html", txt: "txt" };

function templateTarget(to: string | undefined): TemplateTarget {
  return TEMPLATE_TARGETS[(to ?? "").trim().toLowerCase()] ?? "none";
}

/**
 * 表达式或模板里引用的入参（inputs.名）都要在 <inputs> 里声明过。
 * 语法错误不在这里报（由编译检查报），只看能解析出来的引用；同一个入参名在同一处只报一条。
 */
export function inputRefIssues(source: string, declared: readonly string[], where: IssueAt, template = false): Issue[] {
  const issues: Issue[] = [];
  const seen = new Set<string>();
  for (const text of template ? templateExpressions(source) : [source]) {
    let paths: string[];
    try {
      paths = memberPaths(text);
    } catch {
      continue;
    }
    for (const path of paths) {
      if (!path.startsWith("inputs.")) continue;
      const name = path.slice("inputs.".length).split(".")[0] ?? "";
      if (declared.includes(name) || seen.has(name)) continue;
      seen.add(name);
      const hint = declared.length === 0
        ? '协议没有声明入参：在 <inputs> 里加上 <param name="…" type="…"/>，或去掉这处引用'
        : `在 <inputs> 里声明它，或改成已有的入参名：${declared.map((item) => `"${item}"`).join("、")}`;
      issues.push(makeIssue("SEMANTIC", "INPUT_REF", `引用了不存在的入参 "${name}"（inputs.${name}）`, hint, where));
    }
  }
  return issues;
}

/** 检查一个步骤里的表达式与模板：能否编译、名字在不在作用域内、引用的入参有没有声明。columns 是输入列集（决策 D172），undefined 表示不可知。 */
function checkStep(step: StepNode, entry: StepEntry, declared: readonly string[], columns: ReadonlySet<string> | undefined): Issue[] {
  const issues: Issue[] = [];
  const scope = stepScope(step, entry);
  const at = (node: { path: string; line: number }): IssueAt => ({ path: node.path, line: node.line, stepId: step.id });
  const body: StepBody = step.body;
  const check = (source: string, names: ScopeNames, node: { path: string; line: number }, what: string): void => {
    issues.push(...compileExpression(source, names, at(node), what).issues);
    issues.push(...inputRefIssues(source, declared, at(node)));
  };
  const row = (source: string, node: { path: string; line: number }, what: string): void => {
    issues.push(...compileRowExpression(source, scope.names, columns, at(node), what).issues);
    issues.push(...inputRefIssues(source, declared, at(node)));
  };
  const template = (source: string, node: { path: string; line: number }, what: string, target: TemplateTarget = "none"): void => {
    issues.push(...compileTextTemplate(source, target, at(node), what, scope.names).issues);
    issues.push(...inputRefIssues(source, declared, at(node), true));
  };

  if (body.kind === "formula") {
    for (const op of body.ops) {
      if (op.op === "filter") row(op.where, op, "filter 的条件");
      else if (op.op === "derive" && op.func === undefined) row(op.expr, op, "derive 的表达式");
    }
  } else if (body.kind === "expr") {
    check(body.expr, scope, body, "expr 步骤的表达式");
  } else if (body.kind === "sql") {
    issues.push(...checkSqlTemplate(body.sql, at(body), { allowedNames: scope.names }));
    issues.push(...inputRefIssues(body.sql, declared, at(body), true));
  } else if (body.kind === "render") {
    if (typeof body.template === "string") template(body.template, body, "render 步骤的模板", templateTarget(step.to));
  } else if (body.kind === "http") {
    template(body.request.url, body.request, "请求地址");
    for (const param of body.request.params) template(param.value, param, `请求参数 ${param.name}`);
    for (const header of body.request.headers) template(header.value, header, `请求头 ${header.name}`);
    if (body.body !== undefined) template(body.body.text, body.body, "请求正文");
  } else if (body.kind === "llm") {
    template(body.prompt, body, "llm 步骤的提示词");
  } else if (body.kind === "protocol") {
    for (const arg of body.args) template(arg.value, arg, `调用实参 ${arg.name}`);
  }
  return issues;
}

/**
 * 检查整份协议里的表达式与模板（含 SQL 模板与定时入参）。
 * 语法错误、未登记的函数、作用域外的名字、没声明的入参都在这里报出来。
 */
export function checkExpressions(doc: ProtocolDoc): Issue[] {
  const entries = flowEntries(doc);
  const declared = doc.inputs.map((param) => param.name);
  const issues: Issue[] = [];
  let count = 0;
  const at = (node: { path: string; line: number }, stepId?: string): IssueAt => ({ path: node.path, line: node.line, stepId });
  // 输入列集（决策 D172）：声明字段 ∪ 声明式查询的列 ∪ formula 派生名，逐级推断；任一上游不可知就放行。
  const byId = new Map<string, StepNode>();
  for (const entry of entries) byId.set(entry.step.id, entry.step);
  const declaredColumns = (step: StepNode): ReadonlySet<string> | undefined => {
    let all: Set<string> | undefined;
    for (const out of step.outs) {
      if (out.fields === undefined || out.fields.trim() === "") continue;
      for (const part of out.fields.split(",")) {
        const name = part.trim().split(":")[0];
        if (name !== undefined && name !== "") (all ??= new Set()).add(name);
      }
    }
    return all;
  };
  const columnMemo = new Map<string, ReadonlySet<string> | undefined>();
  const computing = new Set<string>();
  const columnsOf = (step: StepNode): ReadonlySet<string> | undefined => {
    if (columnMemo.has(step.id)) return columnMemo.get(step.id);
    if (computing.has(step.id)) return undefined;
    computing.add(step.id);
    let result: ReadonlySet<string> | undefined;
    const body = step.body;
    const declaredCols = declaredColumns(step);
    if (body.kind === "sql") {
      if (body.query !== undefined) {
        const fromQuery = new Set(body.query.columns.map((column) => column.name));
        result = declaredCols === undefined ? fromQuery : new Set([...fromQuery, ...declaredCols]);
      } else {
        result = declaredCols;
      }
    } else if (body.kind === "formula") {
      const input = new Set<string>();
      let unknown = false;
      for (const ref of step.from) {
        if (ref.startsWith("inputs.")) continue;
        const other = byId.get(refHead(ref));
        const cols = other === undefined ? undefined : columnsOf(other);
        if (cols === undefined) {
          unknown = true;
          break;
        }
        for (const column of cols) input.add(column);
      }
      if (unknown) {
        result = declaredCols;
      } else {
        for (const op of body.ops) {
          if (op.op === "derive") input.add(op.name);
          else if (op.op === "select") for (const col of op.cols) input.add(col.as ?? col.name);
          else if (op.op === "aggregate") for (const col of op.columns) input.add(col.as);
        }
        if (declaredCols !== undefined) for (const column of declaredCols) input.add(column);
        result = input;
      }
    } else {
      result = declaredCols;
    }
    computing.delete(step.id);
    columnMemo.set(step.id, result);
    return result;
  };
  /** 控制结构的条件：编译、核对名字、核对入参。 */
  const condition = (source: string, names: ScopeNames, where: IssueAt, what: string): void => {
    issues.push(...compileExpression(source, names, where, what).issues);
    issues.push(...inputRefIssues(source, declared, where));
  };

  const visit = (nodes: FlowNode[], chain: object[]): void => {
    for (const node of nodes) {
      if (node.kind === "step") {
        issues.push(...checkStep(node, { step: node, index: count, chain: [...chain] }, declared, columnsOf(node)));
        count += 1;
      } else if (node.kind === "choose") {
        const outer = [...chain, node];
        for (const branch of node.branches) {
          // test 元素的路径：when 的路径后面接 test。
          const where = at({ path: `${branch.path}/test`, line: branch.line });
          condition(branch.test, controlScope(entries, outer, count), where, "when 的条件");
          visit(branch.body, [...outer, branch]);
        }
        if (node.otherwise !== undefined) visit(node.otherwise, [...outer, node.otherwise]);
      } else if (node.kind === "parallel") {
        for (const branch of node.branches) visit(branch.body, [...chain, node, branch]);
      } else if (node.kind === "forEach") {
        condition(node.over, controlScope(entries, chain, count), at(node), "forEach 的 over");
        visit(node.body, [...chain, node]);
      } else {
        // repeat 的 until 在每轮结束时求值：能看到循环体内的步骤与 i。
        const inner = [...chain, node];
        condition(node.until, controlScope(entries, inner, count, [...stepIdsIn(node.body), "i"]), at(node), "repeat 的 until");
        visit(node.body, inner);
      }
    }
  };
  visit(doc.flow, []);

  // 定时入参在触发时求值，那时没有步骤产物，作用域里只有 ctx。
  const triggerScope = { names: new Set<string>(["ctx"]), rowFields: false };
  for (const trigger of doc.expose) {
    if (trigger.kind !== "schedule") continue;
    for (const arg of trigger.args) {
      const where = at(arg);
      issues.push(...compileTextTemplate(arg.value, "none", where, `定时入参 ${arg.name}`, triggerScope.names).issues);
      issues.push(...inputRefIssues(arg.value, declared, where, true));
    }
  }
  return issues;
}
