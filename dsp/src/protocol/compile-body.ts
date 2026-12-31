// 步骤正文的编译：八种工具各自的正文变成执行计划里的正文，表达式与模板都是编译好的函数。
//
// 作用域里能引用的名字由 exprcheck.ts 的 stepScope 给出（入参、from 的根名字、in 的名字、循环变量、ctx），
// 行内表达式（formula 的 filter 与逐行的 derive）不核对列名。
// 编译失败时把问题记进 ctx.issues，并放一个“一调用就抛同一个错误”的函数占位，计划的结构保持完整。

import { DspError, type Issue } from "../core/errors.ts";
import type { ExprFn } from "../expr/index.ts";
import type { Dialect } from "../platform/ports.ts";
import {
  compileTemplateNodes, createTemplateRuntime, parseTemplate, plainText, timezoneOf,
  type TemplateFn, type TemplateRuntime, type TemplateTarget,
} from "../template/index.ts";
import { compileExpression, compileIssue, compileTextTemplate, stepScope, type ScopeNames } from "./exprcheck.ts";
import type { StepEntry } from "./graph.ts";
import type { FormulaOpDecl, IssueAt, ProtocolDoc, SortKey, StepBodyOf, StepNode } from "./model.ts";
import type { BodyPlan, FormulaOpPlan, HttpRendered, ProductPlan, ResolvedPolicies, SortKeyPlan } from "./plan.ts";
import type { CheckEnv } from "./rules.ts";
import { compileSql, type SqlInput } from "./sql.ts";
import { extractSqlRefs } from "./sqlrefs.ts";

/** 一次编译的共享状态：协议、环境、运行策略，以及编译过程中报出的问题。 */
export interface CompileContext {
  doc: ProtocolDoc;
  env: CheckEnv;
  policies: ResolvedPolicies;
  sqlInputs: SqlInput[];
  issues: Issue[];
}

/** 出了问题的位置上放的函数：一调用就抛出那条问题，免得带着错误的结果往下走。 */
function broken(issue: Issue): ExprFn {
  const error = new DspError(issue);
  return () => {
    throw error;
  };
}

/** 编译一段表达式。 */
export function expression(source: string, scope: ScopeNames, where: IssueAt, what: string, ctx: CompileContext): ExprFn {
  const check = compileExpression(source, scope, where, what);
  if (check.fn !== undefined) return check.fn;
  ctx.issues.push(...check.issues);
  return broken(check.issues[0] ?? { code: "EXPR", message: `${what}无法编译`, ...where });
}

/** 编译一段文本模板，按目标转义。 */
export function text(source: string, target: TemplateTarget, scope: ScopeNames, where: IssueAt, what: string, ctx: CompileContext): TemplateFn {
  const check = compileTextTemplate(source, target, where, what, scope.names);
  if (check.fn !== undefined) return check.fn;
  ctx.issues.push(...check.issues);
  return broken(check.issues[0] ?? { code: "EXPR", message: `${what}无法编译`, ...where }) as unknown as TemplateFn;
}

/**
 * 编译一处“可以是表达式、也可以是模板”的取值（调用实参、定时入参）：
 * 整段正好是一个 {{ 表达式 }} 时取表达式的值（数字还是数字、表格还是行数组），否则按文本模板渲染成字符串。
 */
export function value(source: string, scope: ScopeNames, where: IssueAt, what: string, ctx: CompileContext): ExprFn {
  const single = /^\{\{\s*([^{}]*?)\s*\}\}$/.exec(source.trim());
  if (single !== null && !/^#/.test(single[1] ?? "")) return expression(single[1] ?? "", scope, where, what, ctx);
  return text(source, "none", scope, where, what, ctx);
}

/** 地址模板：每个 {{ }} 的取值按 URL 编码后放进地址，防止入参里的 /、?、# 改变路径与查询串。 */
function url(source: string, scope: ScopeNames, where: IssueAt, what: string, ctx: CompileContext): TemplateFn {
  const base = createTemplateRuntime({ allowedNames: scope.names }, "none");
  const runtime: TemplateRuntime = { ...base, stringify: (raw, _source, scopeAt) => encodeURIComponent(plainText(raw, timezoneOf(scopeAt))) };
  try {
    return compileTemplateNodes(parseTemplate(source), runtime);
  } catch (error) {
    const issue = compileIssue(error, "TEMPLATE_COMPILE", what, where);
    ctx.issues.push(issue);
    return broken(issue) as unknown as TemplateFn;
  }
}

function sortKeys(keys: readonly SortKey[]): SortKeyPlan[] {
  return keys.map((key) => {
    const plan: SortKeyPlan = { field: key.field, desc: key.desc };
    if (key.direction !== undefined) plan.direction = key.direction;
    return plan;
  });
}

const DIALECTS: readonly Dialect[] = ["mysql", "opengauss", "postgres", "hive"];

// ───────────── 各工具的正文 ─────────────

function sqlBody(step: StepNode, body: StepBodyOf<"sql">, scope: ScopeNames, ctx: CompileContext): Extract<BodyPlan, { kind: "sql" }> {
  const datasource = step.datasource ?? "";
  const registered = ctx.env.datasources.get(datasource);
  const declared = registered?.dialect;
  const dialect: Dialect = (DIALECTS as readonly string[]).includes(declared ?? "") ? (declared as Dialect) : "mysql";
  const where: IssueAt = { path: body.path, line: body.line, stepId: step.id };
  const refs = extractSqlRefs(body.sql, ctx.env.registeredTables);
  let renderSql: ExprFn;
  try {
    renderSql = compileSql(body.sql, ctx.sqlInputs, where, { dialect, allowedNames: scope.names });
  } catch (error) {
    const issue = error instanceof DspError ? error.toIssue() : { code: "SQL" as const, message: `SQL 模板无法编译：${String(error)}`, ...where };
    ctx.issues.push(issue);
    renderSql = broken(issue);
  }
  const outputColumns = body.query === undefined ? [] : body.query.columns.map((col) => col.name).filter((name) => name !== "");
  return {
    kind: "sql",
    renderSql,
    dialect,
    datasource,
    maxRows: step.maxRows ?? ctx.policies.maxRows,
    onTruncate: step.onTruncate,
    tables: refs.tables,
    columns: refs.columns,
    ...(outputColumns.length === 0 ? {} : { outputColumns }),
    ...(registered?.maxRows === undefined ? {} : { datasourceMaxRows: registered.maxRows }),
    ...(registered?.requiresSqlRewrite === true ? { requiresSqlRewrite: true } : {}),
  };
}

function formulaBody(step: StepNode, body: StepBodyOf<"formula">, scope: ScopeNames, ctx: CompileContext): Extract<BodyPlan, { kind: "formula" }> {
  // 行内表达式的作用域：能引用本步骤作用域里的名字，另外还能引用当前行的列名（编译期不核对）。
  const row: ScopeNames = { names: scope.names, rowFields: true };
  const at = (op: FormulaOpDecl): IssueAt => ({ path: op.path, line: op.line, stepId: step.id });
  // 声明里的 path、line 不带进计划：运行期的错误位置按步骤给。
  const ops: FormulaOpPlan[] = body.ops.map((op): FormulaOpPlan => {
    switch (op.op) {
      case "select":
        return { op: "select", cols: op.cols.map((col) => (col.as === undefined ? { name: col.name } : { name: col.name, as: col.as })) };
      case "filter":
        return { op: "filter", where: expression(op.where, row, at(op), "filter 的条件", ctx) };
      case "derive": {
        // 窗口函数 rank、denseRank、rowNumber 不需要表达式：正文留空时不编译，缺表达式的由工具层在运行期报错。
        const blank = op.func !== undefined && op.expr.trim() === "";
        const plan: Extract<FormulaOpPlan, { op: "derive" }> = { op: "derive", name: op.name };
        if (!blank) plan.expr = expression(op.expr, row, at(op), `派生列 "${op.name}" 的表达式`, ctx);
        if (op.func !== undefined) plan.func = op.func;
        if (op.partitionBy !== undefined) plan.partitionBy = [...op.partitionBy];
        if (op.orderBy !== undefined) plan.orderBy = sortKeys(op.orderBy);
        if (op.offset !== undefined) plan.offset = op.offset;
        return plan;
      }
      case "join":
        return { op: "join", left: op.left, right: op.right, on: [...op.on], type: op.type, cardinality: op.cardinality };
      case "aggregate":
        return {
          op: "aggregate",
          by: [...op.by],
          columns: op.columns.map((column) => {
            const plan: Extract<FormulaOpPlan, { op: "aggregate" }>["columns"][number] = { func: column.func, as: column.as };
            if (column.field !== undefined) plan.field = column.field;
            if (column.orderBy !== undefined) plan.orderBy = sortKeys(column.orderBy);
            return plan;
          }),
        };
      case "sort":
        return { op: "sort", by: sortKeys(op.by) };
      case "pivot":
        return { op: "pivot", rows: [...op.rows], columns: op.columns, value: op.value, agg: op.agg };
      case "unpivot":
        return { op: "unpivot", columns: [...op.columns], name: op.name, value: op.value };
      case "limit": {
        const plan: Extract<FormulaOpPlan, { op: "limit" }> = { op: "limit", count: op.count };
        if (op.offset !== undefined) plan.offset = op.offset;
        return plan;
      }
      case "union":
        return { op: "union", with: [...op.with] };
      default: {
        const plan: Extract<FormulaOpPlan, { op: "unnest" }> = { op: "unnest" };
        if (op.field !== undefined) plan.field = op.field;
        return plan;
      }
    }
  });
  return { kind: "formula", ops };
}

/** http：地址、请求参数、请求头、请求正文都是模板；运行时拼成一个请求描述。 */
function httpBody(step: StepNode, body: StepBodyOf<"http">, scope: ScopeNames, ctx: CompileContext): Extract<BodyPlan, { kind: "http" }> {
  const { request } = body;
  const place = (node: { path: string; line: number }): IssueAt => ({ path: node.path, line: node.line, stepId: step.id });
  const renderUrl = url(request.url, scope, place(request), `步骤 "${step.id}" 的请求地址`, ctx);
  const params = request.params.map((param) => ({ name: param.name, fn: text(param.value, "none", scope, place(param), `请求参数 ${param.name}`, ctx) }));
  const headers = request.headers.map((header) => ({ name: header.name, fn: text(header.value, "none", scope, place(header), `请求头 ${header.name}`, ctx) }));
  const bodyFn = body.body === undefined ? undefined : text(body.body.text, "none", scope, place(body.body), `步骤 "${step.id}" 的请求正文`, ctx);
  const media = body.body?.media ?? "application/json";
  const effect: "read" | "write" = request.effect ?? "read";
  const render: ExprFn = (scopeAt) => {
    const search = new URLSearchParams();
    for (const param of params) {
      const rendered = param.fn(scopeAt).trim();
      if (rendered !== "") search.append(param.name, rendered);
    }
    const query = search.toString();
    const base = renderUrl(scopeAt);
    const out: HttpRendered = {
      method: request.method,
      url: query === "" ? base : `${base}${base.includes("?") ? "&" : "?"}${query}`,
      headers: Object.fromEntries(headers.map((header) => [header.name, header.fn(scopeAt).trim()])),
      effect,
    };
    if (bodyFn !== undefined) out.body = { media, text: bodyFn(scopeAt) };
    return out;
  };
  const plan: Extract<BodyPlan, { kind: "http" }> = { kind: "http", render, effect };
  if (body.auth !== undefined) {
    const auth: NonNullable<typeof plan.auth> = { cred: body.auth.cred };
    if (body.auth.header !== undefined) auth.header = body.auth.header;
    plan.auth = auth;
  }
  return plan;
}

const TEXT_TARGETS: Readonly<Record<string, TemplateTarget>> = { md: "md", html: "html", txt: "txt" };

/** render：文本目标只带模板原文（文本渲染工具按装配时的版式与文件地址编译）；图表等交给渲染端口的模板在这里编译成文本。 */
function renderBody(step: StepNode, body: StepBodyOf<"render">, scope: ScopeNames, ctx: CompileContext): Extract<BodyPlan, { kind: "render" }> {
  const to = (step.to ?? "").trim().toLowerCase();
  const plan: Extract<BodyPlan, { kind: "render" }> = { kind: "render", to, options: { ...body.options } };
  if (body.template !== undefined) {
    plan.template = body.template;
    const where: IssueAt = { path: step.path, line: step.line, stepId: step.id };
    const compiled = text(body.template, TEXT_TARGETS[to] ?? "none", scope, where, "render 步骤的模板", ctx);
    if (TEXT_TARGETS[to] === undefined) plan.renderTemplate = compiled;
  }
  if (body.sheets !== undefined) {
    plan.sheets = body.sheets.map((sheet) => {
      const compiled: NonNullable<typeof plan.sheets>[number] = { name: sheet.name, from: sheet.from };
      if (sheet.columns !== undefined) compiled.columns = sheet.columns;
      if (sheet.formats !== undefined) compiled.formats = sheet.formats;
      return compiled;
    });
  }
  return plan;
}

/** 按工具编译步骤正文。正文元素缺失时（kind 为 none）按各工具的空正文处理：形状问题已由校验报出。 */
export function compileBody(step: StepNode, entry: StepEntry, ctx: CompileContext): { body: BodyPlan; outs: ProductPlan[] } {
  const scope = stepScope(step, entry);
  const at = (node: { path: string; line: number }): IssueAt => ({ path: node.path, line: node.line, stepId: step.id });
  const body = step.body;
  let plan: BodyPlan;
  if (body.kind === "sql") plan = sqlBody(step, body, scope, ctx);
  else if (body.kind === "formula") plan = formulaBody(step, body, scope, ctx);
  else if (body.kind === "expr") plan = { kind: "expr", expr: expression(body.expr, scope, at(body), `步骤 "${step.id}" 的表达式`, ctx) };
  else if (body.kind === "script") {
    const script: Extract<BodyPlan, { kind: "script" }> = { kind: "script", lang: body.lang, code: body.code, capabilities: [...body.capabilities], libs: [...body.libs] };
    if (body.memoryMb !== undefined) script.memoryMb = body.memoryMb;
    plan = script;
  } else if (body.kind === "http") plan = httpBody(step, body, scope, ctx);
  else if (body.kind === "render") plan = renderBody(step, body, scope, ctx);
  else if (body.kind === "llm") {
    const llm: Extract<BodyPlan, { kind: "llm" }> = { kind: "llm", renderPrompt: text(body.prompt, "none", scope, at(body), `步骤 "${step.id}" 的提示词`, ctx) };
    if (body.model !== undefined) llm.model = body.model;
    if (body.maxTokens !== undefined) llm.maxTokens = body.maxTokens;
    plan = llm;
  } else if (body.kind === "protocol") {
    const args = body.args.map((arg) => ({ name: arg.name, fn: value(arg.value, scope, at(arg), `调用实参 ${arg.name}`, ctx) }));
    const call: Extract<BodyPlan, { kind: "protocol" }>["call"] = { id: body.call.id };
    if (body.call.version !== undefined) call.version = body.call.version;
    if (body.call.alias !== undefined) call.alias = body.call.alias;
    plan = { kind: "protocol", call, renderArgs: (scopeAt) => Object.fromEntries(args.map((arg) => [arg.name, arg.fn(scopeAt)])) };
  } else {
    // 没有正文元素：给一个只报错的正文，运行到这一步时提示协议不完整。
    const issue: Issue = { code: "SCHEMA", message: `步骤 "${step.id}" 没有正文元素`, hint: "按工具补上正文：sql 写 <sql>，expr 写 <expr>，formula 写算子……", ...at(step) };
    ctx.issues.push(issue);
    plan = { kind: "expr", expr: broken(issue) };
  }
  const outs: ProductPlan[] = step.outs.map((out) => {
    const product: ProductPlan = { name: out.name };
    if (out.type !== undefined) product.type = out.type;
    if (out.media !== undefined) product.media = out.media;
    if (out.fields !== undefined) product.fields = out.fields;
    if (out.source !== undefined) product.source = out.source;
    return product;
  });
  return { body: plan, outs };
}
