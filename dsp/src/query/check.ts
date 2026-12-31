/**
 * <query> 的校验：不依赖登记信息的写在 <query> 自身的规则，加上对表与列的核对（给了表的列时）。
 * 返回问题列表（QUERY_…），不抛错；由协议的规则检查转成 Issue，位置指到出错的元素。
 */
import type { QueryAgg, QueryColumn, QueryCond, QueryDecl, QueryProblem } from "./ast.ts";
import type { SqlDialect } from "./dialect.ts";
import { exprToSql } from "./expr-sql.ts";

export interface CheckOptions {
  dialect: SqlDialect;
  /** 这张表登记的列。给了就核对 <query> 引用到的列。 */
  columns?: readonly string[];
}

type At = { path: string; line: number };

/** 需要比较值的运算。 */
const VALUE_OPS: ReadonlySet<string> = new Set(["eq", "ne", "gt", "gte", "lt", "lte", "like", "notLike", "contains", "notContains", "in", "notIn"]);
/** 作用于某个聚合列的窗口函数。 */
const TARGET_WINS: ReadonlySet<string> = new Set(["lag", "lead", "runningSum", "share"]);
/** 需要排序键的窗口函数。 */
const ORDERED_WINS: ReadonlySet<string> = new Set(["rank", "denseRank", "rowNumber", "lag", "lead", "runningSum"]);

const isAgg = (col: QueryColumn): col is QueryAgg => col.kind === "agg";

export function checkQuery(query: QueryDecl, options: CheckOptions): QueryProblem[] {
  const problems: QueryProblem[] = [];
  const add = (rule: string, message: string, hint: string, at: At, column?: number): void => {
    problems.push({ rule, message, hint, path: at.path, line: at.line, column });
  };
  const known = options.columns === undefined ? undefined : new Set(options.columns.map((name) => name.toLowerCase()));
  const tableColumn = (name: string, at: At): void => {
    if (name !== "" && known !== undefined && !known.has(name.toLowerCase())) {
      add("QUERY_COLUMN_UNKNOWN", `表 ${query.table || "(未写表名)"} 里没有列 "${name}"`, "只能用这张表登记过的列；要别的表的列，另写一步再关联", at);
    }
  };
  /** 表达式翻一遍：语法、函数、名字。names 交给调用方核对。 */
  const expression = (source: string, what: string, at: At, check: (name: string) => void): void => {
    const result = exprToSql(source, { dialect: options.dialect, resolveName: () => "x" });
    if (result.problem !== undefined) {
      add(result.problem.rule, `${what}：${result.problem.message}`, result.problem.hint, { path: at.path, line: result.problem.line || at.line }, result.problem.column);
      return;
    }
    for (const name of result.names) check(name);
  };

  if (query.table === "") add("QUERY_TABLE_MISSING", "<query> 没有写要查的表", '写 <from table="表名"/>；只能查一张表', query);
  if (query.columns.length === 0) add("QUERY_NO_COLUMNS", "<query> 没有输出列", "至少写一个 <dim>、<bucket>、<agg> 或 <win>", query);

  const names = new Set<string>();
  for (const col of query.columns) {
    if (col.name === "") {
      add("QUERY_NAME_MISSING", "输出列没有写 name", '给这一列写 name="输出列名"', col);
    } else if (names.has(col.name)) {
      add("QUERY_NAME_DUPLICATE", `输出列 "${col.name}" 重复`, "每个输出列的名字要唯一，给其中一个改名", col);
    }
    names.add(col.name);
  }
  const groups = query.columns.filter((col) => col.kind === "dim" || col.kind === "bucket");
  const groupNames = new Set(groups.map((col) => col.name));
  const aggs = new Map(query.columns.filter(isAgg).map((col) => [col.name, col] as const));

  for (const col of query.columns) {
    switch (col.kind) {
      case "dim":
        tableColumn(col.name, col);
        break;
      case "bucket":
        tableColumn(col.of, col);
        break;
      case "agg":
        if (col.expr !== undefined && col.expr.trim() !== "" && col.field !== undefined && col.field !== "") {
          add("QUERY_AGG_BODY", `聚合列 "${col.name}" 既写了 field 又写了正文`, "二选一：聚合一列用 field；聚合一个算式，把算式写在正文里", col);
        }
        if (col.func === "countDistinct" && (col.field === undefined || col.field === "")) {
          add("QUERY_AGG_FIELD", `去重计数 "${col.name}" 没有写 field`, '写成 <agg func="countDistinct" name="…" field="列名"/>', col);
        }
        const noField = col.func !== "count" && col.func !== "countDistinct" && (col.field === undefined || col.field === "") && (col.expr === undefined || col.expr.trim() === "");
        const sameNameMissing = col.func !== "count" && col.func !== "countDistinct" && col.expr === undefined && col.field !== undefined && col.field === col.name && known !== undefined && !known.has(col.field.toLowerCase());
        if (noField || sameNameMissing) {
          add("QUERY_AGG_FIELD", `聚合列 "${col.name}" 没有写 field，表里也没有同名列 "${col.name}"`, `写 field="被聚合的列名"，例如 <agg func="${col.func}" name="${col.name}" field="列名"/>；或把算式写在正文里`, col);
        }
        if (col.expr !== undefined && col.expr.trim() !== "") expression(col.expr, `聚合列 "${col.name}" 的正文`, col, (name) => tableColumn(name, col));
        if (col.field !== undefined && !sameNameMissing) tableColumn(col.field, col);
        break;
      default:
        if (groups.length === 0) {
          add("QUERY_WINDOW_GROUP", `窗口列 "${col.name}" 没有分组列：结果只有一行，名次与前后取值没有意义`, "窗口函数作用在分组之后；至少写一个 <dim> 或 <bucket>，或者去掉这一列", col);
        }
        if (TARGET_WINS.has(col.func) && (col.of === undefined || !aggs.has(col.of))) {
          add("QUERY_WINDOW_TARGET", `窗口列 "${col.name}" 的 of 必须指向一个聚合列`, '写成 of="某个 <agg> 的 name"，例如 <win func="lag" name="last_year" of="sales_amt" …/>', col);
        }
        if (ORDERED_WINS.has(col.func) && col.order.length === 0) {
          add("QUERY_WINDOW_ORDER", `窗口列 "${col.name}" 没有写 order`, '写成 order="月份列 asc"，否则名次与前后取值不确定', col);
        }
        if ((col.func === "lag" || col.func === "lead") && col.partitionBy.length === 0) {
          add("QUERY_WINDOW_PARTITION", `窗口列 "${col.name}" 没有写 partitionBy：不分区会跨组串行`, '写成 partitionBy="分组列"，例如 partitionBy="region_code"', col);
        }
        for (const key of col.partitionBy) {
          if (!groupNames.has(key)) add("QUERY_WINDOW_KEY", `窗口列 "${col.name}" 的 partitionBy 只能用分组列，"${key}" 不是`, "把这一列加进 <dim> 或 <bucket>，或者换一个分组列", col);
        }
        for (const { field } of col.order) {
          if (!names.has(field)) add("QUERY_WINDOW_ORDER_KEY", `窗口列 "${col.name}" 的 order 用了 "${field}"，它不是输出列`, "排序只能用输出列：分组列，或某个 <agg> 的 name", col);
        }
    }
  }

  const output = (name: string, what: string, at: At): void => {
    if (!names.has(name)) add("QUERY_HAVING_NAME", `${what} 里的 "${name}" 不是输出列`, '聚合之后只能按输出列来：先给这一列起名（如 <agg func="sum" name="sales_amt"/>），再在这里引用', at);
  };
  const condition = (cond: QueryCond, side: "where" | "having", nested: boolean): void => {
    if (nested && "when" in cond && cond.when !== undefined && cond.when !== "") {
      add("QUERY_WHEN_NESTED", "when 只能写在 <where>、<having> 第一层的条件上", "去掉 when，或把这条条件移到第一层", cond);
    }
    switch (cond.kind) {
      case "cmp": {
        const value = cond.value !== undefined && cond.value !== "" ? cond.value : undefined;
        const field = cond.field !== undefined && cond.field !== "" ? cond.field : undefined;
        if (VALUE_OPS.has(cond.op) && value === undefined && field === undefined) {
          add("QUERY_CMP_VALUE", `条件 "${cond.name}" 缺少 value`, '写 value="…"（字面量或 {{ inputs.名 }}），或用 field 与另一列比较', cond);
        }
        if (!VALUE_OPS.has(cond.op) && (value !== undefined || field !== undefined)) {
          add("QUERY_CMP_VALUE", `运算 ${cond.op} 不需要 value 与 field`, "去掉 value 与 field", cond);
        }
        if (value !== undefined && field !== undefined) add("QUERY_CMP_VALUE", `条件 "${cond.name}" 的 value 与 field 只能写一个`, "留下一个", cond);
        if (side === "where") {
          tableColumn(cond.name, cond);
          if (field !== undefined) tableColumn(field, cond);
        } else {
          output(cond.name, "<having>", cond);
        }
        break;
      }
      case "range": {
        const relative = cond.last !== undefined && cond.last !== "";
        const absolute = (cond.from !== undefined && cond.from !== "") || (cond.to !== undefined && cond.to !== "");
        if (!relative && !absolute) add("QUERY_RANGE_EMPTY", `时间范围 "${cond.name}" 既没有 last，也没有 from、to`, '相对写法给 last，如 last="{{ inputs.months }}"；绝对写法给 from、to', cond);
        if (relative && absolute) add("QUERY_RANGE_MIX", `时间范围 "${cond.name}" 的 last 与 from、to 只能选一种`, "删掉其中一种", cond);
        if (relative && cond.grain === undefined) add("QUERY_RANGE_GRAIN", `相对时间范围 "${cond.name}" 缺少 grain`, '写成 grain="day"、grain="month" 或 grain="year"', cond);
        if (side === "where") tableColumn(cond.name, cond);
        else output(cond.name, "<having>", cond);
        break;
      }
      case "expr":
        expression(cond.expr, side === "where" ? "<cond>" : "<having> 的 <cond>", cond, (name) => (side === "where" ? tableColumn(name, cond) : output(name, "<having>", cond)));
        break;
      default:
        if (cond.items.length === 0) add("QUERY_GROUP_EMPTY", `<${cond.not === true ? "not" : cond.op}> 里没有条件`, "放一个或多个条件进去，或者删掉它", cond);
        for (const item of cond.items) condition(item, side, true);
    }
  };
  for (const cond of query.where) condition(cond, "where", false);
  for (const cond of query.having) condition(cond, "having", false);

  const aggregated = aggs.size > 0 || query.columns.some((col) => col.kind === "win");
  if (query.having.length > 0 && !aggregated) {
    add("QUERY_HAVING_NO_AGG", "没有聚合列时 <having> 无处可筛", "聚合之前的筛选写在 <where> 里；删掉 <having>", { path: query.path, line: query.line });
  }
  if (groups.length === 0 && aggregated) {
    if (query.take !== undefined) add("QUERY_SINGLE_ROW", "没有分组列时结果只有一行，<take> 没有意义", "删掉 <take>，或者加一个分组列", query);
    if ((query.order ?? []).length > 0) add("QUERY_SINGLE_ROW", "没有分组列时结果只有一行，<order> 没有意义", "删掉 <order>，或者加一个分组列", query);
  }
  for (const key of query.order ?? []) output(key.field, "<order>", query);
  return problems;
}
