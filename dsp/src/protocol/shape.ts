// 形状表：与 dsp-protocol-2.0.xsd 对应的元素、属性与词法。structure.ts 按它做通用的形状检查，load.ts 按它读属性。
//
// 属性的词法写在 ATTRS 里：`类型`、`类型!`（必填）、`类型:参数`。枚举的参数是取值列表，整数的参数是 `下界..上界`。
// 元素出现在 ATTRS、KIDS 或 TEXT_ELEMENTS 里才是已知元素。
//
// <query> 是 sql 步骤的声明式写法（见 query 模块）：模型写它，内核按方言转写成 SQL，仍然只在数据源执行。

/** formula 的算子元素名。 */
export const FORMULA_OPERATORS: readonly string[] = [
  "select", "filter", "derive", "join", "aggregate", "sort", "pivot", "unpivot", "limit", "union", "unnest",
];
export const OPERATORS = FORMULA_OPERATORS.join(" ");
export const FLOW_NODES = "step choose forEach repeat parallel";
/** 编排树的最大嵌套深度：更深的不递归，直接报错。 */
export const MAX_DEPTH = 64;

// ───────────── 形状表 ─────────────

/**
 * 属性的词法：`类型`、`类型!`（必填）、`类型:参数`。枚举的参数是取值列表，整数的参数是 `下界..上界`。
 * 元素出现在这里、KIDS 或 TEXT_ELEMENTS 里才是已知元素。
 */
export const ATTRS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  protocol: { id: "protoId!", version: "int:1", schemaVersion: "semver" },
  meta: { name: "literal!", description: "literal", owner: "literal", tags: "literal", risk: "enum:low,internal,secret,confidential" },
  intent: { scope: "literal" },
  param: {
    name: "id!", type: "enum:string,number,integer,boolean,date,daterange,enum,dimension,file!", label: "literal",
    required: "bool", multiple: "bool", default: "literal", range: "literal", source: "literal", accept: "literal", fields: "literal",
  },
  binding: { kind: "enum:metric,dimension,term!", ref: "literal!", alias: "literal", version: "literal" },
  step: {
    id: "id!", tool: "tool!", from: "refs", timeout: "duration", retry: "int:0", retryOn: "words", onError: "enum:abort,skip,fallback",
    fallback: "id", datasource: "literal", maxRows: "int:0", onTruncate: "enum:error,allow", to: "literal",
  },
  in: { name: "id!", from: "ref!" },
  out: { name: "id!", type: "enum:table,json,text,file", media: "media", fields: "literal", source: "id" },
  col: { name: "id!", as: "id" },
  derive: { name: "id!", func: "enum:lag,lead,rank,denseRank,rowNumber,share,runningSum", partitionBy: "cols", orderBy: "sort", offset: "int:0" },
  join: { left: "ref!", right: "ref!", on: "joincols!", type: "enum:inner,left,outer", cardinality: "enum:one-to-one,many-to-one,one-to-many" },
  aggregate: { by: "cols" },
  column: { func: "enum:sum,count,countDistinct,avg,min,max,first,last!", field: "id", as: "id!", orderBy: "sort" },
  sort: { by: "sort!" },
  pivot: { rows: "cols!", columns: "id!", value: "id!", agg: "enum:sum,count,avg,min,max" },
  unpivot: { columns: "cols!", name: "id!", value: "id!" },
  limit: { count: "int:1", offset: "int:0" },
  union: { with: "refs!" },
  unnest: { field: "fieldPath" },
  // <query>：sql 步骤的声明式写法。值一类的属性（value、last、from、to、when）可以写模板表达式 {{ inputs.名 }}
  from: { table: "id!" },
  dim: { name: "id!" },
  bucket: { name: "id!", of: "id!", grain: "enum:day,month,year!", store: "enum:string,date" },
  agg: { func: "enum:sum,count,countDistinct,avg,min,max!", name: "id!", field: "id" },
  win: { func: "enum:rank,denseRank,rowNumber,lag,lead,runningSum,share!", name: "id!", of: "id", partitionBy: "cols", order: "sort", offset: "int:1" },
  cmp: {
    name: "id!", op: "enum:eq,ne,gt,gte,lt,lte,like,notLike,contains,notContains,in,notIn,isNull,notNull!",
    value: "literal", field: "id", when: "literal",
  },
  range: {
    name: "id!", grain: "enum:day,month,year", last: "literal", offset: "literal", from: "literal", to: "literal",
    complete: "bool", format: "enum:date,month,year", when: "literal",
  },
  order: { by: "sort!" },
  and: { when: "literal" }, or: { when: "literal" }, not: { when: "literal" },
  code: { lang: "lang!", capabilities: "words", libs: "words", memory: "memory" },
  request: { method: "enum:GET,POST,PUT,PATCH,DELETE", url: "uri!", effect: "enum:read,write" },
  header: { name: "header!" },
  auth: { cred: "cred!", header: "literal" },
  body: { media: "media" },
  sheet: { name: "literal!", from: "ref!", columns: "literal", formats: "literal" },
  opt: { name: "id!", value: "literal!" },
  prompt: { model: "literal", maxTokens: "int:0" },
  call: { id: "protoId!", version: "int:1", alias: "id" },
  /** 带名字的文本：请求参数、测试入参、调用参数（<arg>）。<inputs> 下的 <param> 是入参声明，见上面的 param。 */
  arg: { name: "id!" },
  forEach: { over: "literal!", maxIterations: "int:1..1000!", concurrency: "int:1..16!" },
  repeat: { maxIterations: "int:1..1000!" },
  branch: { name: "id!" },
  output: { name: "id!", from: "ref!", as: "enum:inline,content,download", filename: "literal", ttl: "duration" },
  api: { method: "enum:GET,POST,PUT,PATCH,DELETE", path: "urlPath!", auth: "literal", scopes: "literal", rate: "rate", returns: "id" },
  mcp: { tool: "literal!", description: "literal" },
  schedule: { cron: "cron!", tz: "literal" },
  event: { topic: "topic!" },
  deliver: { url: "uri!", method: "enum:GET,POST,PUT,PATCH,DELETE", cred: "cred!", with: "refs", body: "id" },
  policies: {
    timeout: "duration", maxRows: "int:0", maxDbCalls: "int:0", maxHttpCalls: "int:0", maxNodes: "int:1", maxConcurrency: "int:1",
    mode: "enum:sync,async,auto", cacheTtl: "duration", masking: "enum:inherit,mask,reject",
    onSemanticChange: "enum:flag,revalidate", tz: "literal", llmCallsPerDay: "int:0", llmTokensPerDay: "int:0",
  },
  case: { name: "case!", label: "literal" },
  expect: { from: "ref!", rowsMin: "int:0", rowsMax: "int:0", field: "literal", between: "between", equals: "literal", hash: "literal" },
  provenance: {
    source: "enum:agent,human,import,migrated,debug!", model: "literal", promptHash: "literal", skillRefs: "literal",
    toolFingerprint: "literal", generatedAt: "literal", approvedBy: "literal", approvedAt: "literal",
  },
};

/** <where>、<having> 与 and、or、not 里能放的条件。 */
const CONDITIONS = "cmp range cond and or not";
/** 每个容器里允许出现的子元素。 */
export const KIDS: Readonly<Record<string, string>> = {
  protocol: "meta intent inputs semantics flow outputs expose policies tests provenance",
  intent: "question paraphrase", inputs: "param", semantics: "binding", outputs: "output",
  flow: FLOW_NODES, step: `in out ${OPERATORS} sql query expr code request auth body template sheets opt prompt call arg`,
  select: "col", aggregate: "column", request: "param header", sheets: "sheet",
  choose: "when otherwise", when: `test ${FLOW_NODES}`, otherwise: FLOW_NODES, forEach: FLOW_NODES,
  repeat: `until ${FLOW_NODES}`, parallel: "branch", branch: FLOW_NODES,
  expose: "api mcp schedule event", schedule: "arg deliver", event: "arg", tests: "case", case: "with expect", with: "param",
  query: "from dim bucket agg win where having order take", where: CONDITIONS, having: CONDITIONS, and: CONDITIONS, or: CONDITIONS, not: CONDITIONS,
};

/** 只能放文本的元素。 */
export const TEXT_ELEMENTS: ReadonlySet<string> = new Set(
  "question paraphrase sql filter derive expr code template prompt test until param arg header body agg cond take".split(" "),
);
/** 至少要有一个编排节点的容器。 */
export const NODE_CONTAINERS: ReadonlySet<string> = new Set(["flow", "when", "otherwise", "forEach", "repeat", "branch"]);

/** 出现次数：子元素 → [最少, 最多]。没写的按 XSD 的 0..n。 */
export const BOUNDS: Readonly<Record<string, Readonly<Record<string, [number, number]>>>> = {
  protocol: {
    meta: [1, 1], inputs: [1, 1], flow: [1, 1], outputs: [1, 1],
    intent: [0, 1], semantics: [0, 1], expose: [0, 1], policies: [0, 1], tests: [0, 1], provenance: [0, 1],
  },
  intent: { question: [1, 1] }, choose: { when: [1, Infinity], otherwise: [0, 1] }, when: { test: [1, 1] },
  repeat: { until: [1, 1] }, parallel: { branch: [1, 8] }, outputs: { output: [1, Infinity] }, tests: { case: [1, Infinity] },
  case: { expect: [1, Infinity], with: [0, 1] }, with: { param: [1, Infinity] },
  select: { col: [1, Infinity] }, aggregate: { column: [1, Infinity] }, sheets: { sheet: [1, Infinity] },
  query: { from: [1, 1], where: [0, 1], having: [0, 1], order: [0, 1], take: [0, 1] },
};

const ID = "[A-Za-z][A-Za-z0-9_]{0,63}";
const IDENT = "[A-Za-z][A-Za-z0-9_]*";
const REF = `${ID}(?:\\.${ID})?`;

/** 属性的词法：正则、给人的说明、给智能体的修复提示。 */
const KIND: Readonly<Record<string, readonly [RegExp, string, string]>> = {
  id: [new RegExp(`^${ID}$`), "标识要字母开头，只含字母、数字、下划线，最长 64 个字符", "改成合法的标识，例如 region_code"],
  ref: [new RegExp(`^${REF}$`), "引用要写成“步骤名”“步骤名.产物名”或“inputs.入参名”，只含字母、数字、下划线、点", "检查拼写；具名产物写成 步骤名.产物名"],
  refs: [new RegExp(`^${REF}$`), "引用列表用逗号分隔，每一项是“步骤名”“步骤名.产物名”或“inputs.入参名”", "写成 monthly,target 这样的列表"],
  cols: [new RegExp(`^${IDENT}$`), "列名列表用逗号分隔，每个列名以字母开头，只含字母、数字、下划线", "写成 region_code,month 这样的列表"],
  joincols: [new RegExp(`^${IDENT}(?:=${IDENT})?$`), "关联列列表用逗号分隔，每项是「列名」（两边同名列）或「左列=右列」", "写成 project_id 或 project_id=project_code 这样的列表"],
  sort: [new RegExp(`^${IDENT}(?:\\s+(?:asc|desc))?$`), "排序键列表用逗号分隔，每个是“列名”或“列名 asc/desc”", "写成 amount desc, yoy 这样的列表"],
  fieldPath: [new RegExp(`^${ID}(?:\\.${ID}){0,2}$`), "字段路径是列名，或最多三层的 列名.字段名", "写成 data 或 out.data"],
  protoId: [/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/, "协议标识是点分的小写标识，至少两段", "写成 业务域.对象.分析，例如 sales.region.summary"],
  semver: [/^[0-9]+\.[0-9]+$/, "版本号写成 主版本.次版本", "写成 2.0"],
  duration: [/^[0-9]+(?:ms|s|m|h|d)$/, "时长是整数加单位（ms、s、m、h、d）", "写成 30s、10m、7d 这样的时长"],
  rate: [/^[0-9]+\/(?:s|min|h)$/, "限流阈值写成 次数/时间窗（s、min、h）", "写成 120/min 这样的阈值"],
  urlPath: [/^\/[A-Za-z0-9_\-./{}]*$/, "接口路径以 / 开头，只含字母、数字、连字符、下划线、点、斜杠与花括号", "写成 /v1/sales/{region}/summary 这样的路径"],
  between: [/^-?[0-9]+(?:\.[0-9]+)?,-?[0-9]+(?:\.[0-9]+)?$/, "闭区间写成 下界,上界", "写成 -1,10 这样的区间"],
  media: [/^[A-Za-z0-9!#$&^_\-.+]+\/[A-Za-z0-9!#$&^_\-.+]+$/, "媒体类型写成 类型/子类型", "写成 text/markdown、image/png 这样的媒体类型"],
  cron: [/^(?:\S+[ \t]+){4,5}\S+$/, "定时表达式是五段或六段（含秒），用空白分隔", "写成 0 7 * * 1 这样的表达式"],
  cred: [/^(?:none|(?:caller|secret|oauth2|service):[A-Za-z0-9_.\-]{1,128})$/, "凭据引用只写来源与名称：none、caller:名称、secret:名称、oauth2:名称、service:名称", "只写引用，不写凭据的值，例如 secret:ERP_API_KEY"],
  header: [/^[A-Za-z0-9\-]{1,64}$/, "请求头名称只含字母、数字、连字符，最长 64 个字符", "写成 X-Request-Id 这样的名称"],
  case: [/^[a-z][a-z0-9-]{0,63}$/, "用例名以小写字母开头，只含小写字母、数字、连字符", "写成 happy-path 这样的名字"],
  lang: [/^[a-z][a-z0-9-]*$/, "语言名以小写字母开头，只含小写字母、数字、连字符", "写成 javascript"],
  tool: [/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/, "工具名是小写标识：内置工具，或带命名空间的两段式插件工具名", "写成 sql、formula、expr、script、http、render、llm、protocol 之一，或 命名空间.工具名"],
  topic: [/^[a-z][a-z0-9._-]{0,63}$/i, "事件主题以小写字母开头，只含小写字母、数字、点、下划线、连字符，最长 64 个字符", "写成 order.closed 这样的主题"],
  memory: [/^[0-9]+(?:B|KB|KiB|MB|MiB|GB|GiB)?$/i, "内存上限写成 数字加单位（B、KB、KiB、MB、MiB、GB、GiB）", "写成 512MB"],
  words: [/^[A-Za-z0-9_.\-]+$/, "名称列表用逗号分隔，每个名称只含字母、数字、下划线、点、连字符", "写成 timeout,5xx 这样的列表"],
  bool: [/^(?:true|false|1|0)$/, "应为 true 或 false", '写成 "true" 或 "false"'],
  uri: [/^\S+$/, "地址不能为空，也不能含空白字符", "写成完整的地址，例如 https://api.example.com/v1/items"],
};
/** 逗号分隔的列表类型：逐项按正则校验。 */
const LIST_KINDS: ReadonlySet<string> = new Set(["refs", "cols", "joincols", "sort", "words"]);

/** 一个属性的形状说明。 */
export interface AttrSpec {
  /** 属性的词法类型，见 KIND；另有 int（带范围）与 enum（带取值）。 */
  kind: string;
  /** 是否必填。 */
  req: boolean;
  min: number;
  max: number;
  /** enum 的取值。 */
  values: readonly string[];
}

const SPECS = new Map<string, AttrSpec>();

function parseSpec(code: string): AttrSpec {
  const req = code.endsWith("!");
  const body = req ? code.slice(0, -1) : code;
  const colon = body.indexOf(":");
  const kind = colon < 0 ? body : body.slice(0, colon);
  const arg = colon < 0 ? "" : body.slice(colon + 1);
  const range = arg.split("..");
  const spec: AttrSpec = {
    kind,
    req,
    min: range[0] === undefined || range[0] === "" ? -Infinity : Number(range[0]),
    max: range[1] === undefined || range[1] === "" ? Number.MAX_SAFE_INTEGER : Number(range[1]),
    values: kind === "enum" ? arg.split(",") : [],
  };
  if (!Object.hasOwn(KIND, kind) && kind !== "int" && kind !== "enum" && kind !== "literal") {
    throw new Error(`structure.ts：形状表里出现未知的属性类型 "${kind}"`);
  }
  SPECS.set(code, spec);
  return spec;
}

// 模块加载时把形状表整个过一遍，表里有笔误立即暴露。
for (const attrs of Object.values(ATTRS)) for (const code of Object.values(attrs)) parseSpec(code);

/** 元素 local 在父元素 parent 下的属性表。同一个元素名在不同位置可以有不同形状（param）。 */
export function attrsOf(local: string, parent: string | undefined): Readonly<Record<string, string>> | undefined {
  if (local === "param" && parent !== "inputs") return ATTRS.arg;
  return ATTRS[local];
}

/** 元素 local 上属性 name 的形状说明；不是已知属性时返回 undefined。parent 是 el 的父元素名。 */
export function attrSpec(local: string, name: string, parent?: string): AttrSpec | undefined {
  const code = attrsOf(local, parent)?.[name];
  if (code === undefined) return undefined;
  return SPECS.get(code) ?? parseSpec(code);
}

/** 属性值不符合形状时返回 [说明, 修复提示]。local 是元素名，用来说更具体的修法。 */
export function attrProblem(spec: AttrSpec, name: string, value: string, local?: string): [string, string] | undefined {
  const bad = (what: string, hint: string): [string, string] => [`属性 "${name}" 的值 "${value}" 不合法：${what}`, hint];
  if (spec.kind === "int") {
    if (!/^[+-]?[0-9]+$/.test(value)) {
      // 入参表达式被写进了只收整数的属性：说清楚这一步该换到哪儿
      if (value.includes("{{")) {
        return bad("应为整数", local === "limit" && name === "count"
          ? "limit 的 count 只能是写死的整数。要按入参取前 N 名：在 sql 步骤里用 having（<cmp name=\"rnk\" op=\"lte\" value=\"{{ inputs.topN }}\"/>）或 <take>{{ inputs.topN }}</take>；或者先派生名次，再用 <filter><![CDATA[ rnk <= inputs.topN ]]></filter>"
          : "这个属性只能写死一个整数，不能放入参表达式；要跟着入参变，把这一步换成能写表达式的写法");
      }
      return bad("应为整数", `把 ${name} 写成整数`);
    }
    const number = Number(value);
    // 没有上界时说“正整数”“非负整数”，不把 9007199254740991 这种数念给用户听
    const open = spec.min === 0 ? "非负整数" : spec.min === 1 ? "正整数" : `不小于 ${spec.min} 的整数`;
    const bound = spec.max >= Number.MAX_SAFE_INTEGER ? open : `${spec.min} 到 ${spec.max} 之间的整数`;
    return number < spec.min || number > spec.max ? bad(`应为${bound}`, `把 ${name} 改成${bound}`) : undefined;
  }
  if (spec.kind === "enum") {
    return spec.values.includes(value) ? undefined : bad(`只能是 ${spec.values.join("、")} 之一`, `把 ${name} 改成 ${spec.values.join("、")} 之一`);
  }
  if (spec.kind === "literal") return undefined;
  const kind = KIND[spec.kind];
  if (kind === undefined) return undefined;
  const [re, what, hint] = kind;
  // 地址里的 {{ 表达式 }} 先抹掉再看：模板里可以有空格，地址本身不行。
  const text = spec.kind === "uri" ? value.replace(/\{\{[\s\S]*?\}\}/g, "") : value;
  const ok = LIST_KINDS.has(spec.kind) ? value.split(",").every((item) => re.test(item.trim())) : re.test(text);
  return ok ? undefined : bad(what, hint);
}
