// 表达式模块的对外接口：JS 表达式子集，自研解析器编译成闭包执行，绝不使用 eval 或 new Function。
//
//   compileExpr(src, options)   解析并编译成闭包（协议编译期用；名字、函数名、上限都在这里检查）
//   evaluateExpr(ast, scope)    直接对语法树求值
//   parseExpr(src)              只解析，得到语法树
//   collectNames(ast)           表达式引用的根标识符
//   childrenOf(ast)             子节点（遍历语法树用）
//
// 数值一律是 Decimal（十进制定点，18 位小数，38 位有效）；输出 JSON 时用 decimalToJs 或 toJSON。

export type {
  BinaryExpr,
  BinaryOp,
  BooleanLiteral,
  CallExpr,
  CondExpr,
  ExprAst,
  ExprPos,
  Identifier,
  IndexExpr,
  LogicalExpr,
  LogicalOp,
  MemberExpr,
  NullLiteral,
  NumberLiteral,
  ObjectLiteral,
  ObjectProperty,
  StringLiteral,
  UnaryExpr,
  UnaryOp,
} from "./ast.ts";
export { Decimal, decimalToJs, isDecimal, toDecimal } from "./decimal.ts";
export type { ExprCompileOptions, ExprFn } from "./compile.ts";
export { DEFAULT_MAX_DEPTH, DEFAULT_MAX_NODES, compileExpr, evaluateExpr } from "./compile.ts";
export type { ExprErrorInfo } from "./errors.ts";
export { ExprError } from "./errors.ts";
export { builtinFunctions } from "./functions.ts";
export { astToString, parseExpr } from "./parser.ts";
export type { FunctionDef, Scope } from "./values.ts";
export { childrenOf, collectNames, FORBIDDEN_IDENTIFIERS } from "./ast.ts";
