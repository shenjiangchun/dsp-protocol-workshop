// 语法树 → 闭包；对外的编译入口。
//
// 编译时一次遍历完成：数节点、量深度、查引用的名字、解析函数名、核对参数个数。
// 这些问题都在编译期报错，带位置与提示。运行期的闭包只引用传入的 scope 与已解析好的函数，
// 不再做字符串查找，也不碰任何全局对象。

import type { ExprAst, ExprPos } from "./ast.ts";
import { ExprError } from "./errors.ts";
import { builtinFunctions } from "./functions.ts";
import { parseExpr } from "./parser.ts";
import {
  binaryOp,
  callFunction,
  checkArity,
  defineKey,
  indexAt,
  isTruthy,
  lookupName,
  memberOf,
  normalize,
  unaryOp,
  type FunctionDef,
  type Scope,
} from "./values.ts";

export type { Scope, FunctionDef } from "./values.ts";

/** 编译后的表达式：对作用域求值，返回值。 */
export type ExprFn = (scope: Scope) => unknown;

export interface ExprCompileOptions {
  /** 语法树节点数上限，默认 200。 */
  maxNodes?: number;
  /** 嵌套深度上限，默认 12。单个字面量或名字是 1 层。 */
  maxDepth?: number;
  /** 给了它，引用不在其中的名字就是编译错误。 */
  allowedNames?: ReadonlySet<string>;
  /** 在内置函数之外追加的函数；与内置同名时以它为准（模板助手的 date 就是这种情况）。 */
  extraFunctions?: ReadonlyMap<string, FunctionDef>;
}

export const DEFAULT_MAX_NODES = 200;
export const DEFAULT_MAX_DEPTH = 12;

/** 解析并编译成闭包。语法、上限、名字、函数名的问题都在这里抛 ExprError。 */
export function compileExpr(src: string, options: ExprCompileOptions = {}): ExprFn {
  return compileAst(parseExpr(src), options);
}

/** 对已有的语法树编译。 */
export function compileAst(ast: ExprAst, options: ExprCompileOptions = {}): ExprFn {
  const functions =
    options.extraFunctions === undefined ? builtinFunctions : new Map<string, FunctionDef>([...builtinFunctions, ...options.extraFunctions]);
  const allowed = options.allowedNames;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  let count = 0;

  const emit = (node: ExprAst, depth: number): ExprFn => {
    count += 1;
    const pos: ExprPos = { line: node.line, column: node.column };
    if (count > maxNodes) {
      throw new ExprError("LIMIT", `表达式过于复杂：${count} 个节点，超过上限 ${maxNodes}`, {
        ...pos,
        hint: "把表达式拆成多个步骤，先算出中间结果再引用",
      });
    }
    if (depth > maxDepth) {
      throw new ExprError("LIMIT", `表达式嵌套过深：${depth} 层，超过上限 ${maxDepth}`, {
        ...pos,
        hint: "把表达式拆成多个步骤，先算出中间结果再引用",
      });
    }
    switch (node.type) {
      case "number":
      case "string":
      case "boolean":
        return () => node.value;
      case "null":
        return () => null;
      case "ident": {
        const name = node.name;
        if (allowed !== undefined && !allowed.has(name)) throw unknownName(name, allowed, pos);
        return (scope) => lookupName(scope, name, pos);
      }
      case "member": {
        const object = emit(node.object, depth + 1);
        const key = node.property;
        return (scope) => memberOf(object(scope), key, pos);
      }
      case "index": {
        const object = emit(node.object, depth + 1);
        const index = emit(node.index, depth + 1);
        return (scope) => indexAt(object(scope), index(scope), pos);
      }
      case "call": {
        const def = functions.get(node.callee);
        if (def === undefined) throw unknownFunction(node.callee, functions, pos);
        checkArity(def, node.callee, node.args.length, pos);
        const args = node.args.map((arg) => emit(arg, depth + 1));
        return (scope) => callFunction(def, node.callee, args.map((arg) => arg(scope)), scope, pos);
      }
      case "unary": {
        const argument = emit(node.argument, depth + 1);
        const op = node.op;
        return (scope) => unaryOp(op, argument(scope), pos);
      }
      case "binary": {
        const left = emit(node.left, depth + 1);
        const right = emit(node.right, depth + 1);
        const op = node.op;
        return (scope) => binaryOp(op, left(scope), right(scope), pos);
      }
      case "logical": {
        const left = emit(node.left, depth + 1);
        const right = emit(node.right, depth + 1);
        const op = node.op;
        // && 与 || 返回操作数本身；?? 左侧为空时取右侧。
        if (op === "&&") {
          return (scope) => {
            const l = left(scope);
            return isTruthy(l) ? right(scope) : normalize(l);
          };
        }
        if (op === "||") {
          return (scope) => {
            const l = left(scope);
            return isTruthy(l) ? normalize(l) : right(scope);
          };
        }
        return (scope) => {
          const l = normalize(left(scope));
          return l === null ? right(scope) : l;
        };
      }
      case "cond": {
        const test = emit(node.test, depth + 1);
        const consequent = emit(node.consequent, depth + 1);
        const alternate = emit(node.alternate, depth + 1);
        return (scope) => (isTruthy(test(scope)) ? consequent(scope) : alternate(scope));
      }
      case "array": {
        const elements = node.elements.map((element) => emit(element, depth + 1));
        return (scope) => elements.map((element) => element(scope));
      }
      case "object": {
        const properties = node.properties.map((property) => ({ key: property.key, value: emit(property.value, depth + 1) }));
        return (scope) => {
          const out: Record<string, unknown> = {};
          for (const property of properties) defineKey(out, property.key, property.value(scope));
          return out;
        };
      }
    }
  };

  return emit(ast, 1);
}

/** 直接对语法树求值（树遍历，只用内置函数）。与编译后的闭包遵循同一套取值规则。 */
export function evaluateExpr(ast: ExprAst, scope: Scope): unknown {
  try {
    return evalNode(ast, scope);
  } catch (error) {
    // 语法树是调用方给的，可能深到把调用栈撑爆；调用栈溢出按上限错误报告，而不是漏出一个 RangeError。
    if (error instanceof RangeError && /call stack/i.test(error.message)) {
      throw new ExprError("LIMIT", "表达式嵌套过深，无法直接求值", { hint: "请用 compileExpr 编译，它会按 maxDepth 检查嵌套深度" }, { cause: error });
    }
    throw error;
  }
}

function evalNode(ast: ExprAst, scope: Scope): unknown {
  switch (ast.type) {
    case "number":
    case "string":
    case "boolean":
      return ast.value;
    case "null":
      return null;
    case "ident":
      return lookupName(scope, ast.name, ast);
    case "member":
      return memberOf(evalNode(ast.object, scope), ast.property, ast);
    case "index":
      return indexAt(evalNode(ast.object, scope), evalNode(ast.index, scope), ast);
    case "call": {
      const def = builtinFunctions.get(ast.callee);
      if (def === undefined) throw unknownFunction(ast.callee, builtinFunctions, ast);
      return callFunction(def, ast.callee, ast.args.map((arg) => evalNode(arg, scope)), scope, ast);
    }
    case "unary":
      return unaryOp(ast.op, evalNode(ast.argument, scope), ast);
    case "binary":
      return binaryOp(ast.op, evalNode(ast.left, scope), evalNode(ast.right, scope), ast);
    case "logical": {
      const left = evalNode(ast.left, scope);
      if (ast.op === "&&") return isTruthy(left) ? evalNode(ast.right, scope) : normalize(left);
      if (ast.op === "||") return isTruthy(left) ? normalize(left) : evalNode(ast.right, scope);
      const first = normalize(left);
      return first === null ? evalNode(ast.right, scope) : first;
    }
    case "cond":
      return isTruthy(evalNode(ast.test, scope)) ? evalNode(ast.consequent, scope) : evalNode(ast.alternate, scope);
    case "array":
      return ast.elements.map((element) => evalNode(element, scope));
    case "object": {
      const out: Record<string, unknown> = {};
      for (const property of ast.properties) defineKey(out, property.key, evalNode(property.value, scope));
      return out;
    }
  }
}

function unknownName(name: string, allowed: ReadonlySet<string>, pos: ExprPos): ExprError {
  const names = [...allowed];
  const shown = names.slice(0, 20).map((n) => `"${n}"`).join("、");
  const hint = shown === "" ? "这个表达式不能引用任何名字，只能用字面量与函数" : `可用的名字：${shown}${names.length > 20 ? " 等" : ""}`;
  return new ExprError("EXPR", `引用了作用域里没有的名字 "${name}"`, { ...pos, hint });
}

function unknownFunction(name: string, functions: ReadonlyMap<string, FunctionDef>, pos: ExprPos): ExprError {
  const registered = [...functions.keys()].sort();
  const near = nearest(name, registered, 3).join("、");
  const sameIgnoringCase = registered.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  const hint =
    sameIgnoringCase === undefined
      ? `相近的已登记函数：${near}`
      : `函数名区分大小写，是否想写 ${sameIgnoringCase}？相近的已登记函数：${near}`;
  return new ExprError("EXPR", `未登记的函数 "${name}"`, { ...pos, hint });
}

/** 编辑距离最小的前 count 个名字；距离相同时按字母序。 */
function nearest(name: string, candidates: readonly string[], count: number): string[] {
  return candidates
    .map((candidate) => ({ candidate, distance: editDistance(name, candidate) }))
    .sort((a, b) => a.distance - b.distance || (a.candidate < b.candidate ? -1 : 1))
    .slice(0, count)
    .map((entry) => entry.candidate);
}

function editDistance(a: string, b: string): number {
  const width = b.length + 1;
  let previous = new Uint32Array(width);
  for (let j = 0; j < width; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    const current = new Uint32Array(width);
    current[0] = i;
    for (let j = 1; j < width; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1);
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
