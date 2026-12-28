/**
 * 表达式翻成 SQL。<agg> 的正文（如 数量 * 单价）与 <cond> 用协议的表达式语法写，这里把它翻成四种方言通吃的 SQL 片段。
 *
 * 只接受能一一对应到 SQL 的那部分语法：字面量、列名、inputs.名、算术、比较、逻辑、三元（翻成 CASE）、白名单里的函数。
 * 入参的值仍然写成模板占位符 {{ inputs.名 }}：渲染时由 SQL 模板按入参的类型写成字面量，不在这里拼。
 *
 * 两处刻意统一：相除先把左边的数转成定点小数，再对除数做 NULLIF，这样四种方言都不取整、除零得 NULL 而不是报错。
 */
import type { ExprAst } from "../expr/ast.ts";
import { ExprError } from "../expr/errors.ts";
import { parseExpr } from "../expr/parser.ts";
import type { SqlDialect } from "./dialect.ts";
import type { QueryProblem } from "./ast.ts";

/** 表达式里的名字怎么变成 SQL：表列直接写列名；聚合之后的条件写输出列名。不认识时返回 undefined。 */
export interface SqlExprContext {
  dialect: SqlDialect;
  resolveName: (name: string) => string | undefined;
}

export interface SqlExprResult {
  /** 翻出来的 SQL 片段；有问题时没有。 */
  sql?: string;
  /** 引用到的列名（不含 inputs）。 */
  names: string[];
  /** 引用到的入参名。 */
  inputs: string[];
  problem?: QueryProblem;
}

/** 能翻成 SQL 的函数：参数个数的范围。 */
const SQL_FUNCTIONS: Readonly<Record<string, readonly [number, number]>> = {
  abs: [1, 1], round: [1, 2], floor: [1, 1], ceil: [1, 1], coalesce: [1, Infinity],
  lower: [1, 1], upper: [1, 1], trim: [1, 1], substr: [2, 3], concat: [1, Infinity], replace: [3, 3], len: [1, 1],
};

/** 字符串字面量：单引号写成两个。含模板标记的拒绝，否则会被后面的模板渲染误读。 */
function stringLiteral(value: string): string | undefined {
  if (value.includes("{{")) return undefined;
  return `'${value.replace(/'/g, "''")}'`;
}

/** 表达式翻成 SQL。语法错误、用了翻不了的语法或未知的名字时，结果里带 problem。 */
export function exprToSql(source: string, ctx: SqlExprContext): SqlExprResult {
  let ast: ExprAst;
  try {
    ast = parseExpr(source);
  } catch (error) {
    return {
      names: [], inputs: [],
      problem: {
        rule: "QUERY_EXPR", message: `表达式有语法错误：${error instanceof Error ? error.message : String(error)}`,
        hint: error instanceof ExprError && error.hint !== undefined ? error.hint : "检查括号、引号与运算符；入参写成 inputs.名",
        path: "", line: error instanceof ExprError ? error.line : 0, column: error instanceof ExprError ? error.column : undefined,
      },
    };
  }
  const names = new Set<string>();
  const inputs = new Set<string>();
  let problem: QueryProblem | undefined;
  const fail = (message: string, hint: string, at: ExprAst): string => {
    problem ??= { rule: "QUERY_EXPR", message, hint, path: "", line: at.line };
    return "NULL";
  };

  const walk = (node: ExprAst): string => {
    switch (node.type) {
      case "number":
        return node.value.toString();
      case "string": {
        const literal = stringLiteral(node.value);
        return literal === undefined ? fail("表达式里的字符串含有模板标记 {{", "把 {{ }} 从字符串里去掉；入参的值用 inputs.名 引用", node) : literal;
      }
      case "boolean":
        return node.value ? "TRUE" : "FALSE";
      case "null":
        return "NULL";
      case "ident": {
        const sql = ctx.resolveName(node.name);
        if (sql === undefined) return fail(`表达式里的名字 "${node.name}" 不是这张表的列`, "只能用表里登记过的列；入参写成 inputs.名", node);
        names.add(node.name);
        return sql;
      }
      case "member": {
        if (node.object.type !== "ident" || node.object.name !== "inputs") {
          return fail(`表达式里的 "${node.object.type === "ident" ? node.object.name : "…"}.${node.property}" 翻不成 SQL`, "只支持 inputs.名；列的属性不能在这里取", node);
        }
        inputs.add(node.property);
        return `{{ inputs.${node.property} }}`;
      }
      case "unary": {
        const inner = walk(node.argument);
        return node.op === "!" ? `NOT (${inner})` : node.op === "-" ? `-(${inner})` : `(${inner})`;
      }
      case "binary": {
        const left = walk(node.left);
        const right = walk(node.right);
        if (node.op === "/") return `(CAST(${left} AS DECIMAL(38, 10)) / NULLIF(${right}, 0))`;
        const operator = node.op === "===" ? "=" : node.op === "==" ? "=" : node.op === "!==" ? "<>" : node.op === "!=" ? "<>" : node.op;
        return `(${left} ${operator} ${right})`;
      }
      case "logical": {
        const left = walk(node.left);
        const right = walk(node.right);
        if (node.op === "??") return `COALESCE(${left}, ${right})`;
        return `(${left} ${node.op === "&&" ? "AND" : "OR"} ${right})`;
      }
      case "cond":
        return `CASE WHEN ${walk(node.test)} THEN ${walk(node.consequent)} ELSE ${walk(node.alternate)} END`;
      case "call": {
        const arity = SQL_FUNCTIONS[node.callee];
        if (arity === undefined) {
          return fail(`函数 ${node.callee} 翻不成 SQL`, `能用的函数：${Object.keys(SQL_FUNCTIONS).join("、")}；聚合写在 <agg> 的 func 上`, node);
        }
        if (node.args.length < arity[0] || node.args.length > arity[1]) {
          return fail(`函数 ${node.callee} 在这里需要 ${arity[0] === arity[1] ? String(arity[0]) : `${arity[0]} 到 ${arity[1] === Infinity ? "多" : String(arity[1])}`} 个参数，实际是 ${node.args.length} 个`, "按函数的参数个数改", node);
        }
        const args = node.args.map(walk);
        const name = node.callee;
        if (name === "len") return ctx.dialect.charLength(args[0] ?? "NULL");
        return `${name === "substr" ? "SUBSTR" : name.toUpperCase()}(${args.join(", ")})`;
      }
      default:
        return fail(`这种写法（${node.type === "index" ? "下标" : "对象或数组字面量"}）翻不成 SQL`, "SQL 里只用列、入参与函数", node);
    }
  };

  const sql = walk(ast);
  const result: SqlExprResult = { names: [...names], inputs: [...inputs] };
  if (problem === undefined) result.sql = sql;
  else result.problem = problem;
  return result;
}
