// <query>：sql 步骤的声明式写法。对外只有四个口子，协议模块（protocol）用它们完成加载、校验与转写。
//
//   checkQuery(query, { dialect, columns })   校验，返回 QUERY_… 问题
//   toSql(query, { dialect, maxRows })        转写成 SQL 模板
//   exprToSql(source, { dialect, resolveName })  单独把一段表达式翻成 SQL
//   dialectOf(方言)                            取方言档案
//
// 这个模块不依赖 protocol：protocol 依赖它。

export type {
  AggFunc, CmpOp, Grain, QueryAgg, QueryAt, QueryBucket, QueryColumn, QueryCmp, QueryCond, QueryCondExpr, QueryDecl, QueryDim, QueryGroup,
  QueryProblem, QueryRange, QuerySort, QueryWin, WinFunc,
} from "./ast.ts";
export { isGroup } from "./ast.ts";
export { checkQuery } from "./check.ts";
export type { CheckOptions } from "./check.ts";
export { dialectOf } from "./dialect.ts";
export type { SqlDialect } from "./dialect.ts";
export { exprToSql } from "./expr-sql.ts";
export type { SqlExprContext, SqlExprResult } from "./expr-sql.ts";
export { DEFAULT_MAX_ROWS, toSql } from "./sql.ts";
export type { LowerOptions } from "./sql.ts";
