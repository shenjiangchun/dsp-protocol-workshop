// SQL 模板：编译期检查，以及渲染成类型化字面量。
//
// 平台的只读查询入口只透传语句、不带绑定参数，入口内部把语句包成 SELECT * FROM (语句) AS data_agent_read_only LIMIT n。
// 所以 SQL 模板里的 {{ 表达式 }} 渲染成类型化字面量，而不是绑定参数：
//   整数 → 数字串；数值 → 十进制文本；字符串 → 加单引号、单引号写成两个；布尔 → TRUE / FALSE；日期 → 'YYYY-MM-DD'；
//   null → NULL；数组 → 括号列表（用在 IN 后面），空数组 → (NULL)，这样 IN 永远匹配不到任何行。
//   值的类型按表达式引用到的入参类型决定（inputs.months 是 integer 就按整数写），没有引用入参时按值的运行时类型。
//   例外：复合表达式算出来的不是数值时（比如日期函数得到的 '2026-06'）按运行时类型写——它不可能是那个入参的值；
//         concat(…) 拼出来的一定是文本，即使长得像数字（concat(inputs.year) 得到 "2025"）也加引号。
// {{#if}}、{{#each}} 照常可用。语句必须是单条查询、以 SELECT 或 WITH 开头、能被包成子查询、不以行注释结尾。

import { DspError, type Issue } from "../core/errors.ts";
import { compileExpr, isDecimal, toDecimal, type ExprFn } from "../expr/index.ts";
import { ExprError } from "../expr/errors.ts";
import type { Dialect } from "../platform/ports.ts";
import type { TNode } from "../template/ast.ts";
import { dateText } from "../template/format.ts";
import { compileTemplateNodes, parseTemplate, templateIssue, type TemplateRuntime } from "../template/index.ts";
import { callsFunction, inputNames } from "./exprcheck.ts";
import { makeIssue, type IssueAt } from "./model.ts";

/** 一个入参的名字与类型，用来决定字面量怎么写。 */
export interface SqlInput {
  name: string;
  type: string;
}

/** 问题所在的位置。 */
export interface SqlWhere extends IssueAt {
  stepId?: string;
}

type Scope = Record<string, unknown>;

const RULE_TEMPLATE = "SQL_TEMPLATE";
const RULE_READ_ONLY = "SQL_READ_ONLY";
/** 字符串字面量的长度上限。 */
export const MAX_SQL_TEXT_LENGTH = 2000;

const DATE_TEXT = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/;
/** 写操作与“SELECT INTO”类的关键字：只读协议里不允许出现。 */
const FORBIDDEN_KEYWORDS =
  /\b(?:INSERT|UPDATE|DELETE|MERGE|UPSERT|DROP|CREATE|ALTER|TRUNCATE|RENAME|GRANT|REVOKE|CALL|EXEC|EXECUTE|INTO|COPY|LOCK|SET|VACUUM|ANALYZE)\b/i;

/** PostgreSQL 的美元引用串的开头：$$ 或 $标签$。 */
const DOLLAR_TAG = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/;

function sqlError(message: string, hint: string, where: SqlWhere): DspError {
  return new DspError({ code: "SQL", message, hint, path: where.path, stepId: where.stepId });
}

function describe(value: unknown): string {
  if (value === null || value === undefined) return "空值";
  if (Array.isArray(value)) return "数组";
  if (value instanceof Date) return "日期";
  if (typeof value === "object") return "对象";
  return typeof value === "string" ? `字符串 "${value.length > 30 ? `${value.slice(0, 30)}…` : value}"` : `${typeof value} ${String(value)}`;
}

// ───────────── 语句扫描 ─────────────

interface Scanned {
  /** 字符串、引号标识符、注释的内容都换成空格后的文本，长度与原文相同。 */
  masked: string;
  /** 与原文等长的标记串：空格是普通字符，s 是字符串或引号标识符，l 是行注释，b 是块注释。 */
  marks: string;
}

/**
 * 扫描一条语句，把字符串字面量（'…'，两个单引号与反斜杠都是转义）、引号标识符（"…"、`…`）、PostgreSQL 的美元引用串、
 * 行注释与块注释的内容抹掉。之后只看 masked，就不会被字符串里的分号、关键字误导。
 */
export function maskSql(text: string): Scanned {
  let out = "";
  let marks = "";
  let i = 0;
  const n = text.length;
  /** 把 [from, end) 抹成空格（换行保留），并给每个字符打上标记。 */
  const blank = (from: number, end: number, mark: string): void => {
    for (let k = from; k < end && k < n; k += 1) {
      out += text[k] === "\n" ? "\n" : " ";
      marks += text[k] === "\n" ? "\n" : mark;
    }
  };
  while (i < n) {
    const ch = text[i] as string;
    const next = text[i + 1];
    if (ch === "-" && next === "-") {
      const end = text.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      blank(i, stop, "l");
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      blank(i, stop, "b");
      i = stop;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      i += 1;
      while (i < n) {
        const c = text[i] as string;
        if (c === "\\" && ch === "'") i += 2;
        else if (c === ch) {
          if (text[i + 1] === ch) i += 2;
          else {
            i += 1;
            break;
          }
        } else i += 1;
      }
      blank(start, i, "s");
    } else if (ch === "$") {
      const tag = DOLLAR_TAG.exec(text.slice(i, i + 64))?.[0];
      if (tag === undefined) {
        out += ch;
        marks += " ";
        i += 1;
      } else {
        const end = text.indexOf(tag, i + tag.length);
        const stop = end < 0 ? n : end + tag.length;
        blank(i, stop, "s");
        i = stop;
      }
    } else {
      out += ch;
      marks += ch === "\n" ? "\n" : " ";
      i += 1;
    }
  }
  return { masked: out, marks };
}

/** 语句层面不合规之处的说明；合规时返回 undefined。 */
export function statementProblem(raw: string): string | undefined {
  const text = raw.trim();
  if (text === "") return "SQL 是空的";
  const body = text.endsWith(";") ? text.slice(0, -1).trimEnd() : text;
  const { masked } = maskSql(body);
  if (masked.includes(";")) return "只能是单条语句，字符串与注释之外不能有分号";
  if (!/^(?:SELECT|WITH)\b/i.test(masked.trimStart())) return "必须是查询语句，以 SELECT 或 WITH 开头";
  // 入口会把语句包成子查询：最后一行里有行注释时（注释后没有换行），注释会吃掉右括号。
  const { marks } = maskSql(raw);
  if (marks.slice(marks.lastIndexOf("\n") + 1).includes("l")) return "不能以行注释（-- …）结尾，注释后面要换行";
  return undefined;
}

/** 模板的骨架：插值换成 NULL，条件与循环的各个分支都保留，用来做语句层面的检查。 */
function skeleton(nodes: readonly TNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text") out += node.text;
    else if (node.type === "output") out += " NULL ";
    else if (node.type === "if") out += node.branches.map((branch) => `\n${skeleton(branch.body)}\n`).join("");
    else if (node.type === "each") out += `\n${skeleton(node.body)}\n`;
    else out += " ";
  }
  return out;
}

function allNodes(nodes: readonly TNode[], out: TNode[] = []): TNode[] {
  for (const node of nodes) {
    out.push(node);
    if (node.type === "if") for (const branch of node.branches) allNodes(branch.body, out);
    else if (node.type === "each") allNodes(node.body, out);
  }
  return out;
}

/** 模板的静态检查，不依赖入参的取值：模板语法、单条语句约束、只读、不用 :参数 与 @if。给了 allowedNames 时，表达式引用作用域外的名字也报。 */
export function checkSqlTemplate(sql: string, where: SqlWhere = {}, options: SqlTemplateCheckOptions = {}): Issue[] {
  const issues: Issue[] = [];
  const fail = (rule: string, message: string, hint: string): void => {
    issues.push(makeIssue("SQL", rule, message, hint, where));
  };
  let nodes: TNode[];
  try {
    nodes = parseTemplate(sql);
  } catch (error) {
    issues.push({ ...templateIssue(error, where.path), stepId: where.stepId, hint: "按错误里的行列检查 SQL 模板：表达式写在 {{ }} 里，条件用 {{#if}} … {{/if}}" });
    return issues;
  }
  if (allNodes(nodes).some((node) => node.type === "partial")) {
    fail(RULE_TEMPLATE, "SQL 模板里不能用分片（{{> …}}）", "把分片的内容直接写进 SQL，或拆成两个步骤");
  }
  const text = skeleton(nodes);
  const problem = statementProblem(text);
  if (problem !== undefined) fail(RULE_TEMPLATE, `SQL 不合规：${problem}`, "入口会把语句包成子查询：只写一条以 SELECT 或 WITH 开头的查询，结尾不写分号与行注释");
  // :参数 与 @if 通常写在注释里，所以看没抹掉注释的骨架文本。
  if (/:[A-Za-z_]/.test(text)) fail(RULE_TEMPLATE, "SQL 里不能用 :参数 占位，也不能用 :: 转型", "入参写成 {{ inputs.入参名 }}，渲染时会变成类型化字面量；转型只写 CAST(… AS …)");
  if (/@\s*(?:if|else|endif)\b/i.test(text)) fail(RULE_TEMPLATE, "SQL 里不支持 @if 这类注释语法", "条件用 {{#if 表达式}} … {{else}} … {{/if}}");
  const keyword = FORBIDDEN_KEYWORDS.exec(maskSql(text).masked);
  if (keyword !== null) {
    fail(RULE_READ_ONLY, `协议是只读的，SQL 里不能出现 ${keyword[0].toUpperCase()}`, "数据服务只做查询；写入类需求请走别的通道");
  }
  // 各处表达式先编译一遍：语法、未登记的函数在这里就报；给了作用域时连名字一起核对。
  for (const node of allNodes(nodes)) {
    const sources: Array<{ source: string; line: number; column: number }> = [];
    if (node.type === "output") sources.push({ source: node.expr, line: node.line, column: node.column });
    else if (node.type === "each") sources.push({ source: node.expr, line: node.line, column: node.column });
    else if (node.type === "if") {
      for (const branch of node.branches) if (branch.expr !== null) sources.push({ source: branch.expr, line: branch.line, column: branch.column });
    }
    for (const item of sources) {
      try {
        compileExpr(item.source, { allowedNames: options.allowedNames });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const hint = options.allowedNames !== undefined && error instanceof ExprError && /没有的名字/.test(message)
          ? "入参写 inputs.入参名；要引用别的步骤的产物，把那个步骤名写进本步骤的 from"
          : "检查这一处表达式的语法与函数名";
        issues.push(makeIssue("EXPR", "EXPR_COMPILE", `SQL 模板里的表达式出错：${message}`, hint, { ...where, line: where.line ?? item.line, detail: { expr: { line: item.line, column: item.column } } }));
      }
    }
  }
  return issues;
}

/** SQL 模板检查与编译的选项。 */
export interface SqlTemplateCheckOptions {
  /** 本步骤作用域里的名字；给了它，表达式引用作用域外的名字就是错误。 */
  allowedNames?: ReadonlySet<string>;
}

// ───────────── 字面量 ─────────────

function dateLiteral(value: unknown, tz: string, where: SqlWhere): string {
  const isText = typeof value === "string";
  if (!isText && !(value instanceof Date) && typeof value !== "number" && !isDecimal(value)) {
    throw sqlError(`日期入参的值不是日期，实际是${describe(value)}`, "日期写成 YYYY-MM-DD；日期范围要分别引用 .start 与 .end", where);
  }
  const text = isText ? (value as string).replace("T", " ") : dateText(value, "YYYY-MM-DD", tz);
  if (text === "" || !DATE_TEXT.test(text)) {
    throw sqlError(`日期入参的格式不对，实际是${describe(value)}`, "日期写成 YYYY-MM-DD；日期范围要分别引用 .start 与 .end", where);
  }
  return `'${text}'`;
}

/** 字符串字面量：只拒绝控制字符与反斜杠；单引号写成两个（各方言通用）。 */
function quoteString(text: string, where: SqlWhere): string {
  if (text.length > MAX_SQL_TEXT_LENGTH) {
    throw sqlError(`字符串入参过长：${text.length} 个字符，上限 ${MAX_SQL_TEXT_LENGTH}`, "把这么长的内容存成文件入参，或在 SQL 里只传它的标识", where);
  }
  // 控制字符（U+0000 到 U+001F、U+007F）与反斜杠。
  if (/[\u0000-\u001f\u007f\\]/.test(text)) {
    throw sqlError("字符串入参里有控制字符或反斜杠，不能写进 SQL", "在入参里去掉这些字符，或先用表达式函数 replace() 处理", where);
  }
  return `'${text.replace(/'/g, "''")}'`;
}

/** 整个表达式就是对一个入参的引用（inputs.名，或日期范围的 .start、.end）；这时值的类型要与入参声明一致。 */
const DIRECT_INPUT = /^inputs\.[A-Za-z_][A-Za-z0-9_]*(?:\.(?:start|end))?$/;

/** 一个值写成 SQL 字面量。type 是它引用到的入参的类型；没有就按值的运行时类型。 */
function literal(value: unknown, type: string | undefined, tz: string, where: SqlWhere, direct: boolean): string {
  if (value === null || value === undefined) return "NULL";
  if (Array.isArray(value)) {
    if (value.length === 0) return "(NULL)";
    return `(${value.map((item) => literal(item, type, tz, where, direct)).join(", ")})`;
  }
  switch (type) {
    case "integer": {
      const decimal = toDecimal(value);
      if (decimal === null && !direct) break;
      if (decimal === null || !decimal.isInteger()) {
        throw sqlError(`整数入参的值不是整数，实际是${describe(value)}`, "在 inputs 里把类型改成 number，或在表达式里用 round()", where);
      }
      return decimal.toString();
    }
    case "number": {
      const decimal = toDecimal(value);
      if (decimal === null && !direct) break;
      if (decimal === null) throw sqlError(`数值入参的值不是数值，实际是${describe(value)}`, "检查上游传入的值", where);
      return decimal.toString();
    }
    case "boolean":
      if (typeof value !== "boolean") throw sqlError(`布尔入参的值不是布尔，实际是${describe(value)}`, "检查上游传入的值", where);
      return value ? "TRUE" : "FALSE";
    case "date":
    case "daterange":
      return dateLiteral(value, tz, where);
    case "file":
      throw sqlError("文件入参不能写进 SQL", "先把文件解析成表格，再在 SQL 之外使用", where);
    default:
      break;
  }
  if (isDecimal(value) || typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    const decimal = toDecimal(value);
    if (decimal === null) throw sqlError(`数值不是有限的十进制数，实际是${describe(value)}`, "检查上游传入的值", where);
    return decimal.toString();
  }
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (value instanceof Date) return dateLiteral(value, tz, where);
  if (typeof value === "string") return quoteString(value, where);
  throw sqlError(`这个值不能写进 SQL：${describe(value)}`, "对象请先用 expr 步骤取出要用的字段", where);
}

/** 表达式引用到的入参只有一个时返回它的类型，否则按运行时类型。 */
function typeOf(names: readonly string[] | undefined, types: ReadonlyMap<string, string>): string | undefined {
  if (names === undefined || names.length !== 1) return undefined;
  return types.get(names[0] ?? "");
}

// ───────────── 编译 ─────────────

/** 编译选项。dialect 是数据源的方言，留给将来按方言调整转义；现在各方言的单引号都写成两个。 */
export interface SqlCompileOptions extends SqlTemplateCheckOptions {
  dialect?: Dialect;
}

/**
 * 编译 SQL 模板。模板不合规时抛 DspError（SQL 或 EXPR），带协议路径与步骤。
 * 返回的函数对作用域求值，得到渲染好的单条语句；入参的值写不成字面量时同样抛 DspError（SQL）。
 */
export function compileSql(sql: string, inputs: readonly SqlInput[], where: SqlWhere = {}, options: SqlCompileOptions = {}): (scope: Scope) => string {
  const issues = checkSqlTemplate(sql, where, options);
  const first = issues[0];
  if (first !== undefined) throw new DspError(first);
  const types = new Map<string, string>(inputs.map((input) => [input.name, input.type] as const));
  const paramsOf = new Map<string, { names: string[]; direct: boolean }>();
  const runtime: TemplateRuntime = {
    compile: (source: string): ExprFn => {
      paramsOf.set(source, { names: inputNames(source), direct: DIRECT_INPUT.test(source.trim()) });
      return compileExpr(source, { allowedNames: options.allowedNames });
    },
    stringify: (value: unknown, source: string, scope: Scope): string => {
      const params = paramsOf.get(source);
      // concat 拼出来的一定是文本：即使长得像数字（concat(inputs.year) 得到 "2025"），也不按入参的类型写成数字
      const type = callsFunction(source, "concat") ? undefined : typeOf(params?.names, types);
      return literal(value, type, timezoneOf(scope), where, params?.direct ?? true);
    },
  };
  const render = compileTemplateNodes(parseTemplate(sql), runtime);
  return (scope: Scope): string => {
    let text: string;
    try {
      text = render(scope);
    } catch (error) {
      if (error instanceof DspError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw sqlError(`SQL 模板里的表达式求值出错：${message}`, "检查这一处引用的名字与函数的参数", where);
    }
    if (maskSql(text).masked.includes("{{")) throw sqlError("渲染后的 SQL 里仍有模板标记", "检查模板里的花括号是否成对", where);
    const problem = statementProblem(text);
    if (problem !== undefined) throw sqlError(`渲染后的 SQL 不合规：${problem}`, "检查模板各个分支拼出来的语句", where);
    return text;
  };
}

function timezoneOf(scope: Scope): string {
  const ctx = scope["ctx"];
  return typeof ctx === "object" && ctx !== null && typeof (ctx as { tz?: unknown }).tz === "string" ? ((ctx as { tz: string }).tz ?? "") : "Asia/Shanghai";
}
