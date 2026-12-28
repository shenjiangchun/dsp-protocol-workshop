/**
 * <query> 的语法树：sql 步骤的声明式写法。
 *
 * 模型（或人）只说“查哪张表、按什么分组、算什么、怎么筛、怎么排、取多少”，不写 SQL。
 * 内核按数据源方言把它转写成 SQL 模板（sql.ts），之后走原有的一切校验与执行：SQL 仍然只在数据源执行。
 *
 * 刻意做小的几处：
 *   · 单表。多表分两步各查各的，再用 formula 关联，还能跨数据源。
 *   · 表达式只出现在度量的正文与 <cond> 里，翻成各方言通吃的 SQL（expr-sql.ts）。
 *   · 相对时间（近 N 个月）不写成日期函数：内核在每次调用时算出边界，再作为字面量写进这一次的 SQL。
 */

export type AggFunc = "sum" | "count" | "countDistinct" | "avg" | "min" | "max";
export type WinFunc = "rank" | "denseRank" | "rowNumber" | "lag" | "lead" | "runningSum" | "share";
export type Grain = "day" | "month" | "year";
export type CmpOp =
  | "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "like" | "notLike" | "contains" | "notContains" | "in" | "notIn" | "isNull" | "notNull";

/** 节点在协议里的位置，报错时指回去。 */
export interface QueryAt {
  path: string;
  line: number;
}

export interface QuerySort {
  field: string;
  desc: boolean;
}

/** 分组列：表里的一列。 */
export interface QueryDim extends QueryAt {
  kind: "dim";
  name: string;
}

/** 时间分桶列：把一个日期列按天、月、年归并，作为分组键。 */
export interface QueryBucket extends QueryAt {
  kind: "bucket";
  name: string;
  of: string;
  grain: Grain;
  /** 列的存法：string 是 'YYYY-MM-DD' 这样的文本（默认），date 是真正的日期类型。 */
  store: "string" | "date";
}

/** 聚合列。给了 field 聚合这一列；否则聚合正文里的表达式；count 两者都不给时是 COUNT(*)。 */
export interface QueryAgg extends QueryAt {
  kind: "agg";
  func: AggFunc;
  name: string;
  field?: string;
  expr?: string;
}

/** 窗口列：名次、行号、前后取值、累计、占比。作用于某个聚合列，显式写分区与排序。 */
export interface QueryWin extends QueryAt {
  kind: "win";
  func: WinFunc;
  name: string;
  /** 被计算的聚合列（输出名）。名次与行号不需要。 */
  of?: string;
  partitionBy: string[];
  order: QuerySort[];
  /** lag、lead 的偏移，默认 1。 */
  offset?: number;
}

export type QueryColumn = QueryDim | QueryBucket | QueryAgg | QueryWin;

export interface QueryCmp extends QueryAt {
  kind: "cmp";
  name: string;
  op: CmpOp;
  /** 比较的值：字面量或模板表达式。与 field 二选一。 */
  value?: string;
  /** 与另一列比较。 */
  field?: string;
  /** 只在表达式为真时生效，用来写可选入参。只在 where、having 的第一层有效。 */
  when?: string;
}

/** 时间范围。相对写法给 last（与可选的 offset）；绝对写法给 from、to。 */
export interface QueryRange extends QueryAt {
  kind: "range";
  name: string;
  grain?: Grain;
  last?: string;
  offset?: string;
  from?: string;
  to?: string;
  /** 默认为真：只算已经走完的整期。 */
  complete?: boolean;
  /** 列里日期的写法：date 是 'YYYY-MM-DD'，month 是 'YYYY-MM'，year 是 'YYYY'。默认 date。 */
  format?: "date" | "month" | "year";
  when?: string;
}

/** 任意条件：协议的表达式语法，翻成 SQL。 */
export interface QueryCondExpr extends QueryAt {
  kind: "expr";
  expr: string;
  when?: string;
}

export interface QueryGroup extends QueryAt {
  kind: "group";
  op: "and" | "or";
  /** <not>：把里面的条件取反。 */
  not?: boolean;
  items: QueryCond[];
  /** 整组只在表达式为真时生效。组里的单个条件不能各自带 when。 */
  when?: string;
}

export type QueryCond = QueryCmp | QueryRange | QueryCondExpr | QueryGroup;

export interface QueryDecl extends QueryAt {
  table: string;
  /** 输出列，按书写顺序。 */
  columns: QueryColumn[];
  /** 聚合之前的筛选，各项之间是“并且”。 */
  where: QueryCond[];
  /** 聚合之后的筛选，名字指向输出列。 */
  having: QueryCond[];
  order?: QuerySort[];
  /** 取前几行：字面量或模板表达式。 */
  take?: string;
}

/** <query> 里的一处问题；由协议的规则检查转成 Issue。 */
export interface QueryProblem {
  /** 规则标识，稳定，形如 QUERY_…。 */
  rule: string;
  message: string;
  hint: string;
  path: string;
  line: number;
  /** 表达式出错时，错在表达式里的列。 */
  column?: number;
}

export const isGroup = (cond: QueryCond): cond is QueryGroup => cond.kind === "group";
