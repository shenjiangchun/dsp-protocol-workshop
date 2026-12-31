// 表达式的语法分析：递归下降加优先级爬升。产生式见 design 002 的“表达式”一节：
//
//   三元   := 逻辑或 ( "?" 表达式 ":" 表达式 )?
//   逻辑或 := 逻辑和 ( "||" 逻辑和 )*
//   逻辑和 := 合并 ( "&&" 合并 )*
//   合并   := 相等 ( "??" 相等 )*
//   相等   := 关系 ( ("=="|"!="|"==="|"!==") 关系 )*
//   关系   := 加减 ( ("<"|"<="|">"|">=") 加减 )*
//   加减   := 乘除 ( ("+"|"-") 乘除 )*
//   乘除   := 一元 ( ("*"|"/"|"%") 一元 )*
//   一元   := ( "!"|"-"|"+" ) 一元 | 后缀
//   后缀   := 主 ( "." 标识符 | "?." 标识符 | "[" 表达式 "]" | "?." "[" 表达式 "]" )*
//   主     := 数字 | 字符串 | true | false | null | 标识符 | "(" 表达式 ")" | 数组 | 对象
//
// 二元运算一律左结合，三元右结合。注意 ?? 比 &&、|| 结合得紧（与 JS 不同），以设计的产生式为准。

import {
  FORBIDDEN_IDENTIFIERS,
  type ExprAst,
  type LogicalOp,
  type BinaryOp,
  type ObjectProperty,
  type UnaryOp,
} from "./ast.ts";
import { Decimal } from "./decimal.ts";
import { ExprError } from "./errors.ts";
import { reservedHint, tokenize, type Token } from "./lexer.ts";

/** 解析时的嵌套层数上限。只是防止调用栈溢出的保险；真正的深度上限由编译时的 maxDepth 把关。 */
const MAX_NESTING = 200;

const FORBIDDEN_HINT = "这些名字通向对象原型，一律不能访问或用作键；数据里有同名字段时，请先在上游改名";

interface Level {
  ops: readonly string[];
  kind: "binary" | "logical";
}

// 从松到紧。
const LEVELS: readonly Level[] = [
  { ops: ["||"], kind: "logical" },
  { ops: ["&&"], kind: "logical" },
  { ops: ["??"], kind: "logical" },
  { ops: ["==", "!=", "===", "!=="], kind: "binary" },
  { ops: ["<", "<=", ">", ">="], kind: "binary" },
  { ops: ["+", "-"], kind: "binary" },
  { ops: ["*", "/", "%"], kind: "binary" },
];

const UNARY_OPS: readonly string[] = ["!", "-", "+"];

/** 把一段源码解析成语法树。有语法错误、不允许的语法时抛 ExprError（EXPR），带行列与提示。 */
export function parseExpr(src: string): ExprAst {
  return new Parser(tokenize(src)).root();
}

class Parser {
  private readonly tokens: readonly Token[];
  private readonly eof: Token;
  private index = 0;
  private nesting = 0;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
    this.eof = tokens[tokens.length - 1] ?? { kind: "eof", text: "", line: 1, column: 1 };
  }

  root(): ExprAst {
    const ast = this.expression();
    const t = this.peek();
    if (t.kind !== "eof") {
      if (t.text === ",") this.fail("不允许逗号表达式：一个表达式里只能有一个值", t, "多个值请用数组 [a, b]，或拆成多个步骤");
      if (t.text === ":") this.fail("不允许标签；冒号只能用在三元表达式 条件 ? 真时的值 : 假时的值 里", t);
      if (t.kind === "punct" && (t.text === ")" || t.text === "]" || t.text === "}")) {
        this.fail(`多余的 "${t.text}"：它前面没有对应的值或开拓号`, t);
      }
      if (t.kind === "ident") {
        // 保留字出现在表达式后面，多半是想用 in、instanceof、typeof 这类本语言没有的运算符。
        const hint = reservedHint(t.text);
        if (hint !== undefined) this.fail(`不允许 ${t.text}`, t, hint);
        this.fail(`表达式后面多了一个名字 "${t.text}"`, t, "两个名字之间要有运算符；字符串拼接用 +");
      }
      this.fail(`表达式后面还有多余的内容 "${t.text}"`, t);
    }
    return ast;
  }

  private peek(): Token {
    return this.tokens[this.index] ?? this.eof;
  }

  private is(text: string): boolean {
    const t = this.peek();
    return t.kind === "punct" && t.text === text;
  }

  private take(): Token {
    const t = this.peek();
    if (t.kind !== "eof") this.index += 1;
    return t;
  }

  private expect(text: string, message: string): Token {
    if (this.is(text)) return this.take();
    const found = this.peek();
    // 期待 ")"、"]" 时遇到逗号，几乎一定是想写逗号表达式，按它报更准确。
    if (found.kind === "punct" && found.text === "," && (text === ")" || text === "]")) {
      this.fail("不允许逗号表达式：一个表达式里只能有一个值", found, "多个值请用数组 [a, b]，或拆成多个步骤");
    }
    this.fail(message, found);
  }

  private fail(message: string, at: Token, hint?: string): never {
    throw new ExprError("EXPR", message, { line: at.line, column: at.column, hint });
  }

  private nest<T>(body: () => T): T {
    this.nesting += 1;
    if (this.nesting > MAX_NESTING) {
      const at = this.peek();
      throw new ExprError("LIMIT", `表达式嵌套过深（超过 ${MAX_NESTING} 层括号或运算）`, { line: at.line, column: at.column, hint: "把表达式拆成多个步骤" });
    }
    try {
      return body();
    } finally {
      this.nesting -= 1;
    }
  }

  private expression(): ExprAst {
    return this.nest(() => {
      const test = this.binary(0);
      if (!this.is("?")) return test;
      this.take();
      const consequent = this.expression();
      this.expect(":", "三元表达式缺少 \":\"，写法是 条件 ? 真时的值 : 假时的值");
      const alternate = this.expression();
      return { type: "cond", test, consequent, alternate, line: test.line, column: test.column };
    });
  }

  private binary(level: number): ExprAst {
    if (level >= LEVELS.length) return this.unary();
    const spec = LEVELS[level];
    if (spec === undefined) throw new Error("内部错误：运算符优先级表越界");
    let left = this.binary(level + 1);
    for (;;) {
      const t = this.peek();
      if (t.kind !== "punct" || !spec.ops.includes(t.text)) return left;
      this.take();
      const right = this.binary(level + 1);
      const op = t.text;
      left =
        spec.kind === "logical"
          ? { type: "logical", op: op as LogicalOp, left, right, line: left.line, column: left.column }
          : { type: "binary", op: op as BinaryOp, left, right, line: left.line, column: left.column };
    }
  }

  private unary(): ExprAst {
    const t = this.peek();
    if (t.kind !== "punct" || !UNARY_OPS.includes(t.text)) return this.postfix();
    return this.nest(() => {
      this.take();
      const argument = this.unary();
      return { type: "unary", op: t.text as UnaryOp, argument, line: t.line, column: t.column };
    });
  }

  private postfix(): ExprAst {
    let node = this.primary();
    for (;;) {
      const { line, column } = node;
      if (this.is("(")) {
        if (node.type !== "ident") {
          this.fail("只能调用已登记的函数：要用名字直接调用，如 sum(a, b)", this.peek(), "不能调用成员或表达式的结果，例如 a.fn(1)、f(1)(2)");
        }
        this.take();
        node = node.name.toLowerCase() === "cast"
          ? { type: "call", callee: "cast", args: this.castArguments(node.name), line, column }
          : { type: "call", callee: node.name, args: this.arguments(), line, column };
      } else if (this.is("?.")) {
        this.take();
        if (this.is("[")) {
          node = { type: "index", object: node, index: this.bracketed(), optional: true, line, column };
        } else {
          node = { type: "member", object: node, property: this.propertyName(this.peek(), "`?.` 后面只能是属性名或 [").text, optional: true, line, column };
        }
      } else if (this.is(".")) {
        this.take();
        node = { type: "member", object: node, property: this.propertyName(this.peek(), "`.` 后面只能是属性名").text, optional: false, line, column };
      } else if (this.is("[")) {
        node = { type: "index", object: node, index: this.bracketed(), optional: false, line, column };
      } else {
        return node;
      }
    }
  }

  /** CAST(x AS type) 与 cast(x, type) 都收成 cast(x, "type")。 */
  private castArguments(name: string): ExprAst[] {
    const value = this.expression();
    const next = this.peek();
    if (next.kind === "ident" && next.text.toLowerCase() === "as") {
      this.take();
      const typeToken = this.peek();
      if (typeToken.kind !== "ident" && typeToken.kind !== "str") this.fail("CAST 缺少目标类型：写成 CAST(x AS number) 或 CAST(x AS string)", typeToken);
      this.take();
      this.expect(")", `函数 ${name} 缺少右括号 ")"`);
      return [value, { type: "string", value: typeToken.kind === "str" ? typeToken.value ?? "" : typeToken.text.toLowerCase(), line: typeToken.line, column: typeToken.column }];
    }
    const args: ExprAst[] = [value];
    while (this.is(",")) {
      this.take();
      args.push(this.expression());
    }
    this.expect(")", `函数 ${name} 缺少右括号 ")"`);
    return args;
  }

  private arguments(): ExprAst[] {
    const args: ExprAst[] = [];
    while (!this.is(")")) {
      args.push(this.expression());
      if (this.is(",")) {
        this.take();
        continue;
      }
      break;
    }
    this.expect(")", "函数调用缺少右括号 \")\"");
    return args;
  }

  /** 当前记号是 "["：读出下标表达式与右括号。 */
  private bracketed(): ExprAst {
    const open = this.take();
    const index = this.expression();
    this.expect("]", "下标缺少右括号 \"]\"");
    if (index.type === "string" && FORBIDDEN_IDENTIFIERS.has(index.value)) {
      this.fail(`不允许用下标访问 "${index.value}"`, open, FORBIDDEN_HINT);
    }
    return index;
  }

  private propertyName(at: Token, message: string): Token {
    if (at.kind !== "ident") this.fail(message, at, "属性名由字母、数字、下划线、$ 或汉字组成；其他名字请用字符串下标，如 obj[\"a-b\"]");
    if (FORBIDDEN_IDENTIFIERS.has(at.text)) this.fail(`不允许访问 "${at.text}"`, at, FORBIDDEN_HINT);
    return this.take();
  }

  private primary(): ExprAst {
    const t = this.take();
    switch (t.kind) {
      case "num": {
        let value: Decimal;
        try {
          value = Decimal.from(t.text);
        } catch (error) {
          if (error instanceof ExprError) throw error.at(t.line, t.column);
          throw error;
        }
        return { type: "number", value, line: t.line, column: t.column };
      }
      case "str":
        return { type: "string", value: t.value ?? "", line: t.line, column: t.column };
      case "ident":
        return this.identifier(t);
      default:
        break;
    }
    if (t.text === "(") {
      const inner = this.expression();
      this.expect(")", "括号没有闭合：缺少 \")\"");
      return inner;
    }
    if (t.text === "[") return this.arrayLiteral(t);
    if (t.text === "{") return this.objectLiteral(t);
    return this.unexpected(t);
  }

  private identifier(t: Token): ExprAst {
    if (t.text === "true" || t.text === "false") return { type: "boolean", value: t.text === "true", line: t.line, column: t.column };
    if (t.text === "null") return { type: "null", line: t.line, column: t.column };
    if (FORBIDDEN_IDENTIFIERS.has(t.text)) this.fail(`不允许使用标识符 "${t.text}"`, t, FORBIDDEN_HINT);
    const hint = reservedHint(t.text);
    if (hint !== undefined) this.fail(`不允许 ${t.text}`, t, hint);
    return { type: "ident", name: t.text, line: t.line, column: t.column };
  }

  private unexpected(t: Token): never {
    if (t.kind === "eof") {
      const empty = this.tokens.length === 1;
      this.fail(empty ? "空表达式：这里需要一个值" : "表达式意外结束：这里还需要一个操作数", t, "操作数可以是数字、字符串、true/false/null、名字、括号、数组或对象");
    }
    if (t.kind === "punct" && (t.text === ")" || t.text === "]" || t.text === "}")) {
      this.fail(`此处不应该出现 "${t.text}"：它前面没有对应的值或开拓号`, t);
    }
    if (t.text === ".") this.fail('此处应该是操作数，却遇到了 "."', t, "小数不能省略整数部分的 0：写 0.5 而不是 .5");
    this.fail(`此处应该是操作数，却遇到了 "${t.text}"`, t, "取反写 !x，负数写 -x；连续的负号之间要有空格：- -x");
  }

  private arrayLiteral(open: Token): ExprAst {
    const elements: ExprAst[] = [];
    while (!this.is("]")) {
      elements.push(this.expression());
      if (this.is(",")) {
        this.take();
        continue;
      }
      break;
    }
    this.expect("]", "数组字面量缺少右括号 \"]\"");
    return { type: "array", elements, line: open.line, column: open.column };
  }

  private objectLiteral(open: Token): ExprAst {
    const properties: ObjectProperty[] = [];
    const seen = new Set<string>();
    while (!this.is("}")) {
      const keyToken = this.peek();
      let key: string;
      if (keyToken.kind === "ident") key = keyToken.text;
      else if (keyToken.kind === "str") key = keyToken.value ?? "";
      else this.fail("对象字面量的键必须是标识符或字符串", keyToken, '不支持简写与计算键，请写 { 名字: 值 }，名字含特殊字符时加引号');
      this.take();
      if (FORBIDDEN_IDENTIFIERS.has(key)) this.fail(`对象字面量里不允许用 "${key}" 作键`, keyToken, FORBIDDEN_HINT);
      this.expect(":", `对象字面量要写成 "${key}: 值"，不支持简写`);
      const value = this.expression();
      if (seen.has(key)) this.fail(`对象字面量里的键 "${key}" 重复了`, keyToken, "同一个对象里每个键只能出现一次");
      seen.add(key);
      properties.push({ key, value });
      if (this.is(",")) {
        this.take();
        continue;
      }
      break;
    }
    this.expect("}", "对象字面量缺少右花括号 \"}\"");
    return { type: "object", properties, line: open.line, column: open.column };
  }
}

// ---- 语法树 → 源码 ----
// 按优先级加括号：只有不加括号会改变结合方式时才加。解析再序列化，得到的语法树结构与原来相同。

const OPERATOR_PRECEDENCE: Readonly<Record<string, number>> = {
  "||": 2,
  "&&": 3,
  "??": 4,
  "==": 5,
  "!=": 5,
  "===": 5,
  "!==": 5,
  "<": 6,
  "<=": 6,
  ">": 6,
  ">=": 6,
  "+": 7,
  "-": 7,
  "*": 8,
  "/": 8,
  "%": 8,
};
const COND = 1;
const UNARY = 9;
const POSTFIX = 10;
const PRIMARY = 11;
const IDENTIFIER_TEXT = /^[\p{ID_Start}$][\p{ID_Continue}$]*$/u;

function precedenceOf(ast: ExprAst): number {
  switch (ast.type) {
    case "cond":
      return COND;
    case "logical":
    case "binary":
      return OPERATOR_PRECEDENCE[ast.op] ?? PRIMARY;
    case "unary":
      return UNARY;
    case "member":
    case "index":
    case "call":
      return POSTFIX;
    default:
      // 手工构造的语法树里可能有负的字面量，它自带一个负号，按一元运算处理。
      return ast.type === "number" && ast.value.cmp(Decimal.ZERO) < 0 ? UNARY : PRIMARY;
  }
}

function quote(text: string): string {
  const escaped = text.replace(/["\\\n\t]/g, (c) => (c === '"' ? '\\"' : c === "\\" ? "\\\\" : c === "\n" ? "\\n" : "\\t"));
  return `"${escaped}"`;
}

function print(ast: ExprAst, parent: number): string {
  const text = render(ast);
  return precedenceOf(ast) < parent ? `(${text})` : text;
}

function render(ast: ExprAst): string {
  switch (ast.type) {
    case "number":
      return ast.value.toString();
    case "string":
      return quote(ast.value);
    case "boolean":
      return ast.value ? "true" : "false";
    case "null":
      return "null";
    case "ident":
      return ast.name;
    case "member":
      return `${print(ast.object, POSTFIX)}${ast.optional ? "?." : "."}${ast.property}`;
    case "index":
      return `${print(ast.object, POSTFIX)}${ast.optional ? "?.[" : "["}${print(ast.index, 0)}]`;
    case "call":
      return `${ast.callee}(${ast.args.map((arg) => print(arg, 0)).join(", ")})`;
    case "unary": {
      const argument = print(ast.argument, UNARY);
      // 两个正负号连在一起会被词法当成 ++、--，中间要加空格。
      const clash = (ast.op === "+" || ast.op === "-") && (argument.startsWith("+") || argument.startsWith("-"));
      return clash ? `${ast.op} ${argument}` : ast.op + argument;
    }
    case "binary":
    case "logical": {
      const p = precedenceOf(ast);
      return `${print(ast.left, p)} ${ast.op} ${print(ast.right, p + 1)}`;
    }
    case "cond":
      return `${print(ast.test, 2)} ? ${print(ast.consequent, 0)} : ${print(ast.alternate, 1)}`;
    case "array":
      return `[${ast.elements.map((element) => print(element, 0)).join(", ")}]`;
    case "object":
      return `{ ${ast.properties.map((p) => `${IDENTIFIER_TEXT.test(p.key) ? p.key : quote(p.key)}: ${print(p.value, 0)}`).join(", ")} }`;
  }
}

/** 语法树序列化成源码：再解析一次得到结构相同的语法树（位置除外）。 */
export function astToString(ast: ExprAst): string {
  return print(ast, 0);
}

