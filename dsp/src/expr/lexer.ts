// 表达式的词法：把源码切成带行列的记号。
//
// 只认表达式子集里有的记号：数字、字符串、标识符，以及下面这些符号：
//   + - * / % ! < > = ? . : , ( ) [ ] { } 以及由它们组成的 == != === !== <= >= && || ?? ?.
// 赋值、箭头函数、位运算、幂、自增自减、模板字符串、正则字面量、注释、分号一律拒绝，并给出中文提示。
// 保留字与 __proto__ 一类标识符在这里只切成标识符，由解析器按上下文拒绝（它们可以作属性名与键）。

import { ExprError } from "./errors.ts";

export type TokenKind = "num" | "str" | "ident" | "punct" | "eof";

export interface Token {
  kind: TokenKind;
  /** 记号的源码文本；字符串记号是不含引号、未解码的原文；eof 为空串。 */
  text: string;
  /** 字符串记号解码后的值。 */
  value?: string;
  /** 记号起始的行与列，都从 1 开始；列按 Unicode 码点计。 */
  line: number;
  column: number;
}

/** 保留字 → 给智能体的修复提示。在操作数位置出现就拒绝。 */
export const RESERVED_WORDS: ReadonlyMap<string, string> = new Map([
  ["new", "本语言不能创建对象；要对象请写字面量 { a: 1 }"],
  ["this", "本语言里没有 this，直接写作用域里的名字"],
  ["class", "本语言只有表达式，不能定义类"],
  ["function", "本语言只有表达式，不能定义函数；请用已登记的函数"],
  ["typeof", "本语言没有 typeof；判断是否为空请写 x == null，比较请直接写 =="],
  ["in", "本语言没有 in；判断包含请用 includes(s, part) 或 includes(list, value)"],
  ["instanceof", "本语言没有 instanceof；类型由协议声明，不必在表达式里判断"],
  ["delete", "本语言只读取值，不能删除属性"],
  ["void", "本语言没有 void；需要空值请直接写 null"],
  ["await", "表达式里没有异步；数据请在更早的步骤里取好"],
  ["yield", "表达式里没有生成器"],
  ["import", "本语言不能动态加载模块"],
]);

/** 只能作语句的关键字 → 统一的提示。 */
const STATEMENT_WORDS: readonly string[] = [
  "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "return", "throw", "try", "catch",
  "finally", "var", "let", "const", "export", "super", "with", "debugger", "extends", "implements", "interface",
  "package", "private", "protected", "public", "static", "enum",
];

const ASSIGNMENT_OPS: readonly string[] = ["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&&=", "||=", "??=", "&=", "|=", "^="];
const BITWISE_OPS: readonly string[] = ["&", "|", "^", "~", "<<", ">>", ">>>"];

const ID_START = /[\p{ID_Start}$]/u;
const ID_CONTINUE = /[\p{ID_Continue}$]/u;
const UNICODE_SPACE = /\s/u;

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["\\", "\\"],
  ['"', '"'],
  ["'", "'"],
  ["n", "\n"],
  ["t", "\t"],
]);

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** 报错时描述一个字符：控制字符与代理对（emoji 等）写成码点，其余原样加引号。 */
function describeCode(code: number, next: number): string {
  if (code < 0) return "输入结束";
  if (code < 32 || code === 127) return `控制字符 \\u${code.toString(16).padStart(4, "0")}`;
  if (code >= 0xd800 && code <= 0xdbff) {
    if (next >= 0xdc00 && next <= 0xdfff) return `"${String.fromCharCode(code, next)}"（U+${(0x10000 + ((code - 0xd800) << 10) + next - 0xdc00).toString(16).toUpperCase()}）`;
    return `孤立的高位代理项 \\u${code.toString(16).padStart(4, "0")}`;
  }
  return `"${String.fromCharCode(code)}"`;
}

/** 记号能否作为一个操作数的结尾：能，则后面的 "/" 是除号而不是正则的开头。 */
function endsOperand(prev: Token | undefined): boolean {
  if (prev === undefined) return false;
  if (prev.kind !== "punct") return true;
  return prev.text === ")" || prev.text === "]" || prev.text === "}";
}

/** 把一段源码切成记号，末尾附一个 eof 记号。有不允许的内容时抛 ExprError（EXPR），带行列。 */
export function tokenize(src: string): Token[] {
  if (typeof src !== "string") throw new TypeError("表达式源码必须是字符串");
  const tokens: Token[] = [];
  const n = src.length;
  let pos = 0;
  let line = 1;
  let column = 1;

  const code = (i: number): number => (i < n ? src.charCodeAt(i) : -1);
  const char = (i: number): string => src.charAt(i);

  // 把 (pos, line, column) 推进到 end；代理对的后半部分不单独占一列。
  const advance = (end: number): void => {
    for (; pos < end; pos += 1) {
      const c = src.charCodeAt(pos);
      if (c === 10) {
        line += 1;
        column = 1;
      } else if (c === 13) {
        line += 1;
        column = 1;
        if (code(pos + 1) === 10) pos += 1;
      } else if (c < 0xdc00 || c > 0xdfff) {
        column += 1;
      }
    }
  };

  // offset 是相对记号起点的偏移，只用在同一行内。
  const fail = (message: string, offset: number, hint?: string, startColumn = column): never => {
    throw new ExprError("EXPR", message, { line, column: startColumn + offset, hint });
  };

  const isIdStart = (i: number): boolean => {
    const c = code(i);
    return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95 || (c > 127 && ID_START.test(char(i)));
  };
  const isIdContinue = (i: number): boolean => {
    const c = code(i);
    return isDigit(c) || isIdStart(i) || (c > 127 && ID_CONTINUE.test(char(i)));
  };

  while (pos < n) {
    while (pos < n) {
      const c = code(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || (c > 127 && UNICODE_SPACE.test(char(pos)))) advance(pos + 1);
      else break;
    }
    if (pos >= n) break;

    const start = pos;
    const startColumn = column;
    const c = code(pos);
    let token: Token;

    if (isDigit(c)) {
      let end = pos;
      while (isDigit(code(end))) end += 1;
      if (code(end) === 46) {
        end += 1;
        if (!isDigit(code(end))) fail("小数点后面要有数字", end - start, "例如 1.5；整数不要带小数点，0.5 的整数部分 0 不能省", startColumn);
        while (isDigit(code(end))) end += 1;
      }
      if (code(end) === 101 || code(end) === 69) {
        end += 1;
        const sign = code(end);
        if (sign === 43 || sign === 45) end += 1;
        if (!isDigit(code(end))) fail("指数部分缺少数字", end - start, "例如 1e3、2.5E-4", startColumn);
        while (isDigit(code(end))) end += 1;
      }
      if (isIdContinue(end)) {
        const next = char(end);
        if (src.slice(start, end) === "0" && "xXbBoO".includes(next)) {
          fail("不支持十六进制、二进制、八进制字面量", end - start, "请写成十进制数字", startColumn);
        }
        if (next === "_") fail("数字里不能有下划线", end - start, "请写成 1000 而不是 1_000", startColumn);
        if (next === "n" && !isIdContinue(end + 1)) fail("不支持 BigInt 字面量", end - start, "整数直接写成数字即可", startColumn);
        fail("数字后面不能直接跟字母", end - start, "要做字符串拼接，请给数字加引号", startColumn);
      }
      token = { kind: "num", text: src.slice(start, end), line, column: startColumn };
      advance(end);
    } else if (c === 34 || c === 39) {
      let end = pos + 1;
      let value = "";
      let chunk = end;
      for (;;) {
        if (end >= n) fail("字符串没有结束：缺少右引号", 0, undefined, startColumn);
        const d = src.charCodeAt(end);
        if (d === c) break;
        if (d === 10 || d === 13) fail("字符串里不能直接换行", end - start, "换行请写 \\n", startColumn);
        if (d === 92) {
          if (end + 1 >= n) fail("字符串没有结束：缺少右引号", 0, undefined, startColumn);
          const escaped = char(end + 1);
          const decoded = ESCAPES.get(escaped);
          if (decoded === undefined) fail(`不支持的转义序列 "\\${escaped}"`, end - start, "只支持 \\\\ \\\" \\' \\n \\t", startColumn);
          value += src.slice(chunk, end) + decoded;
          end += 2;
          chunk = end;
        } else {
          end += 1;
        }
      }
      value += src.slice(chunk, end);
      token = { kind: "str", text: src.slice(start + 1, end), value, line, column: startColumn };
      advance(end + 1);
    } else if (isIdStart(pos)) {
      let end = pos + 1;
      while (isIdContinue(end)) end += 1;
      token = { kind: "ident", text: src.slice(start, end), line, column: startColumn };
      advance(end);
    } else {
      token = readPunct();
    }
    tokens.push(token);
  }

  tokens.push({ kind: "eof", text: "", line, column });
  return tokens;

  function readPunct(): Token {
    const startColumn = column;
    const three = src.substr(pos, 3);
    if (three === "===" || three === "!==") {
      const token = { kind: "punct" as const, text: three, line, column: startColumn };
      advance(pos + 3);
      return token;
    }
    if (three === ">>>") fail("不允许位运算 >>>", 0, "本语言没有位运算；需要时请拆成脚本步骤", startColumn);
    if (three === "**=" || three === "<<=" || three === ">>=") fail(`不允许赋值运算符 ${three}`, 0, "表达式只用来取值，不能赋值", startColumn);

    const two = src.substr(pos, 2);
    const punct = ["==", "!=", "<=", ">=", "&&", "||", "??", "?."].includes(two);
    if (punct) {
      const token = { kind: "punct" as const, text: two, line, column: startColumn };
      advance(pos + 2);
      return token;
    }
    if (two === "=>") fail("不允许箭头函数", 0, "本语言只有表达式，不能定义函数；请用已登记的函数", startColumn);
    if (two === "++" || two === "--") fail(`不允许自增自减运算符 ${two}`, 0, "表达式只用来取值，请写 a + 1", startColumn);
    if (two === "**") fail("不支持幂运算 **", 0, "小整数次幂请用乘法，其余拆成多个步骤", startColumn);
    if (two === "<<" || two === ">>") fail(`不允许位运算 ${two}`, 0, "本语言没有位运算", startColumn);
    if (ASSIGNMENT_OPS.includes(two)) fail(`不允许赋值运算符 ${two}`, 0, "表达式只用来取值，不能赋值", startColumn);
    if (two === "//" || two === "/*") fail("表达式里不允许注释", 0, "请把说明写在协议的注释里", startColumn);

    const ch = char(pos);
    if (ch === "/" && !endsOperand(tokens[tokens.length - 1])) {
      fail("不允许正则字面量", 0, "本语言没有正则；查找子串请用 includes、startsWith、replace", startColumn);
    }
    if (ch === "=") fail("不允许赋值", 0, "表达式只用来取值；结果请写进声明的产物", startColumn);
    if (BITWISE_OPS.includes(ch)) fail(`不允许位运算 ${ch}`, 0, "本语言没有位运算；需要时请拆成脚本步骤", startColumn);
    if (ch === "`") fail("不允许模板字符串", 0, "字符串请用双引号或单引号，拼接用 + 或 concat", startColumn);
    if (ch === ";") fail("不允许分号：一个表达式里只能有一个值", 0, "多余的步骤请拆成多个表达式或多个步骤", startColumn);
    if (!"+-*/%<>!?.:,()[]{}".includes(ch)) {
      fail(`不允许的字符 ${describeCode(code(pos), code(pos + 1))}`, 0, "表达式里只能有数字、字符串、标识符与运算符", startColumn);
    }
    const token = { kind: "punct" as const, text: ch, line, column: startColumn };
    advance(pos + 1);
    return token;
  }
}

/** 保留字的修复提示；不是保留字返回 undefined。 */
export function reservedHint(word: string): string | undefined {
  const hint = RESERVED_WORDS.get(word);
  if (hint !== undefined) return hint;
  if (STATEMENT_WORDS.includes(word)) return "本语言只有表达式，没有语句；条件请用三元表达式 a ? b : c";
  return undefined;
}
