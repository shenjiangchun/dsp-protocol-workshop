// 表达式的语法树。每个节点都带它在源码里的起始位置（行与列从 1 开始），
// 运行期的错误才能指到出错的那段表达式上。括号不进语法树。

import type { Decimal } from "./decimal.ts";

export type BinaryOp = "+" | "-" | "*" | "/" | "%" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "===" | "!==";
export type LogicalOp = "&&" | "||" | "??";
export type UnaryOp = "!" | "-" | "+";

/** 源码里的一个位置：行与列都从 1 开始。 */
export interface ExprPos {
  line: number;
  column: number;
}

export interface NumberLiteral extends ExprPos {
  type: "number";
  /** 字面量按十进制文本原样解析，超过 18 位小数的部分在解析时半偶舍入。 */
  value: Decimal;
}

export interface StringLiteral extends ExprPos {
  type: "string";
  value: string;
}

export interface BooleanLiteral extends ExprPos {
  type: "boolean";
  value: boolean;
}

export interface NullLiteral extends ExprPos {
  type: "null";
}

export interface Identifier extends ExprPos {
  type: "ident";
  name: string;
}

export interface MemberExpr extends ExprPos {
  type: "member";
  object: ExprAst;
  property: string;
  /** 写法是 "?."。成员访问本身对空值安全，所以它与 "." 的结果相同。 */
  optional: boolean;
}

export interface IndexExpr extends ExprPos {
  type: "index";
  object: ExprAst;
  index: ExprAst;
  /** 写法是 "?.[…]"。 */
  optional: boolean;
}

/** 函数调用：只能用已登记的函数名，参数在调用前全部求值。 */
export interface CallExpr extends ExprPos {
  type: "call";
  callee: string;
  args: ExprAst[];
}

export interface UnaryExpr extends ExprPos {
  type: "unary";
  op: UnaryOp;
  argument: ExprAst;
}

/** 算术、比较、相等：两侧都先求值。 */
export interface BinaryExpr extends ExprPos {
  type: "binary";
  op: BinaryOp;
  left: ExprAst;
  right: ExprAst;
}

/** &&、||、??：短路，返回操作数本身。 */
export interface LogicalExpr extends ExprPos {
  type: "logical";
  op: LogicalOp;
  left: ExprAst;
  right: ExprAst;
}

export interface CondExpr extends ExprPos {
  type: "cond";
  test: ExprAst;
  consequent: ExprAst;
  alternate: ExprAst;
}

export interface ArrayLiteral extends ExprPos {
  type: "array";
  elements: ExprAst[];
}

export interface ObjectProperty {
  key: string;
  value: ExprAst;
}

/** 键只能是标识符或字符串字面量；不支持简写与计算键。 */
export interface ObjectLiteral extends ExprPos {
  type: "object";
  properties: ObjectProperty[];
}

export type ExprAst =
  | NumberLiteral
  | StringLiteral
  | BooleanLiteral
  | NullLiteral
  | Identifier
  | MemberExpr
  | IndexExpr
  | CallExpr
  | UnaryExpr
  | BinaryExpr
  | LogicalExpr
  | CondExpr
  | ArrayLiteral
  | ObjectLiteral;

/** 一律拒绝的标识符：它们通向对象原型。 */
export const FORBIDDEN_IDENTIFIERS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * 表达式引用的根标识符：去重，按首次出现的顺序。
 * 成员访问链只取最左边的标识符（a.b.c 取 a）；函数名不算；对象字面量的键不算；下标里的表达式算。
 * 用显式栈遍历：长链式表达式（成千上万个 + 相连）的语法树很深，递归会把调用栈撑爆。
 */
export function collectNames(ast: ExprAst): string[] {
  const names: string[] = [];
  const stack: ExprAst[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (node.type === "ident") {
      if (!names.includes(node.name)) names.push(node.name);
      continue;
    }
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) stack.push(child);
    }
  }
  return names;
}

/** 节点的子节点，按源码里的出现顺序；键名、属性名、函数名不算。 */
export function childrenOf(ast: ExprAst): readonly ExprAst[] {
  switch (ast.type) {
    case "number":
    case "string":
    case "boolean":
    case "null":
    case "ident":
      return NO_CHILDREN;
    case "member":
      return [ast.object];
    case "unary":
      return [ast.argument];
    case "call":
      return ast.args;
    case "array":
      return ast.elements;
    case "object":
      return ast.properties.map((property) => property.value);
    case "index":
      return [ast.object, ast.index];
    case "binary":
    case "logical":
      return [ast.left, ast.right];
    case "cond":
      return [ast.test, ast.consequent, ast.alternate];
  }
}

const NO_CHILDREN: readonly ExprAst[] = [];

/** 语法树里的节点个数。 */
export function countNodes(ast: ExprAst): number {
  let total = 0;
  const stack: ExprAst[] = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    total += 1;
    for (const child of childrenOf(node)) stack.push(child);
  }
  return total;
}

/** 嵌套深度：单个字面量或标识符为 1，每多一层运算、成员访问或下标加 1。 */
export function depthOf(ast: ExprAst): number {
  let deepest = 0;
  const stack: [node: ExprAst, depth: number][] = [[ast, 1]];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) continue;
    const [node, depth] = frame;
    if (depth > deepest) deepest = depth;
    for (const child of childrenOf(node)) stack.push([child, depth + 1]);
  }
  return deepest;
}
