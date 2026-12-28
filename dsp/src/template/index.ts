// 模板模块的对外接口：一套模板语法，用在文本渲染（md、html、txt）与 SQL 渲染两处。
//
//   compileTemplate(source, { target })   文本渲染：按目标转义，带模板助手与分片
//   parseTemplate(source)                 只解析，得到语法树
//   compileTemplateNodes(nodes, runtime)  自己决定值怎么写出（SQL 模板写成类型化字面量时用）
//
// 语法：{{ 表达式 }}、{{#if}} … {{else}} … {{/if}}、{{#each}} … {{/each}}、{{> 分片 名字=值 }}。
// 没有三重大括号：只有已登记的助手（md、table、image）能产出不转义的 HTML。

export type { Pos, TBranch, TNode, TParam } from "./ast.ts";
export type { TemplateFn, TemplateOptions, TemplateRuntime, TemplateTarget } from "./compile.ts";
export { compileTemplate, compileTemplateNodes, createTemplateRuntime, LAYOUT_PARTIAL, templateIssue } from "./compile.ts";
export { SafeString, escapeHtml, escapeMarkdown, isSafe } from "./escape.ts";
export { formatDecimal, formatFixed, formatNumber, parseNumberPattern, plainText, timezoneOf, toJsonPlain } from "./format.ts";
export { HELPER_NAMES } from "./helpers.ts";
export { DEFAULT_LAYOUT } from "./layout.ts";
export { markdownToHtml, renderInline } from "./markdown.ts";
export { parseTemplate, positionAt } from "./parse.ts";
