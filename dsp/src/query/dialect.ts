/**
 * 方言档案：<query> 转写成 SQL 时，各数据源真正不同的那几处。
 *
 * 转写出的 SQL 只用四种方言都有的写法，所以差异很少。相对时间不在其中：边界由内核在每次调用时算成字面量，
 * SQL 里不出现日期函数，也就不依赖数据库的时钟与会话时区。
 */
import type { Dialect } from "../platform/ports.ts";
import type { Grain } from "./ast.ts";

export interface SqlDialect {
  /** 方言标识；通用写法用 portable。 */
  id: string;
  /** 标识符需要引用时的写法。列名都是登记过的标识，通常不需要。 */
  quote(identifier: string): string;
  /** 字符长度（按字符数，不按字节数）。 */
  charLength(expr: string): string;
  /** 真正的日期类型的列按粒度归并。文本日期列的归并四方言相同，不在这里。 */
  dateBucket(column: string, grain: Exclude<Grain, "day">): string;
}

const PORTABLE: SqlDialect = {
  id: "portable",
  quote: (identifier) => identifier,
  charLength: (expr) => `LENGTH(${expr})`,
  dateBucket: (column, grain) => (grain === "month" ? `SUBSTR(${column}, 1, 7)` : `SUBSTR(${column}, 1, 4)`),
};

/** 各方言的档案。openGauss 与 PostgreSQL 同属一系，写法相同。 */
const DIALECTS: Readonly<Record<string, SqlDialect>> = {
  mysql: {
    ...PORTABLE,
    id: "mysql",
    quote: (identifier) => `\`${identifier}\``,
    charLength: (expr) => `CHAR_LENGTH(${expr})`,
    dateBucket: (column, grain) => (grain === "month" ? `DATE_FORMAT(${column}, '%Y-%m')` : `DATE_FORMAT(${column}, '%Y')`),
  },
  hive: {
    ...PORTABLE,
    id: "hive",
    quote: (identifier) => `\`${identifier}\``,
    dateBucket: (column, grain) => (grain === "month" ? `date_format(${column}, 'yyyy-MM')` : `date_format(${column}, 'yyyy')`),
  },
  postgres: {
    ...PORTABLE,
    id: "postgres",
    quote: (identifier) => `"${identifier}"`,
    dateBucket: (column, grain) => (grain === "month" ? `to_char(${column}, 'YYYY-MM')` : `to_char(${column}, 'YYYY')`),
  },
  opengauss: {
    ...PORTABLE,
    id: "opengauss",
    quote: (identifier) => `"${identifier}"`,
    dateBucket: (column, grain) => (grain === "month" ? `to_char(${column}, 'YYYY-MM')` : `to_char(${column}, 'YYYY')`),
  },
};

/** 取某方言的档案；不认识的方言用通用写法。 */
export function dialectOf(dialect: Dialect | string | undefined): SqlDialect {
  return (dialect !== undefined && DIALECTS[dialect]) || PORTABLE;
}
