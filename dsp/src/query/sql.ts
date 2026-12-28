/**
 * <query> 转写成 SQL 模板。
 *
 * 一层写不下时写成两层：内层是筛选、分组、聚合与窗口；外层在聚合结果上筛选、排序、取前 N 行。
 * 这样“销售额超过 100 万的大区取前三”才是先筛后取，而不是先截断再筛。
 *
 * 相对时间写成模板表达式（periodStart、periodEnd）：每次调用时内核按当次时间求值，再把字面量写进这一次的 SQL。
 * 计划只编译一次，一直复用，不会把某个日期写死。
 *
 * 转写只用四种方言都有的写法；个别差异（日期列按月归并、字符长度）取自方言档案。这里假定 <query> 已通过 checkQuery。
 */
import type { QueryAgg, QueryColumn, QueryCond, QueryDecl, QueryDim, QueryBucket, QueryWin } from "./ast.ts";
import type { SqlDialect } from "./dialect.ts";
import { exprToSql } from "./expr-sql.ts";

export interface LowerOptions {
  dialect: SqlDialect;
  /** 步骤的行数上限：有排序却没写 take 时兜底一个 LIMIT（Hive 严格模式下排序必须带 LIMIT）。 */
  maxRows?: number;
}

/** 有排序没写 take 时的兜底行数，与平台上限一致。 */
export const DEFAULT_MAX_ROWS = 10000;

const isAgg = (col: QueryColumn): col is QueryAgg => col.kind === "agg";
const isWin = (col: QueryColumn): col is QueryWin => col.kind === "win";
const isGroup = (col: QueryColumn): col is QueryDim | QueryBucket => col.kind === "dim" || col.kind === "bucket";

/** 分组键在 SQL 里的写法。 */
function groupExpr(col: QueryDim | QueryBucket, dialect: SqlDialect): string {
  if (col.kind === "dim") return col.name;
  if (col.store === "date") return col.grain === "day" ? `CAST(${col.of} AS DATE)` : dialect.dateBucket(col.of, col.grain);
  return col.grain === "day" ? col.of : `SUBSTR(${col.of}, 1, ${col.grain === "month" ? 7 : 4})`;
}

/** 整体套着一层括号时去掉，嵌进函数调用时不多套。 */
function unwrap(sql: string): string {
  if (!sql.startsWith("(") || !sql.endsWith(")")) return sql;
  let depth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && (depth -= 1) === 0 && i < sql.length - 1) return sql;
  }
  return sql.slice(1, -1);
}

/** 聚合列的聚合式（不带别名）。 */
function aggExpr(col: QueryAgg, dialect: SqlDialect): string {
  if (col.func === "count" && col.field === undefined && col.expr === undefined) return "COUNT(*)";
  const inner = col.expr === undefined
    ? col.field ?? ""
    : unwrap(exprToSql(col.expr, { dialect, resolveName: (name) => name }).sql ?? "NULL");
  return col.func === "countDistinct" ? `COUNT(DISTINCT ${inner})` : `${col.func.toUpperCase()}(${inner})`;
}

const sortSql = (keys: ReadonlyArray<{ field: string; desc: boolean }>): string => keys.map((key) => `${key.field} ${key.desc ? "DESC" : "ASC"}`).join(", ");

/**
 * 窗口列的窗口式（不带别名）。排序键后面补上分组键，并列的行才有确定的先后。
 * 排序键可以是任何输出列：聚合列展开成聚合式，分组列写成它的表达式——窗口子句里不能用输出别名。
 */
function winExpr(
  col: QueryWin, aggs: ReadonlyMap<string, QueryAgg>, groups: ReadonlyArray<QueryDim | QueryBucket>, dialect: SqlDialect,
): string {
  const target = col.of === undefined ? "" : aggExpr(aggs.get(col.of) ?? { kind: "agg", func: "sum", name: col.of, field: col.of, path: col.path, line: col.line }, dialect);
  const keySql = (name: string): string => {
    const agg = aggs.get(name);
    if (agg !== undefined) return aggExpr(agg, dialect);
    const group = groups.find((item) => item.name === name);
    return group === undefined ? name : groupExpr(group, dialect);
  };
  const partition = col.partitionBy.length > 0 ? `PARTITION BY ${col.partitionBy.map(keySql).join(", ")}` : "";
  const over = (body: string): string => `OVER (${[partition, body].filter((part) => part !== "").join(" ")})`;
  const keys = [...col.order, ...groups.filter((item) => !col.order.some((key) => key.field === item.name)).map((item) => ({ field: item.name, desc: false }))];
  const order = keys.length > 0 ? `ORDER BY ${keys.map((key) => `${keySql(key.field)} ${key.desc ? "DESC" : "ASC"}`).join(", ")}` : "";
  const frame = col.func === "runningSum" ? " ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW" : "";
  switch (col.func) {
    case "rank": return `RANK() ${over(order)}`;
    case "denseRank": return `DENSE_RANK() ${over(order)}`;
    case "rowNumber": return `ROW_NUMBER() ${over(order)}`;
    case "lag": case "lead": return `${col.func.toUpperCase()}(${target}, ${col.offset ?? 1}) ${over(`${order} ${frame}`.trim())}`;
    case "runningSum": return `SUM(${target}) ${over(`${order} ${frame}`.trim())}`;
    // 占比：本行的值除以分区内的合计。分子转成定点小数，PostgreSQL 一系才不会按整数相除取整
    default: return `(CAST(${target} AS DECIMAL(38, 10)) / SUM(${target}) ${over("")})`;
  }
}

/** 裸写的入参引用：inputs.名，或日期范围的 .start、.end。 */
const BARE_INPUT = /^inputs\.[A-Za-z_][A-Za-z0-9_]*(?:\.(?:start|end))?$/;

/** 要嵌进另一个模板表达式的属性（last、offset、when）：写成 {{ a + 1 }} 或 a + 1 都当表达式正文，去掉花括号。 */
export const exprText = (value: string): string => value.trim().replace(/^\{\{\s*/, "").replace(/\s*\}\}$/, "").trim();

/**
 * 条件里的值：写了 {{ }} 的模板表达式原样保留，渲染时按入参类型写成字面量；裸写的 inputs.名 补上花括号；
 * 数字与布尔原样；其余按字符串字面量。
 * forceText：时间边界的列是按 format 写的文本，模板值一律并成 concat，渲染出来一定是带引号的文本。
 */
function valueText(value: string, forceText = false): string {
  const text = value.trim();
  if (text.includes("{{")) return templateText(text, forceText);
  if (BARE_INPUT.test(text)) return `{{ ${text} }}`;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return text;
  if (/^(?:true|false)$/i.test(text)) return text.toUpperCase();
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * 模板值并成一个 concat 表达式。表达式和文字混着写（{{ inputs.year }}-01）时必须这样：
 * 原样交给渲染器，渲染出来是 2025-01 这样的算式，月份列一行都对不上。
 */
function templateText(text: string, forceText: boolean): string {
  const whole = /^\{\{([\s\S]*)\}\}$/.exec(text);
  if (whole !== null && !whole[1]!.includes("{{")) return forceText ? `{{ concat(${whole[1]!.trim()}) }}` : text;
  const parts = text.match(/\{\{[\s\S]*?\}\}|[^{}]+/g) ?? [];
  const pieces = parts.map((part) => (part.startsWith("{{") ? part.slice(2, -2).trim() : `'${part.replace(/'/g, "''")}'`));
  return `{{ concat(${pieces.join(", ")}) }}`;
}

/** 取前几行：整数原样，其余都当模板表达式。 */
function takeText(value: string): string {
  const text = value.trim();
  if (/^\d+$/.test(text)) return text;
  return text.includes("{{") ? text : `{{ ${exprText(text)} }}`;
}

function cmpSql(cond: Extract<QueryCond, { kind: "cmp" }>): string {
  const left = cond.name;
  const right = cond.field !== undefined && cond.field !== "" ? cond.field : cond.value === undefined ? "NULL" : valueText(cond.value);
  switch (cond.op) {
    case "eq": return `${left} = ${right}`;
    // “不等于”把空值行算进去：业务上的“不是华东”包含没填大区的行，也与空值比较的 SQL 语义（直接丢行）不同
    case "ne": return `(${left} <> ${right} OR ${left} IS NULL)`;
    case "gt": return `${left} > ${right}`;
    case "gte": return `${left} >= ${right}`;
    case "lt": return `${left} < ${right}`;
    case "lte": return `${left} <= ${right}`;
    case "like": return `${left} LIKE ${right}`;
    case "notLike": return `(${left} NOT LIKE ${right} OR ${left} IS NULL)`;
    case "contains": return `${left} LIKE CONCAT('%', ${right}, '%')`;
    case "notContains": return `(${left} NOT LIKE CONCAT('%', ${right}, '%') OR ${left} IS NULL)`;
    case "in": return `${left} IN ${right}`;
    case "notIn": return `(${left} NOT IN ${right} OR ${left} IS NULL)`;
    case "isNull": return `${left} IS NULL`;
    default: return `${left} IS NOT NULL`;
  }
}

/** 相对时间写成 periodStart / periodEnd 的模板表达式；绝对时间按字面量比较（from、to 两端都包含）。 */
function rangeSql(cond: Extract<QueryCond, { kind: "range" }>): string {
  if (cond.last !== undefined) {
    const args = `${exprText(cond.last)}, ${cond.offset === undefined ? "0" : exprText(cond.offset)}, ${cond.complete === false ? "false" : "true"}`;
    const pattern = cond.format === "month" ? "YYYY-MM" : cond.format === "year" ? "YYYY" : "YYYY-MM-DD";
    const bound = (fn: "periodStart" | "periodEnd"): string => `{{ dateFormat(${fn}("${cond.grain ?? "month"}", ${args}), "${pattern}") }}`;
    return `(${cond.name} >= ${bound("periodStart")} AND ${cond.name} < ${bound("periodEnd")})`;
  }
  const parts: string[] = [];
  if (cond.from !== undefined && cond.from !== "") parts.push(`${cond.name} >= ${valueText(cond.from, true)}`);
  if (cond.to !== undefined && cond.to !== "") parts.push(`${cond.name} <= ${valueText(cond.to, true)}`);
  return parts.length === 1 ? parts[0] ?? "1 = 1" : `(${parts.join(" AND ")})`;
}

function condSql(cond: QueryCond, dialect: SqlDialect): string {
  switch (cond.kind) {
    case "cmp": return cmpSql(cond);
    case "range": return rangeSql(cond);
    case "expr": return exprToSql(cond.expr, { dialect, resolveName: (name) => name }).sql ?? "NULL";
    default: {
      const inner = cond.items.map((item) => condSql(item, dialect)).join(cond.op === "and" ? " AND " : " OR ");
      return cond.not === true ? `NOT (${inner})` : `(${inner})`;
    }
  }
}

/** 一组“并且”的条件写成 WHERE 子句；带 when 的条件包进模板的条件块。 */
function whereSql(conds: readonly QueryCond[], dialect: SqlDialect): string | undefined {
  if (conds.length === 0) return undefined;
  const parts = conds.map((cond) => {
    const when = "when" in cond && cond.when !== undefined && cond.when !== "" ? exprText(cond.when) : undefined;
    const sql = ` AND ${condSql(cond, dialect)}`;
    return when === undefined ? sql : `{{#if ${when}}}${sql}{{/if}}`;
  });
  return `WHERE 1 = 1${parts.join("")}`;
}

/** 把 <query> 转写成 SQL 模板（带 {{ }} 占位，交给原有的 SQL 模板编译）。 */
export function toSql(query: QueryDecl, options: LowerOptions): string {
  const dialect = options.dialect;
  const groups = query.columns.filter(isGroup);
  const aggs = new Map(query.columns.filter(isAgg).map((col) => [col.name, col] as const));
  const groupNames = groups.map((col) => col.name);
  const selectList = query.columns.map((col) => {
    switch (col.kind) {
      case "dim": return col.name;
      case "bucket": return `${groupExpr(col, dialect)} AS ${col.name}`;
      case "agg": return `${aggExpr(col, dialect)} AS ${col.name}`;
      default: return `${winExpr(col, aggs, groups, dialect)} AS ${col.name}`;
    }
  });
  const where = whereSql(query.where, dialect);
  const aggregated = aggs.size > 0 || query.columns.some(isWin);
  const inner = [
    `SELECT ${selectList.join(", ")}`,
    `FROM ${query.table}`,
    ...(where === undefined ? [] : [where]),
    ...(aggregated && groups.length > 0 ? [`GROUP BY ${groups.map((col) => groupExpr(col, dialect)).join(", ")}`] : []),
  ].join("\n");
  const order = query.order ?? [];
  const take = query.take !== undefined && query.take.trim() !== "" ? query.take.trim() : undefined;
  const tail = [
    ...(order.length > 0 ? [`ORDER BY ${sortSql(order)}`] : []),
    ...(take !== undefined ? [`LIMIT ${takeText(take)}`] : order.length > 0 ? [`LIMIT ${options.maxRows ?? DEFAULT_MAX_ROWS}`] : []),
  ];
  const having = whereSql(query.having, dialect);
  if (!aggregated) return [inner, ...tail].join("\n");
  if (having === undefined && tail.length === 0) return inner;
  return [
    `SELECT ${query.columns.map((col) => col.name).join(", ")} FROM (`,
    ...inner.split("\n").map((line) => `  ${line}`),
    ") AS q",
    ...(having === undefined ? [] : [having]),
    ...tail,
  ].join("\n");
}
