// XML → ProtocolDoc：解析 XML、识别命名空间、按形状表做通用检查（structure.ts）、映射成模型。
//
// · XML 语法错误转成 Issue（XML_PARSE，带行列）；形状问题（SCHEMA）由 structure.ts 的通用检查产生。
// · 带命名空间前缀的元素是插件元素：只允许出现在 <step> 与 <expose> 里，映射时跳过。
// · 形状有问题时仍然尽力给出 doc（缺的段落按空、非法的值按默认处理），后续检查才能接着报；
//   根元素不是 <protocol> 或嵌套过深时没有 doc。

import type { Issue } from "../core/errors.ts";
import type { XmlElement } from "../xml/index.ts";
import { XmlError, parseXml } from "../xml/index.ts";
import type { QueryDecl } from "../query/ast.ts";
import { dialectOf, toSql } from "../query/index.ts";
import { mapQuery } from "./load-query.ts";
import { at, childText, named, shape, TX } from "./map-util.ts";
import type { ShapeContext } from "./structure.ts";
import { checkXmlShape, elementKids, FORMULA_OPERATORS } from "./structure.ts";
import { DSP_NAMESPACE, SCHEMA_VERSION, makeIssue, parseFields, splitList } from "./model.ts";
import type {
  ApiDecl, ChooseNode, DeliverDecl, EventDecl, ExposeDecl, FlowNode, FormulaOpDecl, FormulaOpDeclOf, ForEachNode, HttpAuthDecl,
  HttpBodyDecl, HttpRequestDecl, InputParam, IntentDecl, McpDecl, MetaDecl, NamedText, OutputDecl, ParallelNode, Policies,
  ProductDecl, ProtocolCallDecl, ProtocolDoc, Provenance, RepeatNode, ScheduleDecl, SemanticBinding, SheetDecl, StepBody,
  StepBodyOf, StepInput, StepNode, TestCase,
} from "./model.ts";

export interface LoadResult {
  doc?: ProtocolDoc;
  errors: Issue[];
}

/** 决定正文类型的正文元素。其余步骤体元素（auth、body、opt、arg）附着在正文上。 */
const PRIMARY: ReadonlySet<string> = new Set(["sql", "query", "expr", "code", "request", "template", "sheets", "prompt", "call", ...FORMULA_OPERATORS]);
const BODY_LEVEL: ReadonlySet<string> = new Set([...PRIMARY, "auth", "body", "opt", "arg"]);
/** 正文元素归属的正文类型。 */
const BODY_KIND: Readonly<Record<string, StepBody["kind"]>> = Object.fromEntries([
  ...FORMULA_OPERATORS.map((op) => [op, "formula"]),
  ["sql", "sql"], ["query", "sql"], ["expr", "expr"], ["code", "script"], ["request", "http"], ["template", "render"],
  ["sheets", "render"], ["prompt", "llm"], ["call", "protocol"],
]);
const STEP_FIELDS = [
  "id", "tool", "from", "timeout:timeoutMs", "retry", "retryOn", "onError", "fallback", "datasource", "maxRows", "onTruncate", "to",
] as const;

// ───────────── 读取属性与正文 ─────────────

// ───────────── 步骤 ─────────────

type Op<K extends FormulaOpDecl["op"]> = FormulaOpDeclOf<K>;

function mapOperator(ctx: ShapeContext, kind: string, el: XmlElement, path: string): FormulaOpDecl {
  const place = at(el, path);
  switch (kind) {
    case "select":
      return {
        op: "select", ...place,
        cols: [...elementKids(ctx, el, path, "select")].filter((kid) => kid.local === "col")
          .map((kid) => shape<{ name: string; as?: string }>({ name: "" }, kid.el, "col", ["name", "as"])),
      };
    case "filter":
      return { op: "filter", where: TX(el), ...place };
    case "derive":
      return shape<Op<"derive">>({ op: "derive", name: "", expr: TX(el), ...place }, el, "derive", ["name", "func", "partitionBy", "orderBy", "offset"]);
    case "join":
      return shape<Op<"join">>({ op: "join", left: "", right: "", on: [], type: "left", cardinality: undefined, ...place }, el, "join", ["left", "right", "on", "type", "cardinality"]);
    case "aggregate":
      return shape<Op<"aggregate">>(
        {
          op: "aggregate", by: [], ...place,
          columns: [...elementKids(ctx, el, path, "aggregate")].filter((kid) => kid.local === "column")
            .map((kid) => shape<Op<"aggregate">["columns"][number]>({ func: "sum", as: "" }, kid.el, "column", ["func", "field", "as", "orderBy"])),
        },
        el, "aggregate", ["by"],
      );
    case "sort":
      return shape<Op<"sort">>({ op: "sort", by: [], ...place }, el, "sort", ["by"]);
    case "pivot":
      return shape<Op<"pivot">>({ op: "pivot", rows: [], columns: "", value: "", agg: "sum", ...place }, el, "pivot", ["rows", "columns", "value", "agg"]);
    case "unpivot":
      return shape<Op<"unpivot">>({ op: "unpivot", columns: [], name: "", value: "", ...place }, el, "unpivot", ["columns", "name", "value"]);
    case "limit":
      return shape<Op<"limit">>({ op: "limit", count: 0, ...place }, el, "limit", ["count", "offset"]);
    case "union":
      return shape<Op<"union">>({ op: "union", with: [], ...place }, el, "union", ["with"]);
    default:
      return shape<Op<"unnest">>({ op: "unnest", ...place }, el, "unnest", ["field"]);
  }
}

function mapRequest(ctx: ShapeContext, el: XmlElement, path: string): HttpRequestDecl {
  const request = shape<HttpRequestDecl>({ method: "GET", url: "", params: [], headers: [], ...at(el, path) }, el, "request", ["method", "url", "effect"]);
  for (const kid of elementKids(ctx, el, path, "request")) {
    if (kid.local === "param") request.params.push(named(kid.el, kid.path));
    if (kid.local === "header") request.headers.push(named(kid.el, kid.path));
  }
  return request;
}

/** 步骤体里各元素的映射结果，最后按第一个正文元素组装成 StepBody。 */
interface BodyParts {
  sql?: string;
  query?: QueryDecl;
  expr?: string;
  template?: string;
  sheets?: SheetDecl[];
  request?: HttpRequestDecl;
  auth?: HttpAuthDecl;
  httpBody?: HttpBodyDecl;
  script?: StepBodyOf<"script">;
  llm?: StepBodyOf<"llm">;
  call?: ProtocolCallDecl;
}

function mapStep(ctx: ShapeContext, el: XmlElement, path: string): StepNode {
  const place = at(el, path);
  const step: StepNode = shape<StepNode>(
    {
      kind: "step", id: "", tool: "", from: [], retry: 0, retryOn: [], onError: "abort", onTruncate: "error",
      ins: [], outs: [], body: { kind: "none", ...place }, bodyElements: [], ...place,
    },
    el, "step", STEP_FIELDS,
  );
  const ops: FormulaOpDecl[] = [];
  const options: Record<string, string> = {};
  const args: NamedText[] = [];
  const parts: BodyParts = {};
  let primary: string | undefined;
  let bodyPlace = place;
  for (const kid of elementKids(ctx, el, path, "step")) {
    const kind = kid.local;
    const child = kid.el;
    const childAt = at(child, kid.path);
    if (kind === "in") {
      step.ins.push(shape<StepInput>({ name: "", from: "", ...childAt }, child, "in", ["name", "from"]));
      continue;
    }
    if (kind === "out") {
      step.outs.push(shape<ProductDecl>({ name: "", ...childAt }, child, "out", ["name", "type", "media", "fields", "source"]));
      continue;
    }
    if (kind === undefined || !BODY_LEVEL.has(kind)) continue; // 插件元素；未知元素由形状检查报告
    step.bodyElements.push({ kind, ...childAt });
    if (primary === undefined && PRIMARY.has(kind)) {
      primary = kind;
      // formula 的正文是一串算子，render 的正文由 template、sheets、opt 共同组成：位置都记在步骤上。
      bodyPlace = BODY_KIND[kind] === "render" || BODY_KIND[kind] === "formula" ? place : childAt;
    }
    switch (kind) {
      case "sql": case "expr": case "template":
        parts[kind] = TX(child);
        break;
      case "query":
        parts.query = mapQuery(ctx, child, kid.path);
        break;
      case "auth":
        parts.auth = shape<HttpAuthDecl>({ cred: "", ...childAt }, child, "auth", ["cred", "header"]);
        break;
      case "body":
        parts.httpBody = shape<HttpBodyDecl>({ media: "application/json", text: TX(child), ...childAt }, child, "body", ["media"]);
        break;
      case "opt":
        options[child.attrs.name ?? ""] = child.attrs.value ?? "";
        break;
      case "arg":
        args.push(named(child, kid.path));
        break;
      case "prompt":
        parts.llm = shape<StepBodyOf<"llm">>({ kind: "llm", prompt: TX(child), ...childAt }, child, "prompt", ["model", "maxTokens"]);
        break;
      case "code":
        parts.script = shape<StepBodyOf<"script">>(
          { kind: "script", lang: "", code: TX(child), capabilities: [], libs: [], ...childAt }, child, "code", ["lang", "capabilities", "libs", "memory:memoryMb"],
        );
        break;
      case "request":
        parts.request = mapRequest(ctx, child, kid.path);
        break;
      case "call":
        parts.call = shape<ProtocolCallDecl>({ id: "", ...childAt }, child, "call", ["id", "version", "alias"]);
        break;
      case "sheets": {
        const sheets: SheetDecl[] = [];
        for (const sheet of elementKids(ctx, child, kid.path, "sheets")) {
          if (sheet.local !== "sheet") continue;
          sheets.push(shape<SheetDecl>({ name: "", from: "", ...at(sheet.el, sheet.path) }, sheet.el, "sheet", ["name", "from", "columns", "formats"]));
        }
        parts.sheets = sheets;
        break;
      }
      default:
        ops.push(mapOperator(ctx, kind, child, kid.path));
    }
  }
  step.body = buildBody(primary, bodyPlace, parts, ops, options, args);
  // render 的序列化器目标（csv、jsonl）与文件转换目标（pdf、docx）没有正文元素。
  if (primary === undefined && step.tool === "render") step.body = { kind: "render", options, ...place };
  return step;
}

type Place = { path: string; line: number };

function buildBody(primary: string | undefined, place: Place, parts: BodyParts, ops: FormulaOpDecl[], options: Record<string, string>, args: NamedText[]): StepBody {
  switch (primary === undefined ? "none" : BODY_KIND[primary]) {
    case "none": return { kind: "none", ...place };
    case "sql": {
      const query = parts.query;
      // <query> 先按通用写法转写出一份；规则检查时再按数据源方言重写
      const lowered = query !== undefined && query.table !== "" && query.columns.length > 0 ? toSql(query, { dialect: dialectOf(undefined) }) : "";
      return { kind: "sql", sql: parts.sql ?? lowered, ...(query === undefined ? {} : { query }), ...place };
    }
    case "expr": return { kind: "expr", expr: parts.expr ?? "", ...place };
    case "formula": return { kind: "formula", ops, ...place };
    case "script": return parts.script ?? { kind: "none", ...place };
    case "llm": return parts.llm ?? { kind: "none", ...place };
    case "http": {
      if (parts.request === undefined) return { kind: "none", ...place };
      const body: StepBodyOf<"http"> = { kind: "http", request: parts.request, ...place };
      if (parts.auth !== undefined) body.auth = parts.auth;
      if (parts.httpBody !== undefined) body.body = parts.httpBody;
      return body;
    }
    case "render": {
      const body: StepBodyOf<"render"> = { kind: "render", options, ...place };
      if (parts.template !== undefined) body.template = parts.template;
      if (parts.sheets !== undefined) body.sheets = parts.sheets;
      return body;
    }
    default:
      return { kind: "protocol", call: parts.call ?? { id: "", ...place }, args, ...place };
  }
}

// ───────────── 编排与顶层各段 ─────────────

function mapNodes(ctx: ShapeContext, el: XmlElement, path: string, parent: string): FlowNode[] {
  const out: FlowNode[] = [];
  for (const kid of elementKids(ctx, el, path, parent)) {
    const node = kid.local === undefined ? undefined : mapNode(ctx, kid.local, kid.el, kid.path);
    if (node !== undefined) out.push(node);
  }
  return out;
}

function mapNode(ctx: ShapeContext, local: string, el: XmlElement, path: string): FlowNode | undefined {
  const place = at(el, path);
  switch (local) {
    case "step":
      return mapStep(ctx, el, path);
    case "choose": {
      const node: ChooseNode = { kind: "choose", branches: [], ...place };
      for (const kid of elementKids(ctx, el, path, "choose")) {
        if (kid.local === "when") {
          const test = childText(ctx, kid.el, kid.path, "when", "test");
          node.branches.push({ test, body: mapNodes(ctx, kid.el, kid.path, "when"), ...at(kid.el, kid.path) });
        }
        if (kid.local === "otherwise") node.otherwise = mapNodes(ctx, kid.el, kid.path, "otherwise");
      }
      return node;
    }
    case "forEach": {
      const node = shape<ForEachNode>({ kind: "forEach", over: "", maxIterations: 1, concurrency: 1, body: [], ...place }, el, "forEach", ["over", "maxIterations", "concurrency"]);
      node.body = mapNodes(ctx, el, path, "forEach");
      return node;
    }
    case "repeat": {
      const node = shape<RepeatNode>({ kind: "repeat", until: childText(ctx, el, path, "repeat", "until"), maxIterations: 1, body: [], ...place }, el, "repeat", ["maxIterations"]);
      node.body = mapNodes(ctx, el, path, "repeat");
      return node;
    }
    case "parallel": {
      const node: ParallelNode = { kind: "parallel", branches: [], ...place };
      for (const kid of elementKids(ctx, el, path, "parallel")) {
        if (kid.local === "branch") node.branches.push({ name: kid.el.attrs.name ?? "", body: mapNodes(ctx, kid.el, kid.path, "branch"), ...at(kid.el, kid.path) });
      }
      return node;
    }
    default:
      return undefined;
  }
}

function mapExpose(ctx: ShapeContext, el: XmlElement, path: string): ExposeDecl[] {
  const out: ExposeDecl[] = [];
  for (const kid of elementKids(ctx, el, path, "expose")) {
    const place = at(kid.el, kid.path);
    if (kid.local === "api") {
      const api = shape<ApiDecl>({ kind: "api", method: "GET", urlPath: "", auth: "sso", ...place }, kid.el, "api", ["method", "path:urlPath", "auth", "rate", "returns"]);
      const scopes = splitList(kid.el.attrs.scopes);
      if (scopes.length > 0) api.scopes = scopes;
      out.push(api);
    } else if (kid.local === "mcp") {
      out.push(shape<McpDecl>({ kind: "mcp", tool: "", ...place }, kid.el, "mcp", ["tool", "description"]));
    } else if (kid.local === "schedule") {
      const schedule = shape<ScheduleDecl>({ kind: "schedule", cron: "", args: [], ...place }, kid.el, "schedule", ["cron", "tz"]);
      for (const part of elementKids(ctx, kid.el, kid.path, "schedule")) {
        if (part.local === "arg") schedule.args.push(named(part.el, part.path));
        if (part.local === "deliver") {
          schedule.deliver = shape<DeliverDecl>({ url: "", method: "POST", cred: "", ...at(part.el, part.path) }, part.el, "deliver", ["url", "method", "cred", "with", "body"]);
        }
      }
      out.push(schedule);
    } else if (kid.local === "event") {
      const event = shape<EventDecl>({ kind: "event", topic: "", args: [], ...place }, kid.el, "event", ["topic"]);
      for (const part of elementKids(ctx, kid.el, kid.path, "event")) {
        if (part.local === "arg") event.args.push(named(part.el, part.path));
      }
      out.push(event);
    }
  }
  return out;
}

function mapCase(ctx: ShapeContext, el: XmlElement, path: string): TestCase {
  const testCase = shape<TestCase>({ name: "", with: [], expects: [], ...at(el, path) }, el, "case", ["name", "label"]);
  for (const kid of elementKids(ctx, el, path, "case")) {
    if (kid.local === "with") {
      for (const param of elementKids(ctx, kid.el, kid.path, "with")) {
        if (param.local === "param") testCase.with.push(named(param.el, param.path));
      }
    } else if (kid.local === "expect") {
      const expect = shape<TestCase["expects"][number]>({ from: "", ...at(kid.el, kid.path) }, kid.el, "expect", ["from", "rowsMin", "rowsMax", "field", "between", "equals", "hash"]);
      testCase.expects.push(expect);
    }
  }
  return testCase;
}

function mapProtocol(ctx: ShapeContext, root: XmlElement): ProtocolDoc {
  const doc: ProtocolDoc = {
    id: "", schemaVersion: SCHEMA_VERSION, meta: { name: "", tags: [], path: "meta", line: root.line },
    inputs: [], semantics: [], flow: [], outputs: [], expose: [], tests: [],
    policies: { mode: "sync", masking: "inherit", onSemanticChange: "flag", path: "policies", line: root.line },
    path: "protocol", line: root.line,
  };
  shape(doc, root, "protocol", ["id", "version", "schemaVersion"]);
  for (const kid of elementKids(ctx, root, "protocol", "protocol")) {
    const el = kid.el;
    const place = at(el, kid.path);
    switch (kid.local) {
      case "meta":
        doc.meta = shape<MetaDecl>({ name: "", tags: splitList(el.attrs.tags), ...place }, el, "meta", ["name", "description", "owner", "risk"]);
        break;
      case "intent": {
        const intent = shape<IntentDecl>({ question: childText(ctx, el, kid.path, "intent", "question"), paraphrases: [], ...place }, el, "intent", ["scope"]);
        intent.paraphrases = [...elementKids(ctx, el, kid.path, "intent")].filter((entry) => entry.local === "paraphrase").map((entry) => TX(entry.el));
        doc.intent = intent;
        break;
      }
      case "inputs":
        for (const param of elementKids(ctx, el, kid.path, "inputs")) {
          if (param.local !== "param") continue;
          const input = shape<InputParam>(
            { name: "", type: "string", required: false, multiple: false, ...at(param.el, param.path) }, param.el, "param",
            ["name", "type", "label", "required", "multiple", "default", "range", "source"], "inputs",
          );
          const accept = splitList(param.el.attrs.accept);
          if (accept.length > 0) input.accept = accept;
          const fields = parseFields(param.el.attrs.fields);
          if (fields !== undefined) input.fields = fields;
          doc.inputs.push(input);
        }
        break;
      case "semantics":
        for (const binding of elementKids(ctx, el, kid.path, "semantics")) {
          if (binding.local !== "binding") continue;
          doc.semantics.push(shape<SemanticBinding>({ kind: "metric", ref: "", ...at(binding.el, binding.path) }, binding.el, "binding", ["kind", "ref", "alias", "version"]));
        }
        break;
      case "flow":
        doc.flow = mapNodes(ctx, el, kid.path, "flow");
        break;
      case "outputs":
        for (const output of elementKids(ctx, el, kid.path, "outputs")) {
          if (output.local !== "output") continue;
          doc.outputs.push(shape<OutputDecl>({ name: "", from: "", as: "inline", ...at(output.el, output.path) }, output.el, "output", ["name", "from", "as", "filename", "ttl:ttlMs"]));
        }
        break;
      case "expose":
        doc.expose = mapExpose(ctx, el, kid.path);
        break;
      case "policies":
        doc.policies = shape<Policies>({ ...doc.policies, ...place }, el, "policies", [
          "timeout:timeoutMs", "maxRows", "maxDbCalls", "maxHttpCalls", "maxNodes", "maxConcurrency", "mode", "cacheTtl:cacheTtlMs",
          "masking", "onSemanticChange", "tz", "llmCallsPerDay", "llmTokensPerDay",
        ]);
        break;
      case "tests":
        for (const testCase of elementKids(ctx, el, kid.path, "tests")) {
          if (testCase.local === "case") doc.tests.push(mapCase(ctx, testCase.el, testCase.path));
        }
        break;
      case "provenance":
        doc.provenance = shape<Provenance>({ source: "human", ...place }, el, "provenance", ["source", "model", "promptHash", "skillRefs", "toolFingerprint", "generatedAt", "approvedBy", "approvedAt"]);
        break;
    }
  }
  return doc;
}

// ───────────── 入口 ─────────────

/** 根元素名对应的协议命名空间前缀：默认命名空间时为空串，写成 <dsp:protocol> 时是 "dsp:"。 */
function namespacePrefix(root: XmlElement): string {
  const colon = root.name.indexOf(":");
  return colon < 0 ? "" : root.name.slice(0, colon + 1);
}

/**
 * 加载一份协议：解析 XML、做形状检查、转成模型。
 * 返回 doc（尽力映射）与全部问题；调用方在 errors 非空时不要往下执行。
 */
export function loadProtocol(xml: string): LoadResult {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (error) {
    if (error instanceof XmlError) {
      const hint = "修正 XML 语法后重新提交；含 <、>、& 的正文写在 CDATA 里";
      return { errors: [makeIssue("XML_PARSE", "XML_PARSE", error.message, hint, { line: error.line, column: error.col })] };
    }
    throw error;
  }
  const ctx: ShapeContext = { prefix: namespacePrefix(root), errors: [] };
  const atRoot = { path: "protocol", line: root.line };
  if (root.name.slice(ctx.prefix.length) !== "protocol") {
    const hint = '协议以 <protocol xmlns="urn:dsp:protocol:2" id="业务域.对象.分析"> 开头';
    ctx.errors.push(makeIssue("SCHEMA", "ROOT", `根元素必须是 <protocol>，这里是 <${root.name}>`, hint, atRoot));
    return { errors: ctx.errors };
  }
  const declared = ctx.prefix === "" ? root.attrs.xmlns : root.attrs[`xmlns:${ctx.prefix.slice(0, -1)}`];
  if (declared !== DSP_NAMESPACE) {
    ctx.errors.push(makeIssue("SCHEMA", "NAMESPACE", `根元素没有声明命名空间 xmlns="${DSP_NAMESPACE}"`, `在 <protocol> 上写 xmlns="${DSP_NAMESPACE}"`, atRoot));
  }
  if (root.attrs.schemaVersion !== undefined && root.attrs.schemaVersion !== SCHEMA_VERSION) {
    const hint = `把 schemaVersion 改成 "${SCHEMA_VERSION}"，或删掉这个属性`;
    ctx.errors.push(makeIssue("SCHEMA", "SCHEMA_VERSION", `只支持 schemaVersion "${SCHEMA_VERSION}"，这里是 "${root.attrs.schemaVersion}"`, hint, atRoot));
  }
  if (!checkXmlShape(ctx, root)) return { errors: ctx.errors };
  return { doc: mapProtocol(ctx, root), errors: ctx.errors };
}
