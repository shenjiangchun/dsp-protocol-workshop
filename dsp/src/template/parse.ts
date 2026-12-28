// 模板解析：模板文本 → 语法树。
//
// 语法只有四种写法：
//   {{ 表达式 }}                              求值并输出
//   {{#if 表达式}} … {{else if 表达式}} … {{else}} … {{/if}}
//   {{#each 表达式}} … {{/each}}              循环
//   {{> 分片 名字=值 … }}                     调用已登记的分片
// 查找右花括号时跳过字符串字面量里的内容，所以表达式里出现 "}}" 也不会被当成结束。
// 独占一行的块标签（条件、循环、分片及其结束标签）连同它所在的那一行一起去掉，输出里不留空行。

import { ExprError } from "../expr/errors.ts";
import type { BlockNode, TBranch, TNode, TParam } from "./ast.ts";

/** 块的嵌套层数上限。 */
const MAX_DEPTH = 32;

const OPEN_LENGTH = 2;
const CLOSE_LENGTH = 2;

const RE_IF = /^#if(?:\s+([\s\S]+))?$/;
const RE_ELSE_IF = /^(?:else\s+if|elseif)\s+([\s\S]+)$/;
const RE_EACH = /^#each(?:\s+([\s\S]+))?$/;
const RE_PARTIAL = /^>\s*([A-Za-z_][\w-]*)(?:\s+([\s\S]+))?$/;
/** 分片参数：名字=值。值是字符串字面量或不带空白的记号。粘性匹配，每次从上一个参数的末尾开始。 */
const RE_PARAM = /\s*([A-Za-z_][\w]*)\s*=\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s]+)/gy;

/** 模板里某个下标的位置：行从 1 开始，列按 Unicode 码点计、从 1 开始。 */
export function positionAt(source: string, index: number): { line: number; column: number } {
  const before = source.slice(0, index);
  const line = (before.match(/\n/g) ?? []).length + 1;
  const start = before.lastIndexOf("\n") + 1;
  return { line, column: Array.from(before.slice(start)).length + 1 };
}

function fail(message: string, source: string, index: number, hint?: string, code: "EXPR" | "LIMIT" = "EXPR"): never {
  throw new ExprError(code, message, { ...positionAt(source, index), hint });
}

/** 从 from 起找结束的 "}}"，返回它的下标；字符串字面量（单引号、双引号，反斜杠转义）里的内容跳过。没有找到返回 -1。 */
function findClose(source: string, from: number): number {
  let quote: string | undefined;
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i];
    if (quote !== undefined) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "}" && source[i + 1] === "}") return i;
    // 遇到另一个 "{{"：前面那个标签没有闭合。
    if (ch === "{" && source[i + 1] === "{") return -1;
  }
  return -1;
}

/** 解析分片参数：名字=值，值是字符串字面量或不带空白的记号。 */
function parseParams(text: string, source: string, base: number): TParam[] {
  const params: TParam[] = [];
  const seen = new Set<string>();
  let consumed = 0;
  RE_PARAM.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RE_PARAM.exec(text)) !== null) {
    const extra = text.slice(consumed, m.index).trim();
    if (extra !== "") fail(`分片参数"${extra}"缺少名字，应写成 名字=值`, source, base + consumed);
    const name = m[1] ?? "";
    if (seen.has(name)) fail(`分片参数"${name}"写重复了`, source, base + m.index);
    seen.add(name);
    const valueOffset = m[0].indexOf("=") + 1 + m[0].slice(m[0].indexOf("=") + 1).search(/\S/);
    params.push({ name, expr: m[2] ?? "", ...positionAt(source, base + m.index + valueOffset) });
    consumed = m.index + m[0].length;
  }
  const extra = text.slice(consumed).trim();
  if (extra !== "") fail(`分片参数"${extra}"缺少名字，应写成 名字=值`, source, base + consumed);
  return params;
}

/** 标签前面那一行的缩进：从上一个换行（或模板开头）到标签之间全是空格或制表符时返回它（可能是空串），否则 undefined。 */
function leadingIndent(source: string, open: number): string | undefined {
  const start = source.lastIndexOf("\n", open - 1) + 1;
  const lead = source.slice(start, open);
  return /^[\t ]*$/.test(lead) ? lead : undefined;
}

/** 解析模板。语法错误抛 ExprError（EXPR），带模板里的行列。 */
export function parseTemplate(source: string): TNode[] {
  const root: TNode[] = [];
  const stack: BlockNode[] = [];
  let body: TNode[] = root;
  let pending = 0;
  let i = 0;

  /** 把 [pending, end) 的文本收进当前正文。 */
  const flush = (end: number): void => {
    if (end > pending) body.push({ type: "text", text: source.slice(pending, end), ...positionAt(source, pending) });
  };
  /** 嵌套层数检查。 */
  const guardDepth = (at: number): void => {
    if (stack.length >= MAX_DEPTH) fail(`模板嵌套超过 ${MAX_DEPTH} 层`, source, at, "把深层嵌套的部分抽成一个步骤先算好", "LIMIT");
  };
  /** 回到刚关闭的块外面那一层正在填写的正文。 */
  const leaveBlock = (): void => {
    const parent = stack[stack.length - 1];
    if (parent === undefined) body = root;
    else if (parent.type === "each") body = parent.body;
    else body = (parent.branches[parent.branches.length - 1] as TBranch).body;
  };

  while (i < source.length) {
    const open = source.indexOf("{{", i);
    if (open < 0) {
      flush(source.length);
      break;
    }
    const close = findClose(source, open + OPEN_LENGTH);
    if (close < 0) fail("模板标签缺少结束的 }}", source, open, "检查这一处的双引号、单引号是否成对，以及是否漏了 }}");
    flush(open);
    const inner = source.slice(open + OPEN_LENGTH, close);
    const trimmed = inner.trim();
    const tag = trimmed.split(/\s+/)[0] ?? "";
    const isBlock = tag.startsWith("#") || tag.startsWith("/") || tag.startsWith(">") || tag === "else" || tag === "elseif";

    // 独占一行的块标签：去掉它前面的缩进与后面的换行，整行消失。
    const indent = isBlock ? leadingIndent(source, open) : undefined;
    const tail = indent === undefined ? null : /^[ \t]*(?:\r?\n|$)/.exec(source.slice(close + CLOSE_LENGTH));
    if (tail !== null) {
      i = close + CLOSE_LENGTH + tail[0].length;
      // 只去掉紧挨着标签的那段缩进。结束标签前面那段文本在块的内部，不一定以这段缩进结尾。
      const last = body[body.length - 1];
      if (last !== undefined && last.type === "text" && indent !== undefined && last.text.endsWith(indent)) {
        const text = last.text.slice(0, last.text.length - indent.length);
        if (text === "") body.pop();
        else body[body.length - 1] = { ...last, text };
      }
    } else {
      i = close + CLOSE_LENGTH;
    }
    pending = i;
    const pos = positionAt(source, open);

    if (tag === "#if") {
      guardDepth(open);
      const expr = RE_IF.exec(trimmed)?.[1]?.trim() ?? "";
      if (expr === "") fail("{{#if}} 后面要写条件", source, open);
      const first: TBranch = { expr, body: [], line: pos.line, column: pos.column };
      const node: BlockNode = { type: "if", branches: [first], ...pos };
      body.push(node);
      stack.push(node);
      body = first.body;
      continue;
    }
    if (tag === "else" || tag === "elseif" || RE_ELSE_IF.test(trimmed)) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.type !== "if") fail(`${tag === "else" && trimmed !== "else" ? "else if" : tag} 只能出现在 {{#if}} 里`, source, open);
      const m = trimmed === "else" ? null : RE_ELSE_IF.exec(trimmed);
      if (m === null && trimmed !== "else") fail("else 后面要么直接跟正文，要么写 else if 条件", source, open);
      const branch: TBranch = { expr: m?.[1]?.trim() ?? null, body: [], line: pos.line, column: pos.column };
      top.branches.push(branch);
      body = branch.body;
      continue;
    }
    if (tag === "#each") {
      guardDepth(open);
      const expr = RE_EACH.exec(trimmed)?.[1]?.trim() ?? "";
      if (expr === "") fail("{{#each}} 后面要写要遍历的数组", source, open);
      const node: BlockNode = { type: "each", expr, body: [], ...pos };
      body.push(node);
      stack.push(node);
      body = node.body;
      continue;
    }
    if (tag === "/if" || tag === "/each") {
      const expected = tag === "/if" ? "if" : "each";
      const top = stack.pop();
      if (top === undefined || top.type !== expected) fail(`{{${tag}}} 前面没有对应的 {{#${expected}}}}`, source, open);
      leaveBlock();
      continue;
    }
    if (tag.startsWith("/") || tag.startsWith("#")) {
      fail(`不认识的模板标签 ${tag}`, source, open, "可用的写法：{{ 表达式 }}、{{#if}}、{{#each}}、{{> 分片}}");
    }
    if (tag.startsWith(">")) {
      const m = RE_PARTIAL.exec(trimmed);
      const name = m?.[1];
      if (m === null || name === undefined) fail("{{>}} 后面要写分片的名字", source, open);
      const params = m[2] ?? "";
      body.push({ type: "partial", name: name ?? "", params: parseParams(params, source, open + OPEN_LENGTH + inner.length - params.length), ...pos });
      continue;
    }
    if (trimmed === "") fail("模板标签里没有表达式", source, open);
    body.push({ type: "output", expr: trimmed, ...pos });
  }
  const unclosed = stack[stack.length - 1];
  if (unclosed !== undefined) {
    fail(`{{#${unclosed.type}}} 块没有结束标签`, source, source.length, `在模板末尾补上 {{/${unclosed.type}}}`);
  }
  return root;
}
