// 模板编译：模板文本 → 对作用域求值、返回文本的函数。
//
// 表达式由表达式模块编译（compileExpr），模板助手通过 extraFunctions 追加。
// 输出按目标转义：html 转义 HTML，md 做 Markdown 转义，txt 与 none 不转义；只有不转义的文本（SafeString）原样输出。
// 分片是按名字登记的模板。layout 是版式分片：只能写在最外层、只能有一个，它包住模板的其余部分（内容以 content 传入）。
// SQL 模板不走这里的转义：协议编译用 compileTemplateNodes 配上自己的 stringify，把值写成类型化字面量。

import type { Issue } from "../core/errors.ts";
import type { FileRef } from "../core/types.ts";
import { compileExpr, type ExprFn } from "../expr/compile.ts";
import { Decimal } from "../expr/decimal.ts";
import { ExprError } from "../expr/errors.ts";
import { defineKey, isTruthy, type Scope } from "../expr/values.ts";
import type { Pos, TNode } from "./ast.ts";
import { SafeString, escapeHtml, escapeMarkdown, isSafe } from "./escape.ts";
import { defaultFileUrl, plainText, timezoneOf } from "./format.ts";
import { createHelpers } from "./helpers.ts";
import { DEFAULT_LAYOUT } from "./layout.ts";
import { parseTemplate } from "./parse.ts";

export type TemplateTarget = "html" | "md" | "txt" | "none";

/** 编译后的模板：对作用域求值，返回文本。 */
export type TemplateFn = (scope: Record<string, unknown>) => string;

export interface TemplateOptions {
  /** 输出目标，决定转义方式与富文本助手的形态。 */
  target?: TemplateTarget;
  /** 表达式编译器；不传时用表达式模块，并带上模板助手。 */
  compile?: (source: string) => ExprFn;
  /** 已登记的分片：名字 → 模板文本。 */
  partials?: Readonly<Record<string, string>>;
  /** 产物库里文件的访问地址。 */
  fileUrl?: (ref: FileRef) => string;
  /** 给了它，表达式引用不在其中的名字就是编译错误。 */
  allowedNames?: ReadonlySet<string>;
}

/** 版式分片的名字。 */
export const LAYOUT_PARTIAL = "layout";

/** 分片嵌套的层数上限。 */
const MAX_PARTIAL_DEPTH = 8;

/** 分片嵌套深度在作用域上的键：不可枚举，表达式读不到，随作用域传进分片。 */
const DEPTH_KEY = "\u0000partialDepth";

/** 编译模板语法树所需的运行时。 */
export interface TemplateRuntime {
  compile(source: string): ExprFn;
  /** 把一个值写成输出文本。source 是产生它的表达式。 */
  stringify(value: unknown, source: string, scope: Scope): string;
  /** 按名字取已编译的分片；没有返回 undefined。 */
  partial?(name: string): TemplateFn | undefined;
  /** 已登记的分片名，用在报错提示里。 */
  partialNames?(): string[];
  /** 这个分片是不是版式分片。 */
  isLayout?(name: string): boolean;
  /**
   * 进入或离开不核对名字的区域。循环体里直接写当前项的字段名，字段名编译期不可知，所以循环体里的表达式不核对名字。
   * 给了 allowedNames 才有这一步；on 为真进入，为假离开。
   */
  unchecked?(on: boolean): void;
}

type Part = (scope: Scope) => string;

type PartialNode = Extract<TNode, { type: "partial" }>;

interface CompiledParam {
  name: string;
  fn: ExprFn;
}

/** 模板里的错误（模板语法或表达式）转成统一错误模型的一条问题。 */
export function templateIssue(error: unknown, path?: string): Issue {
  const issue: Issue = error instanceof ExprError ? error.toIssue() : { code: "EXPR", message: error instanceof Error ? error.message : String(error) };
  if (path !== undefined) issue.path = path;
  return issue;
}

function shapeOf(value: unknown): string {
  if (value === null || value === undefined) return "空值";
  if (Array.isArray(value)) return "数组";
  return typeof value === "object" ? "对象" : typeof value === "string" ? "字符串" : `${typeof value} ${String(value)}`;
}

/** 把一处模板位置包进错误信息。表达式自己的错误信息与提示保留。 */
function wrapError(error: unknown, pos: Pos): ExprError {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof ExprError ? error.code : "EXPR";
  const hint = error instanceof ExprError ? error.hint : "检查这一处引用的名字与助手函数的参数";
  return new ExprError(code, `模板第 ${pos.line} 行第 ${pos.column} 列：${message}`, { line: pos.line, column: pos.column, hint }, { cause: error });
}

function evaluate(fn: ExprFn, scope: Scope, pos: Pos): unknown {
  try {
    return fn(scope);
  } catch (error) {
    throw wrapError(error, pos);
  }
}

/** 编译一段表达式。编译错误（语法、未登记的函数、不允许的名字）带上模板里的位置。 */
function compileAt(source: string, pos: Pos, runtime: TemplateRuntime): ExprFn {
  try {
    return runtime.compile(source);
  } catch (error) {
    throw wrapError(error, pos);
  }
}

function compileParams(node: PartialNode, runtime: TemplateRuntime): CompiledParam[] {
  return node.params.map((param) => ({ name: param.name, fn: compileAt(param.expr, param, runtime) }));
}

/** 循环体里的作用域：外层作用域 + item 与 i + 当前项的字段（字段名可以直接写）。 */
function itemScope(scope: Scope, item: unknown, index: number): Scope {
  const next: Scope = { ...scope, item, i: Decimal.from(index) };
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    for (const [key, value] of Object.entries(item)) {
      // inputs、ctx、item、i 是保留名字，数据里的同名列不覆盖它们。
      if (key === "inputs" || key === "ctx" || key === "item" || key === "i") continue;
      defineKey(next, key, value);
    }
  }
  return next;
}

function missingPartial(node: PartialNode, runtime: TemplateRuntime): ExprError {
  const names = runtime.partialNames?.() ?? [];
  return new ExprError("EXPR", `没有登记名叫"${node.name}"的分片`, {
    line: node.line,
    column: node.column,
    hint: names.length > 0 ? `已登记的分片：${names.join("、")}` : "目前没有登记任何分片",
  });
}

/** 调用一个分片：参数在调用方的作用域里求值；版式分片另带 content（模板其余部分的渲染结果）。 */
function renderPartial(node: PartialNode, params: CompiledParam[], runtime: TemplateRuntime, scope: Scope, content?: Part): string {
  const render = runtime.partial?.(node.name);
  if (render === undefined) throw missingPartial(node, runtime);
  const depth: number = (scope[DEPTH_KEY] as number | undefined) ?? 0;
  if (depth >= MAX_PARTIAL_DEPTH) {
    throw new ExprError("LIMIT", `分片嵌套超过 ${MAX_PARTIAL_DEPTH} 层`, { line: node.line, column: node.column, hint: "分片不要互相引用成环" });
  }
  const args: Scope = {};
  for (const param of params) defineKey(args, param.name, evaluate(param.fn, scope, node));
  if (content !== undefined) defineKey(args, "content", new SafeString(content(scope)));
  const inner: Scope = { ...scope, ...args };
  Object.defineProperty(inner, DEPTH_KEY, { value: depth + 1, enumerable: false, writable: true, configurable: true });
  try {
    return render(inner);
  } catch (error) {
    throw wrapError(error, node);
  }
}

function compileNode(node: TNode, runtime: TemplateRuntime, top: boolean): Part {
  switch (node.type) {
    case "text": {
      const text = node.text;
      return () => text;
    }
    case "output": {
      const fn = compileAt(node.expr, node, runtime);
      return (scope) => runtime.stringify(evaluate(fn, scope, node), node.expr, scope);
    }
    case "if": {
      const branches = node.branches.map((branch) => ({
        test: branch.expr === null ? null : compileAt(branch.expr, branch, runtime),
        render: compileTemplateNodes(branch.body, runtime, false),
      }));
      return (scope) => {
        for (const branch of branches) {
          if (branch.test === null || isTruthy(evaluate(branch.test, scope, node))) return branch.render(scope);
        }
        return "";
      };
    }
    case "each": {
      const list = compileAt(node.expr, node, runtime);
      // 循环体里直接写当前项的字段名，不核对名字。
      runtime.unchecked?.(true);
      let render: TemplateFn;
      try {
        render = compileTemplateNodes(node.body, runtime, false);
      } finally {
        runtime.unchecked?.(false);
      }
      return (scope) => {
        const value = evaluate(list, scope, node);
        if (value === null || value === undefined) return "";
        if (!Array.isArray(value)) {
          throw new ExprError("EXPR", `模板第 ${node.line} 行：{{#each}} 要遍历的必须是数组，实际是${shapeOf(value)}`, {
            line: node.line,
            column: node.column,
            hint: "表格在模板里就是行数组；有多个产物的步骤写成 步骤名.产物名",
          });
        }
        let out = "";
        for (let index = 0; index < value.length; index += 1) out += render(itemScope(scope, value[index], index));
        return out;
      };
    }
    case "partial": {
      const layout = runtime.isLayout?.(node.name) ?? node.name === LAYOUT_PARTIAL;
      if (layout && !top) {
        throw new ExprError("EXPR", `版式分片 ${node.name} 只能写在模板的最外层`, {
          line: node.line,
          column: node.column,
          hint: "把 {{> layout …}} 移到模板第一行，其余内容都会作为正文交给它",
        });
      }
      // 分片有没有登记在编译时就查，不让它拖到运行期。
      if (runtime.partial?.(node.name) === undefined) throw missingPartial(node, runtime);
      const params = compileParams(node, runtime);
      return (scope) => renderPartial(node, params, runtime, scope);
    }
  }
}

/**
 * 编译一组节点。最外层（top 为真）里的版式分片包住其余节点：其余节点的渲染结果作为 content 传给它。
 * 返回的函数对作用域求值，返回文本。
 */
export function compileTemplateNodes(nodes: TNode[], runtime: TemplateRuntime, top = false): TemplateFn {
  const isLayout = (node: TNode): boolean => node.type === "partial" && (runtime.isLayout?.(node.name) ?? node.name === LAYOUT_PARTIAL);
  const layoutIndex = top ? nodes.findIndex(isLayout) : -1;
  if (layoutIndex >= 0) {
    const layout = nodes[layoutIndex] as PartialNode;
    const another = nodes.findIndex((node, index) => index !== layoutIndex && isLayout(node));
    if (another >= 0) {
      throw new ExprError("EXPR", "版式分片只能写一个", {
        line: nodes[another]?.line ?? 0,
        column: nodes[another]?.column ?? 0,
        hint: "一份模板只保留一个 {{> layout …}}",
      });
    }
    const params = compileParams(layout, runtime);
    if (runtime.partial?.(layout.name) === undefined) throw missingPartial(layout, runtime);
    const content = renderAll(nodes.filter((_, index) => index !== layoutIndex), runtime, top);
    return (scope) => renderPartial(layout, params, runtime, scope, content);
  }
  return renderAll(nodes, runtime, top);
}

function renderAll(nodes: TNode[], runtime: TemplateRuntime, top: boolean): TemplateFn {
  const parts = nodes.map((node) => compileNode(node, runtime, top));
  if (parts.length === 0) return () => "";
  if (parts.length === 1) return parts[0] as Part;
  return (scope) => parts.map((part) => part(scope)).join("");
}

/** html 目标不接受脚本：事件属性、script 标签、javascript 地址在编译时就报错。 */
function rejectScripts(source: string): void {
  const script = /<\s*script\b/i;
  // 事件属性：空白 + on 开头的名字 + = + 引号或字母。
  const handler = /\son[a-z]+\s*=\s*["'a-z]/i;
  const jsUrl = /javascript\s*:/i;
  if (script.test(source) || handler.test(source) || jsUrl.test(source)) {
    throw new ExprError("EXPR", "html 模板里不能有脚本（script 标签、on* 事件属性、javascript: 地址）", {
      hint: "网页目标只呈现数据，交互逻辑放在平台页面里；Markdown 内容请用 md(…) 助手转成 HTML 片段",
    });
  }
}

function stringifyFor(target: TemplateTarget, value: unknown, scope: Scope): string {
  if (isSafe(value)) return value.value;
  const text = plainText(value, timezoneOf(scope));
  if (target === "html") return escapeHtml(text);
  if (target === "md") return escapeMarkdown(text);
  return text;
}

/** 模板运行时：默认用表达式模块编译，带上目标对应的助手，登记默认版式与调用方给的分片。 */
export function createTemplateRuntime(options: TemplateOptions = {}, target: TemplateTarget = options.target ?? "none"): TemplateRuntime {
  const partials: Record<string, string> = { [LAYOUT_PARTIAL]: DEFAULT_LAYOUT, ...options.partials };
  const helpers = createHelpers({ target, fileUrl: options.fileUrl ?? defaultFileUrl });
  // 不核对名字的层数：循环体里直接写当前项的字段名，分片的参数是调用时才给的，这两处的表达式都不核对名字。
  let loose = 0;
  const compile = options.compile ?? ((source: string) => compileExpr(source, { allowedNames: loose > 0 ? undefined : options.allowedNames, extraFunctions: helpers }));
  const cache = new Map<string, TemplateFn>();
  // 正在编译的分片：编译期就能发现分片互相引用成环。
  const compiling: string[] = [];
  const runtime: TemplateRuntime = {
    compile,
    unchecked: (on: boolean) => {
      loose = Math.max(0, loose + (on ? 1 : -1));
    },
    stringify: (value, _source, scope) => stringifyFor(target, value, scope),
    partial: (name) => {
      const source = Object.hasOwn(partials, name) ? partials[name] : undefined;
      if (source === undefined) return undefined;
      const cached = cache.get(name);
      if (cached !== undefined) return cached;
      if (compiling.includes(name)) {
        throw new ExprError("EXPR", `分片互相引用成环：${[...compiling, name].join(" → ")}`, { hint: "分片不能直接或间接引用自己" });
      }
      compiling.push(name);
      loose += 1;
      let compiled: TemplateFn;
      try {
        compiled = compileTemplateNodes(parseTemplate(source), runtime, true);
      } finally {
        loose -= 1;
        compiling.pop();
      }
      cache.set(name, compiled);
      return compiled;
    },
    partialNames: () => Object.keys(partials),
    isLayout: (name) => name === LAYOUT_PARTIAL,
  };
  return runtime;
}

/** 编译一份模板。模板语法、表达式、未登记的分片与助手的问题在这里抛 ExprError。 */
export function compileTemplate(source: string, options: TemplateOptions = {}): TemplateFn {
  const target = options.target ?? "none";
  if (target === "html") rejectScripts(source);
  const render = compileTemplateNodes(parseTemplate(source), createTemplateRuntime(options, target), true);
  // 没给作用域就当空对象。
  return (scope) => render(scope ?? {});
}
