// 协议模块统一导出：类型模型、加载、结构检查、引用与依赖图、SQL 表列提取、语义规则、完整校验与编译。
//
// 对外入口：
//   loadProtocol(xml)                      XML → 模型 + 形状问题
//   checkRules(doc, env)                   只做语义规则
//   validateProtocol(doc, env)             结构检查 + 语义规则
//   validateAll(doc, env)                  完整校验：结构、语义规则、表达式与模板（含 SQL 模板）
//   compileProtocol(doc, env)              完整校验通过后 → 编译计划；有错误即抛 DspError

export type {
  AggregateFunc, ApiDecl, BindingKind, BuiltinTool, ChooseBranch, ChooseNode, DeliverDecl, Delivery, Effect, ErrorPolicy,
  ExecMode, ExposeDecl, FlowNode, FormulaOpDecl, FormulaOpDeclOf, ForEachNode, HttpAuthDecl, HttpBodyDecl, HttpMethod,
  HttpRequestDecl, InputParam, IntentDecl, JoinKind, Masking, McpDecl, MetaDecl, NamedText, OnSemanticChange, OutputDecl,
  ParallelBranch, ParallelNode, ParamType, PathKey, PivotAgg, Policies, ProductDecl, Provenance, ProvenanceSource,
  ProtocolCallDecl, ProtocolDoc, Rate, RepeatNode, ScheduleDecl, SemanticBinding, SheetDecl, SortKey, StepBody,
  StepBodyElement, StepBodyOf, StepInput, StepNode, TestExpect, TestCase, TruncatePolicy, WindowFunc,
} from "./model.ts";
export {
  BUILTIN_TOOLS, DSP_NAMESPACE, SCHEMA_VERSION, isBuiltinTool, makeIssue, parseDuration, parseFields, parseMemoryMb, parseRate,
  parseSortKeys, pathOf, ruleOf, splitList,
} from "./model.ts";
export type { IssueAt } from "./model.ts";
export { detailOf } from "../core/errors.ts";
export type { LoadResult } from "./load.ts";
export { loadProtocol } from "./load.ts";
export { checkStructure } from "./structure.ts";
export type { GraphResult, StepEntry, StepRelation } from "./graph.ts";
export { allSteps, buildGraph, flowEntries, relate, stepDeps, visibleFrom } from "./graph.ts";
export type { RefCheck, RefProblem, RefResult, RefSite, ResolvedStep } from "./refs.ts";
export { checkRef, resolveRefs } from "./refs.ts";
export type { SqlRefs } from "./sqlrefs.ts";
export { extractSqlRefs, referencedColumns } from "./sqlrefs.ts";
export type { CheckEnv, Rule, RuleContext } from "./rules.ts";
export { checkRules, isRegisteredTable, protocolRisk, validateProtocol } from "./rules.ts";
export type { ExprCheck, ScopeNames } from "./exprcheck.ts";
export {
  BASE_NAMES, checkExpressions, compileExpression, compileIssue, compileTextTemplate, controlScope, inputRefIssues, inputNames, memberPaths,
  references, stepIdsIn, stepScope, templateExpressions,
} from "./exprcheck.ts";
export type { SqlCompileOptions, SqlInput, SqlTemplateCheckOptions, SqlWhere } from "./sql.ts";
export { checkSqlTemplate, compileSql, MAX_SQL_TEXT_LENGTH } from "./sql.ts";
export { validateAll } from "./validate.ts";
export { computeFacts, credentialRefs, DEFAULT_TZ, expressionSources, resolvePolicies } from "./facts.ts";
export type { CompileContext } from "./compile-body.ts";
export { compileProtocol, indexSteps, protocolErrors } from "./compile.ts";
export type {
  BodyPlan, ChoosePlan, ExposePlan, ForEachPlan, FormulaOpPlan, HttpRendered, InputParamPlan, InputType, OutputPlan, ParallelPlan,
  Plan, PlanNode, PlanStep, ProductPlan, ProtocolFacts, RepeatPlan, ResolvedPolicies, Scope, SortKeyPlan, TestCasePlan,
} from "./plan.ts";
export { planSteps } from "./plan.ts";
