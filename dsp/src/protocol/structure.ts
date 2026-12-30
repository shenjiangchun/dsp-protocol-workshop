// 结构检查：形状表（与 dsp-protocol-2.0.xsd 对应）、按形状表做的通用检查，以及 XSD 表达不了的结构规则。
//
// 入口：
//   · checkXmlShape(ctx, root)：加载时调用，按形状表检查原始 XML 元素
//   · elementKids(ctx, el, path, parent)：检查与映射共用，逐个访问子元素并算好路径
//   · attrSpec / attrProblem：某个属性的形状说明与校验（映射时按它转换属性值）
//   · checkStructure(doc)：对加载好的模型执行 XSD 表达不了的结构规则
//
// 通用检查（SCHEMA）：必填属性、枚举、整数范围、时长等词法、列表、未知元素与属性、出现次数、
// 不该有文本的元素里出现文本、键重复、嵌套过深。带命名空间前缀的元素是插件元素，只允许出现在 <step> 与 <expose> 里。
//
// XSD 表达不了的结构规则（SCHEMA），对应 sdd/specs/001-protocol/design.md 的“结构规则”表：
//   1. step.tool 是内置工具时，步骤体必须匹配：sql↔sql 或 query（声明式写法，内核转写成 SQL）；formula↔至少一个算子；
//      expr↔expr；script↔code 且至少一个 out；http↔request；render↔to；llm↔prompt；protocol↔call
//   2. 不属于该工具的步骤体元素不得出现
//   3. sql 必须有 datasource
//   4. script 的 capabilities 只能为空或 compute
//   5. 属性值里出现运算符而该属性不是字面量属性 → 提示“表达式写到子元素正文里”。对未知属性报这一条
//      （典型场景是把表达式写成了属性，如 <when test="a &gt; 12">）；已知的非字面量属性报更准确的词法说明
// 另有五条依据 XSD 与设计稿的文档注释补上的形状规则：
//   6. 正文元素（sql、query、expr、code、request、auth、body、template、sheets、call、prompt）各至多一次；
//      template 与 sheets 不能并存；sql 与 query 也不能并存
//   7. call 的 version 与 alias 二选一
//   8. datasource、maxRows、onTruncate 只用于 sql；to 只用于 render：属性写了却不生效，比报错更危险

import type { Issue } from "../core/errors.ts";
import type { XmlElement } from "../xml/index.ts";
import { walk } from "../xml/index.ts";
import { allSteps } from "./graph.ts";
import { isBuiltinTool, makeIssue, pathOf } from "./model.ts";
import { ATTRS, attrsOf, attrProblem, attrSpec, BOUNDS, FLOW_NODES, FORMULA_OPERATORS, KIDS, MAX_DEPTH, NODE_CONTAINERS, OPERATORS, TEXT_ELEMENTS } from "./shape.ts";
import type { AttrSpec } from "./shape.ts";
import type { BuiltinTool, IssueAt, PathKey, ProtocolCallDecl, ProtocolDoc, StepNode } from "./model.ts";

// ───────────── 子元素与路径 ─────────────

/** 检查与映射共用的上下文。 */
export interface ShapeContext {
  /** 协议命名空间对应的前缀：默认命名空间时为空串，写成 <dsp:protocol> 时是 "dsp:"。 */
  prefix: string;
  errors: Issue[];
}

/** 元素的一个子元素。 */
export interface Kid {
  el: XmlElement;
  /** 协议命名空间里的元素名；插件元素（带别的命名空间前缀）为 undefined。 */
  local: string | undefined;
  /** 是否属于协议命名空间。 */
  dsp: boolean;
  /** 在同名兄弟里的序号，从 1 开始。 */
  n: number;
  /** 协议里的位置。 */
  path: string;
  /** 键（id 或 name）与前面的兄弟重复。 */
  duplicate: PathKey | undefined;
}

/** 按属性定位的键：步骤按 id；入参（inputs 下）、输出、用例、并发分支按 name。 */
function keyOf(local: string, parent: string): PathKey["attr"] | undefined {
  if (local === "step") return "id";
  if (local === "output" || local === "case" || local === "branch" || (local === "param" && parent === "inputs")) return "name";
  return undefined;
}

/** 名字在同一个容器里必须唯一、但路径不按键定位的元素：步骤里的 in、out、opt 按 name 唯一。 */
function uniqueNameOf(local: string, parent: string): PathKey["attr"] | undefined {
  return parent === "step" && (local === "in" || local === "out" || local === "opt") ? "name" : undefined;
}

/** 逐个访问 el 的元素子节点，算好序号与路径。parent 是 el 的元素名。 */
export function* elementKids(ctx: ShapeContext, el: XmlElement, path: string, parent: string): Generator<Kid> {
  const counts = new Map<string, number>();
  const keys = new Set<string>();
  for (const node of el.children) {
    if (node.type !== "element") continue;
    const dsp = ctx.prefix === "" ? !node.name.includes(":") : node.name.startsWith(ctx.prefix);
    const local = dsp ? node.name.slice(ctx.prefix.length) : undefined;
    const n = (counts.get(node.name) ?? 0) + 1;
    counts.set(node.name, n);
    const attr = local === undefined ? undefined : (keyOf(local, parent) ?? uniqueNameOf(local, parent));
    const value = attr === undefined ? undefined : node.attrs[attr];
    let key: PathKey | undefined;
    let duplicate: PathKey | undefined;
    if (attr !== undefined && value !== undefined && value !== "") {
      if (keys.has(`${attr}:${value}`)) duplicate = { attr, value };
      else {
        keys.add(`${attr}:${value}`);
        if (keyOf(local ?? "", parent) !== undefined) key = { attr, value };
      }
    }
    yield { el: node, local, dsp, n, path: pathOf(path, local ?? node.name, n, key), duplicate };
  }
}

// ───────────── 通用形状检查 ─────────────

const OPERATOR = /[<>]|\|\||&&|==|!=|=>/;
const FLOW_LIST = FLOW_NODES.split(" ");
const isKnown = (name: string): boolean => name in ATTRS || name in KIDS || TEXT_ELEMENTS.has(name);

/** 个别必填属性缺了的时候，光说“写上它”不够，要说清楚写什么、这一步是怎么运转的。 */
const MISSING_HINT: Readonly<Record<string, string>> = {
  "join.left": 'join 的 left 写 from 里的一个名字，是要当作左表的那个步骤，例如 <join left="monthly" right="target" on="region_code"/>。join 会用 left、right 两张表重新开始，前面算子的结果不延续；要先汇总再关联，就拆成两个步骤',
  "join.right": 'join 的 right 写 from 里的一个名字，是要关联过来的那个步骤，例如 <join left="monthly" right="target" on="region_code"/>',
};

function fail(ctx: ShapeContext, rule: string, message: string, hint: string, el: XmlElement, path: string): void {
  ctx.errors.push(makeIssue("SCHEMA", rule, message, hint, { path, line: el.line }));
}

function checkElement(ctx: ShapeContext, el: XmlElement, local: string, path: string, parent: string | undefined): void {
  const specs = attrsOf(local, parent) ?? {};
  const allowed = KIDS[local]?.split(" ") ?? [];
  const names = (list: readonly string[]): string => list.join("、");
  for (const [name, value] of Object.entries(el.attrs)) {
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;
    const spec = attrSpec(local, name, parent);
    if (spec === undefined) {
      const operator = OPERATOR.exec(value);
      if (operator !== null) {
        fail(ctx, "ATTR_EXPRESSION", `属性 "${name}" 的值里有运算符 "${operator[0]}"：属性里只放标识、枚举、数字和字面量`, "表达式要写到子元素的正文中，例如 <test><![CDATA[ a > 12 ]]></test>、<filter><![CDATA[ amount > 100 ]]></filter>；删掉这个属性", el, path);
      } else {
        fail(ctx, "ATTR_UNKNOWN", `元素 <${local}> 上出现了未知属性 "${name}"`, `删除 "${name}"；<${local}> 允许的属性：${names(Object.keys(specs)) || "无"}`, el, path);
      }
      continue;
    }
    // 必填属性写了空串：只报“缺少必填属性”，不再叠一条值不合法
    const problem = spec.req && value === "" ? undefined : attrProblem(spec, name, value, local);
    if (problem !== undefined) fail(ctx, "ATTR_VALUE", problem[0], problem[1], el, path);
  }
  for (const [name, code] of Object.entries(specs)) {
    if (code.endsWith("!") && (el.attrs[name] === undefined || el.attrs[name] === "")) {
      fail(ctx, "ATTR_MISSING", `元素 <${local}> 缺少必填属性 "${name}"`, MISSING_HINT[`${local}.${name}`] ?? `在 <${local}> 上写 ${name}="…"`, el, path);
    }
  }

  if (!TEXT_ELEMENTS.has(local)) {
    for (const node of el.children) {
      if (node.type === "text" && node.value.trim() !== "") {
        fail(ctx, "TEXT_UNEXPECTED", `元素 <${local}> 里不允许出现文本`, "文本只能写在指定的正文元素里；说明请写成 XML 注释 <!-- … -->", el, path);
      }
    }
  }
  const counts = new Map<string, number>();
  const last = new Map<string, Kid>();
  let nodes = 0;
  for (const kid of elementKids(ctx, el, path, local)) {
    const name = kid.local;
    // 步骤名的唯一性是语义规则，由 graph.ts 报告（互斥分支里允许同名）；这里的重复标记只让后一个的路径带上序号
    if (kid.duplicate !== undefined && name !== "step") {
      const { attr, value } = kid.duplicate;
      fail(ctx, "KEY_DUPLICATE", `元素 <${name}> 的 ${attr} "${value}" 重复`, `${attr} 在同一个容器里必须唯一：给第二个换个名字，或删掉重复的`, kid.el, kid.path);
    }
    if (!kid.dsp) {
      if (local !== "step" && local !== "expose") {
        fail(ctx, "PLUGIN_ELEMENT", `带命名空间前缀的元素 <${kid.el.name}> 只能出现在 <step> 与 <expose> 里`, "删掉这个插件元素，或把它移到 <step> 或 <expose> 里", kid.el, kid.path);
      }
      continue;
    }
    if (name === undefined || !isKnown(name)) {
      fail(ctx, "ELEMENT_UNKNOWN", `出现了未知元素 <${kid.el.name}>`, `删掉它；<${local}> 里只能出现：${names(allowed)}`, kid.el, kid.path);
      continue;
    }
    if (!allowed.includes(name)) {
      fail(ctx, "ELEMENT_UNEXPECTED", `元素 <${local}> 里不允许出现 <${name}>`, `删掉 <${name}>；<${local}> 里只能出现：${names(allowed)}`, kid.el, kid.path);
      continue;
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
    last.set(name, kid);
    if (FLOW_LIST.includes(name)) nodes++;
    checkElement(ctx, kid.el, name, kid.path, local);
  }
  for (const [name, [min, max]] of Object.entries(BOUNDS[local] ?? {})) {
    const count = counts.get(name) ?? 0;
    // 根元素在路径里是隐含的：根下的段落写 meta、flow，不写 protocol/flow
    if (count < min) fail(ctx, "ELEMENT_MISSING", `元素 <${local}> 里缺少 <${name}>：至少要有 ${min} 个`, `在 <${local}> 里补上 <${name}>`, el, path === "protocol" ? name : `${path}/${name}`);
    const extra = count > max ? last.get(name) : undefined;
    if (extra !== undefined) fail(ctx, "ELEMENT_TOO_MANY", `元素 <${local}> 里的 <${name}> 最多出现 ${max} 次，这里有 ${count} 个`, `删掉多余的 <${name}>`, extra.el, extra.path);
  }
  if (NODE_CONTAINERS.has(local) && nodes === 0) {
    fail(ctx, "BODY_EMPTY", `元素 <${local}> 里至少要有一个步骤或控制结构`, "放一个 <step> 或控制结构，或删掉这个空容器", el, path);
  }
}

/** 按形状表检查整棵树。嵌套过深时不递归，返回 false。 */
export function checkXmlShape(ctx: ShapeContext, root: XmlElement): boolean {
  let depth = 0;
  walk(root, (_node, parents) => {
    if (parents.length > depth) depth = parents.length;
  });
  if (depth > MAX_DEPTH) {
    fail(ctx, "NESTING", `嵌套深度 ${depth} 超过上限 ${MAX_DEPTH}`, "减少控制结构的嵌套，或删掉多余的、闭合错误的元素", root, "protocol");
    return false;
  }
  checkElement(ctx, root, "protocol", "protocol", undefined);
  return true;
}

// ───────────── XSD 表达不了的结构规则 ─────────────

/** 每个内置工具允许出现的步骤体元素（in、out 对所有工具通用，不在此列）。 */
const BODY_ELEMENTS: Readonly<Record<BuiltinTool, readonly string[]>> = {
  sql: ["sql", "query"], formula: FORMULA_OPERATORS, expr: ["expr"], script: ["code"], http: ["request", "auth", "body"],
  render: ["template", "sheets", "opt"], llm: ["prompt"], protocol: ["call", "arg"],
};
/** 每个内置工具必须有的正文元素（列出多个时有一个即可）。 */
const REQUIRED: Readonly<Record<BuiltinTool, readonly string[]>> = {
  sql: ["sql", "query"], formula: FORMULA_OPERATORS, expr: ["expr"], script: ["code"], http: ["request"], render: [], llm: ["prompt"], protocol: ["call"],
};
const REQUIRED_HINT: Readonly<Record<string, string>> = {
  sql: '写 <sql><![CDATA[ SELECT … ]]></sql>，或写声明式的 <query>（from、dim、agg、where、order），由内核转写成数据源方言的 SQL',
  expr: "写 <expr><![CDATA[ 表达式 ]]></expr>",
  code: "写 <code lang=\"javascript\" capabilities=\"compute\"><![CDATA[ … ]]></code>",
  request: "写 <request method=\"GET\" url=\"https://…\">…</request>",
  prompt: "写 <prompt><![CDATA[ 提示词 ]]></prompt>",
  call: "写 <call id=\"被调协议的标识\" alias=\"stable\"/>（跟随生效版本）或 <call id=\"被调协议的标识\" version=\"1\"/>（固定版本号，纯整数），二者必须且只能写一个",
};
/** 至多出现一次的正文元素 */ const SINGLETON_BODIES: readonly string[] = ["sql", "query", "expr", "code", "request", "auth", "body", "template", "sheets", "call", "prompt"];

function at(step: StepNode, path: string = step.path, line: number = step.line): IssueAt {
  return { path, line, stepId: step.id };
}

function add(issues: Issue[], rule: string, message: string, hint: string, where: IssueAt): void {
  issues.push(makeIssue("SCHEMA", rule, message, hint, where));
}

function checkBuiltinTool(step: StepNode, tool: BuiltinTool, issues: Issue[]): void {
  const kinds = step.bodyElements.map((element) => element.kind);
  const required = REQUIRED[tool];
  if (required.length > 0 && !required.some((kind) => kinds.includes(kind))) {
    const formula = tool === "formula";
    add(issues, "BODY_MISSING", formula ? '工具为 "formula" 的步骤一个算子都没有' : `工具为 "${tool}" 的步骤缺少 <${required[0]}> 元素`, formula ? `至少写一个算子（${OPERATORS}），例如 <select><col name="region_code"/></select>` : `${REQUIRED_HINT[tool]}；工具名与步骤体要匹配`, at(step));
  }
  if (tool === "sql" && !step.datasource) {
    add(issues, "SQL_DATASOURCE_MISSING", '工具为 "sql" 的步骤缺少 datasource：SQL 只在数据源执行，没有内存 SQL', '在 <step> 上写 datasource="数据源标识"', at(step));
  }
  if (tool === "render" && !step.to) {
    add(issues, "RENDER_TARGET_MISSING", '工具为 "render" 的步骤缺少 to：没有指定渲染目标', '在 <step> 上写 to="目标"，例如 md、html、txt、csv、xlsx、png、pdf', at(step));
  }
  if (tool === "script" && step.outs.length === 0) {
    add(issues, "SCRIPT_OUT_MISSING", '工具为 "script" 的步骤没有声明 <out>：运行器要按声明校验返回值', '至少写一个 <out name="…" type="…"/>，名称与脚本返回对象的键一致', at(step));
  }
  for (const element of step.bodyElements) {
    if (!BODY_ELEMENTS[tool].includes(element.kind)) {
      add(issues, "BODY_FOREIGN", `<${element.kind}> 不属于 ${tool} 工具的步骤体`, `${tool} 的步骤体只能是：${BODY_ELEMENTS[tool].join("、")}。删掉这个元素，或把 tool 改成对应的工具`, at(step, element.path, element.line));
    }
  }
  const seen = new Set<string>();
  for (const element of step.bodyElements) {
    if (!SINGLETON_BODIES.includes(element.kind)) continue;
    if (seen.has(element.kind)) add(issues, "BODY_DUPLICATE", `步骤体元素 <${element.kind}> 出现了多次：一个步骤只能有一个 <${element.kind}>`, `删掉多余的 <${element.kind}>；需要多段逻辑时拆成多个步骤`, at(step, element.path, element.line));
    seen.add(element.kind);
  }
  const mix = step.bodyElements.find((element) => element.kind === "sheets");
  if (seen.has("template") && mix !== undefined) {
    add(issues, "BODY_RENDER_MIX", "render 步骤的正文只能是 <template> 或 <sheets> 中的一个，不能两者都有", "模板类目标（md、html、txt、png、svg）用 <template>；工作簿（xlsx）用 <sheets>", at(step, mix.path, mix.line));
  }
  if (seen.has("sql") && seen.has("query")) {
    const declared = step.bodyElements.find((element) => element.kind === "query");
    add(issues, "BODY_SQL_QUERY_MIX", "sql 步骤的正文只能是 <sql> 或 <query> 中的一个，不能两者都有", "声明式的用 <query>；<query> 表达不了的才手写 <sql>，删掉另一个", at(step, declared?.path, declared?.line));
  }
  const capabilities = step.body.kind === "script" ? step.body.capabilities.join(",") : "";
  if (capabilities !== "" && capabilities !== "compute") {
    add(issues, "SCRIPT_CAPABILITY", `script 的 capabilities 只能为空或 compute，这里是 "${capabilities}"`, '改成 capabilities="compute"，或删掉这个属性；需要其他能力的脚本第一版不能运行', at(step, step.body.path, step.body.line));
  }
}

/** 工具专属的属性不得用在别的工具上。 */
function checkToolAttributes(step: StepNode, tool: BuiltinTool, issues: Issue[]): void {
  const misplaced: Array<[string, string, boolean]> = [
    ["datasource", "sql", step.datasource !== undefined],
    ["maxRows", "sql", step.maxRows !== undefined],
    ["onTruncate", "sql", step.onTruncate === "allow"],
    ["to", "render", step.to !== undefined],
  ];
  for (const [name, owner, isUsed] of misplaced) {
    if (isUsed && owner !== tool) {
      add(issues, "ATTR_TOOL_MISMATCH", `属性 "${name}" 只用于 ${owner} 工具，这里的工具是 "${tool}"，写了也不生效`, "删掉这个属性", at(step));
    }
  }
}

/** 对加载好的协议执行本文件开头列出的结构规则，返回全部问题。 */
export function checkStructure(doc: ProtocolDoc): Issue[] {
  const issues: Issue[] = [];
  for (const step of allSteps(doc)) {
    if (isBuiltinTool(step.tool)) {
      checkBuiltinTool(step, step.tool, issues);
      checkToolAttributes(step, step.tool, issues);
    }
    if (step.body.kind === "protocol") {
      const call: ProtocolCallDecl = step.body.call;
      const both = call.version !== undefined && call.alias !== undefined;
      if (both || (call.version === undefined && call.alias === undefined)) {
        add(issues, "CALL_TARGET", both ? "<call> 同时写了 version 与 alias：固定版本与稳定别名只能选一个" : "<call> 既没有 version 也没有 alias：要指定固定版本或稳定别名", both ? '删掉 version 或 alias 中的一个：跟随生效版本写 alias="stable"；固定版本写 version="1"（纯整数，不带 v），例如 <call id="' + call.id + '" alias="stable"/>' : '写 alias="stable"（跟随生效版本），或写 version="1"（固定版本，纯整数不带 v），例如 <call id="' + call.id + '" alias="stable"/>', at(step, call.path, call.line));
      }
    }
  }
  return issues;
}

// 算子元素名与形状表的访问口：加载器从这里引，位置不变
export { attrProblem, attrSpec, FORMULA_OPERATORS, MAX_DEPTH } from "./shape.ts";
export type { AttrSpec } from "./shape.ts";
