/**
 * 编译计划：协议编译的输出，执行引擎的输入。
 * 协议在激活时编译一次，之后每次调用直接用计划，不重新解析 XML。
 * 本文件不依赖 model.ts，引擎与工具只认这里。
 */
import type { Issue } from "../core/errors.ts";
import type { ProductType, RiskLevel } from "../core/types.ts";
import type { Dialect, Effect } from "../platform/ports.ts";

/** 求值作用域：入参 `inputs`、依赖的产物（按步骤名与 in 绑定）、`ctx`、循环里的 `item` 与 `i`。 */
export type Scope = Record<string, unknown>;

/** 编译后的表达式。 */
export type ExprFn = (scope: Scope) => unknown;

export type InputType = "string" | "number" | "integer" | "boolean" | "date" | "daterange" | "enum" | "dimension" | "file";

export interface InputParamPlan {
  name: string;
  type: InputType;
  label?: string;
  required: boolean;
  multiple: boolean;
  defaultValue?: string;
  range?: string;
  source?: string;
  accept?: string[];
  fields?: Record<string, string>;
}

export interface ProductPlan {
  name: string;
  type?: ProductType;
  media?: string;
  fields?: string;
  /** 仅 protocol 工具使用：被调协议的输出名，省略表示同名。 */
  source?: string;
}

export type ErrorPolicy = "abort" | "skip" | "fallback";

/** 排序键：direction 是协议里写出的方向，省略时各算子按自己的默认方向。 */
export interface SortKeyPlan { field: string; desc: boolean; direction?: "asc" | "desc" }

/** 声明式的 formula 算子。表达式已编译，表格运算在运行时由 formula 模块执行。 */
export type FormulaOpPlan =
  | { op: "select"; cols: Array<{ name: string; as?: string }> }
  | { op: "filter"; where: ExprFn }
  | { op: "derive"; name: string; func?: string; partitionBy?: string[]; orderBy?: SortKeyPlan[]; offset?: number; expr?: ExprFn }
  | { op: "join"; left: string; right: string; on: string[]; type: "inner" | "left" | "outer"; cardinality?: "one-to-one" | "many-to-one" | "one-to-many" }
  | { op: "aggregate"; by: string[]; columns: Array<{ func: string; field?: string; as: string; orderBy?: SortKeyPlan[] }> }
  | { op: "sort"; by: SortKeyPlan[] }
  | { op: "pivot"; rows: string[]; columns: string; value: string; agg: string }
  | { op: "unpivot"; columns: string[]; name: string; value: string }
  | { op: "limit"; count: number; offset?: number }
  | { op: "union"; with: string[] }
  | { op: "unnest"; field?: string };

export interface HttpRendered {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: { media: string; text: string };
  effect: Effect;
}

/** 步骤正文。函数都是编译好的。 */
export type BodyPlan =
  | {
      kind: "sql";
      /** 给定作用域，返回渲染好的单条语句。 */
      renderSql: ExprFn;
      dialect: Dialect;
      datasource: string;
      maxRows: number;
      onTruncate: "error" | "allow";
      /** 语句引用的表，与每张表被引用的列。 */
      tables: string[];
      columns: Record<string, string[]>;
      /** 声明式 <query> 声明的输出列名（空结果时用来保住列结构）。 */
      outputColumns?: string[];
      /** 数据源的行数上限（平台侧截断点）；没给按平台通用上限。 */
      datasourceMaxRows?: number;
      /** 数据源要求 SQL 重写（行级权限）：权限适配器必须实现 authorizeSql，禁止回退表级 check。 */
      requiresSqlRewrite?: boolean;
    }
  | { kind: "formula"; ops: FormulaOpPlan[] }
  | { kind: "expr"; expr: ExprFn }
  | { kind: "script"; lang: string; code: string; capabilities: string[]; libs: string[]; memoryMb?: number }
  | { kind: "http"; render: ExprFn; auth?: { cred: string; header?: string }; effect: Effect }
  | {
      kind: "render";
      to: string;
      /** 原始模板文本。计划里带了它，文本渲染工具就能按装配时的选项（平台版式、文件地址）重新编译。 */
      template?: string;
      /** 编译好的模板：对作用域求值，返回文本。 */
      renderTemplate?: ExprFn;
      sheets?: Array<{ name: string; from: string; columns?: string; formats?: string }>;
      options: Record<string, string>;
    }
  | { kind: "llm"; renderPrompt: ExprFn; model?: string; maxTokens?: number }
  | { kind: "protocol"; call: { id: string; version?: number; alias?: string }; renderArgs: ExprFn };

export interface PlanStep {
  kind: "step";
  id: string;
  tool: string;
  /** 依赖的引用名：步骤名、步骤名.产物名、inputs.入参名。 */
  from: string[];
  path: string;
  timeoutMs?: number;
  retry: number;
  retryOn: string[];
  onError: ErrorPolicy;
  fallback?: string;
  ins: Array<{ name: string; from: string }>;
  outs: ProductPlan[];
  body: BodyPlan;
}

export interface ChoosePlan {
  kind: "choose";
  branches: Array<{ test: ExprFn; body: PlanNode[] }>;
  otherwise?: PlanNode[];
  path: string;
}

export interface ForEachPlan {
  kind: "forEach";
  over: ExprFn;
  maxIterations: number;
  concurrency: number;
  body: PlanNode[];
  path: string;
}

export interface RepeatPlan {
  kind: "repeat";
  until: ExprFn;
  maxIterations: number;
  body: PlanNode[];
  path: string;
}

export interface ParallelPlan {
  kind: "parallel";
  branches: Array<{ name: string; body: PlanNode[] }>;
  path: string;
}

export type PlanNode = PlanStep | ChoosePlan | ForEachPlan | RepeatPlan | ParallelPlan;

export interface OutputPlan {
  name: string;
  from: string;
  as: "inline" | "content" | "download";
  filename?: string;
  ttlMs?: number;
}

export type ExposePlan =
  | { kind: "api"; method: string; path: string; auth: string; scopes?: string[]; rate?: { count: number; windowMs: number }; returns?: string }
  | { kind: "mcp"; tool: string; description?: string }
  | {
      kind: "schedule";
      cron: string;
      tz: string;
      args: Array<{ name: string; value: ExprFn }>;
      deliver?: { url: string; method: string; cred: string; with?: string[]; body?: string };
    }
  | {
      /** 事件触发（决策 D138）：平台消息总线上来了 topic 事件时执行，入参 = 事件载荷 + <arg> 固定值。 */
      kind: "event";
      topic: string;
      args: Array<{ name: string; value: ExprFn }>;
    };

/** 协议声明与平台策略取更严者之后的结果。 */
export interface ResolvedPolicies {
  timeoutMs: number;
  maxRows: number;
  maxDbCalls: number;
  maxHttpCalls: number;
  maxNodes: number;
  maxConcurrency: number;
  cacheTtlMs?: number;
  masking: "inherit" | "mask" | "reject";
  onSemanticChange: "flag" | "revalidate";
  tz: string;
  llmCallsPerDay?: number;
  llmTokensPerDay?: number;
}

/** 由协议内容推导出的事实。激活资格、MCP 资格都从这里读。 */
export interface ProtocolFacts {
  risk: RiskLevel;
  usesScript: boolean;
  usesSecretCred: boolean;
  usesCallerCred: boolean;
  usesLlm: boolean;
  hasWrite: boolean;
  anonymous: boolean;
  /** 结果依赖调用者身份：用了 ctx.caller、caller: 凭据，或数据权限按调用者判定。 */
  dependsOnCaller: boolean;
  /** 引用了时钟或请求号：这样的服务不缓存。 */
  nondeterministic: boolean;
  /**
   * 用了相对时间（periodStart、periodEnd）：同样的入参，跨了日期结果就会变。
   * 缓存键里要带上协议时区里的当天；没用到时不占这个字段。
   */
  relativePeriod?: boolean;
  mcpEligible: boolean;
  mcpIneligibleReasons: string[];
  /** self：创建人可自行激活；second-person：须第二人；forbidden：不能激活。 */
  activation: "self" | "second-person" | "forbidden";
  activationReasons: string[];
  warnings: Issue[];
}

export interface TestCasePlan {
  name: string;
  /** 用例的一句话说明，给人看的。 */
  label?: string;
  with: Array<{ name: string; value: string }>;
  expects: Array<{ from: string; rowsMin?: number; rowsMax?: number; field?: string; between?: [number, number]; equals?: string; hash?: string }>;
}

export interface Plan {
  protocolId: string;
  /** 注册表里的版本号。编译器不填；装配层取出被调协议的计划时填上，嵌套调用的调用记录要用。 */
  version?: number;
  inputs: InputParamPlan[];
  nodes: PlanNode[];
  outputs: OutputPlan[];
  expose: ExposePlan[];
  policies: ResolvedPolicies;
  facts: ProtocolFacts;
  tests: TestCasePlan[];
  /** 全部步骤（含控制结构内的），按步骤名索引。互斥分支里的同名步骤只留第一个，并保证它们的声明一致。 */
  stepIndex: Record<string, PlanStep>;
}

/** 按声明顺序取出全部步骤。 */
export function planSteps(nodes: PlanNode[]): PlanStep[] {
  const out: PlanStep[] = [];
  const walk = (list: PlanNode[]): void => {
    for (const n of list) {
      if (n.kind === "step") out.push(n);
      else if (n.kind === "choose") {
        for (const b of n.branches) walk(b.body);
        if (n.otherwise) walk(n.otherwise);
      } else if (n.kind === "parallel") {
        for (const b of n.branches) walk(b.body);
      } else walk(n.body);
    }
  };
  walk(nodes);
  return out;
}
