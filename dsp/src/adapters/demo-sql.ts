/**
 * 演示数据源：把演示表装进 Node 内置的 SQLite，真的执行 SQL。
 *
 * 它是数据源那一侧的替身，不属于内核：内核照旧只把一条 SQL 交给查询端口，不在内存里执行 SQL。
 * 以前这里是一段假的端口，只认模板生成的几种写法、按正则取条件后返回写死的结果；模型接进来之后
 * SQL 是任意的，必须真执行，否则“调试通过”说明不了任何问题。
 *
 * 照平台只读入口的做法：语句包成子查询再加行数上限。装完演示数据后用授权回调拒绝一切读取之外的动作。
 * 另外补了 Hive、MySQL 风格的常用日期函数，并把 interval 写法改写成函数调用，现有样例与模型写的常见语句都能跑。
 * current_date 这类取自注入的时钟，测试可以固定时间。
 *
 * 与 Hive、MySQL 的已知差异（提示词里会告诉模型）：两个整数字面量相除得整数（式子里有数值列时是小数）；
 * 没有 RLIKE、REGEXP；字符串拼接用 CONCAT。
 */
import { constants, DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { DspError } from "../core/errors.ts";
import { tableFromRows } from "../core/table.ts";
import type { Row, Table } from "../core/table.ts";
import { maskSql, statementProblem } from "../protocol/sql.ts";
import { extractSqlRefs } from "../protocol/sqlrefs.ts";

export interface DemoTableData {
  /** 所属的数据源标识。 */
  datasource: string;
  name: string;
  columns: ReadonlyArray<{ name: string; type: string }>;
  rows: readonly Row[];
}

export interface DemoSql {
  /** 执行一条查询：必须是单条查询；最多返回 maxRows 行。不属于这个数据源的表不执行。 */
  query(sql: string, datasource: string, maxRows: number): { table: Table; elapsedMs: number };
  close(): void;
}

/** SQL 函数的参数与结果。 */
type SqlValue = SQLOutputValue;

/** 只有这些动作放行：查询、读列、调函数、递归。 */
const READ_ACTIONS: ReadonlySet<number> = new Set([constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION, constants.SQLITE_RECURSIVE]);
const DAY_MS = 86_400_000;
const pad = (value: number): string => String(value).padStart(2, "0");
const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

// ───────────── 日期 ─────────────

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 原值带时刻。 */
  time: boolean;
  /** 原值只到月（yyyy-MM）。 */
  monthOnly: boolean;
}

const DATE_PARTS = /^(\d{4})-(\d{1,2})(?:-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?)?$/;

/** 解析 yyyy-MM、yyyy-MM-dd、yyyy-MM-dd HH:mm[:ss]；不认识时返回 null（函数结果是 NULL）。 */
function partsOf(value: unknown): Parts | null {
  if (value instanceof Date) {
    return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate(), hour: value.getUTCHours(), minute: value.getUTCMinutes(), second: value.getUTCSeconds(), time: false, monthOnly: false };
  }
  if (typeof value !== "string") return null;
  const m = DATE_PARTS.exec(value.trim());
  if (m === null) return null;
  return {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3] ?? 1), hour: Number(m[4] ?? 0), minute: Number(m[5] ?? 0), second: Number(m[6] ?? 0),
    time: m[4] !== undefined, monthOnly: m[3] === undefined,
  };
}

const msOf = (p: Parts): number => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);

const fromMs = (ms: number): Parts => {
  const d = new Date(ms);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), time: false, monthOnly: false };
};

/** 按原来的粒度写回。 */
function textOf(p: Parts): string {
  const day = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  if (p.monthOnly) return `${p.year}-${pad(p.month)}`;
  return p.time ? `${day} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` : day;
}

/** 加减月份：日超出目标月的天数时取月末（与 Hive、MySQL 一致）。 */
function shiftMonths(p: Parts, n: number): Parts {
  const first = new Date(Date.UTC(p.year, p.month - 1 + n, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return { ...p, year: first.getUTCFullYear(), month: first.getUTCMonth() + 1, day: Math.min(p.day, lastDay) };
}

/** MySQL 的 DATE_FORMAT 里常用的写法。 */
function mysqlFormat(p: Parts, format: string): string {
  const tokens: Record<string, string> = {
    Y: String(p.year).padStart(4, "0"), y: pad(p.year % 100), m: pad(p.month), c: String(p.month), d: pad(p.day), e: String(p.day),
    H: pad(p.hour), k: String(p.hour), i: pad(p.minute), s: pad(p.second), T: `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`, "%": "%",
  };
  return format.replace(/%(.)/g, (whole, key: string) => tokens[key] ?? whole);
}

const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** 把日期差写成天数。 */
function daysBetween(a: unknown, b: unknown): number | null {
  const x = partsOf(a);
  const y = partsOf(b);
  return x === null || y === null ? null : Math.round((msOf(x) - msOf(y)) / DAY_MS);
}

function registerDateFunctions(db: DatabaseSync, now: () => Date): void {
  /** 登记 SQL 函数；结果只能是 NULL、数字或字符串。 */
  const define = (name: string, body: (...args: SqlValue[]) => SqlValue, options: { deterministic?: boolean } = { deterministic: true }): void => {
    db.function(name, options, body);
  };
  const shiftMonthsBy = (value: SqlValue, n: SqlValue): SqlValue => {
    const p = partsOf(value);
    return p === null || !isNum(n) ? null : textOf(shiftMonths(p, n));
  };
  const shiftDaysBy = (value: SqlValue, n: SqlValue): SqlValue => {
    const p = partsOf(value);
    return p === null || !isNum(n) ? null : textOf(fromMs(msOf(p) + Math.trunc(n) * DAY_MS));
  };
  define("add_months", shiftMonthsBy);
  define("date_sub", (value, n) => shiftDaysBy(value, isNum(n) ? -n : n));
  define("subdate", (value, n) => shiftDaysBy(value, isNum(n) ? -n : n));
  define("date_add", shiftDaysBy);
  define("adddate", shiftDaysBy);
  // 整数结果写成 BigInt：JS 的 number 会被当成实数（2026 成了 2026.0），和文本列里的 '2026' 比不上
  const whole = (value: SqlValue, pick: (p: Parts) => number): SqlValue => {
    const p = partsOf(value);
    return p === null ? null : BigInt(pick(p));
  };
  define("year", (value) => whole(value, (p) => p.year));
  define("month", (value) => whole(value, (p) => p.month));
  define("day", (value) => whole(value, (p) => p.day));
  define("dayofmonth", (value) => whole(value, (p) => p.day));
  define("datediff", (a, b) => {
    const days = daysBetween(a, b);
    return days === null ? null : BigInt(days);
  });
  define("to_date", (value) => {
    const p = partsOf(value);
    return p === null ? null : `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  });
  define("date_format", (value, format) => {
    const p = partsOf(value);
    return p === null || typeof format !== "string" ? null : mysqlFormat(p, format);
  });
  define("months_between", (a, b) => {
    const x = partsOf(a);
    const y = partsOf(b);
    return x === null || y === null ? null : Math.round(((msOf(x) - msOf(y)) / (DAY_MS * 30.4375)) * 1_000_000) / 1_000_000;
  });
  const clock = { deterministic: false };
  define("now", () => clockText(now()), clock);
  define("sysdate", () => clockText(now()), clock);
  define("curdate", () => clockText(now()).slice(0, 10), clock);
  define("current_date", () => clockText(now()).slice(0, 10), clock);
  define("current_timestamp", () => clockText(now()), clock);
}

/** 时钟上的现在，按演示数据用的 UTC 写成 yyyy-MM-dd HH:mm:ss。 */
function clockText(at: Date): string {
  return `${at.toISOString().slice(0, 10)} ${at.toISOString().slice(11, 19)}`;
}

// ───────────── 方言改写 ─────────────

interface Edit {
  start: number;
  end: number;
  text: string;
}

/**
 * 一个简单的操作数：不带空格、逗号、括号的字面量或列名，后面可以跟一层括号（函数调用）。
 * 不用嵌套量词：那种写法在长语句上会回溯到几秒。
 */
const ARG = String.raw`[^(),\s]+(?:\([^()]*\))?`;
const UNIT = String.raw`(days?|months?|years?)`;

/**
 * 把 Hive、MySQL 风格的写法改写成 SQLite 能执行的形式。只改字符串与注释之外的部分。
 *   date_sub(x, interval 7 day) → date_sub(x, 7)；x - interval 1 month → add_months(x, -1)
 *   current_date - 30 → date_sub(current_date, 30)；current_date → 'yyyy-MM-dd'（取注入的时钟）
 *   limit 5, 10 → limit 10 offset 5；if(a, b, c) → iif(a, b, c)
 *   left(x, 4) → substr(x, 1, 4)；right(x, 2) → substr(x, -2)；cast(x as decimal(18, 2)) → cast(x as real)
 *   a / b → a * 1.0 / b：整数相除也得小数（Hive、MySQL 的规矩；SQLite 会取整）
 */
export function translate(sql: string, at: Date): string {
  const { masked, marks } = maskSql(sql);
  const now = clockText(at);
  const lit = (text: string): string => text
    .replace(/\bcurrent_date\b(?!\s*\()/gi, `'${now.slice(0, 10)}'`)
    .replace(/\bcurrent_timestamp\b(?!\s*\()/gi, `'${now}'`);
  /** arg 加减一段日期：天用 date_add / date_sub，月与年换算成月交给 add_months。delta 为负是往前。 */
  const offset = (arg: string, delta: number, unit: string): string => {
    if (unit.startsWith("day")) return delta < 0 ? `date_sub(${arg}, ${-delta})` : `date_add(${arg}, ${delta})`;
    return `add_months(${arg}, ${unit.startsWith("year") ? delta * 12 : delta})`;
  };
  const signed = (sign: string | undefined, n: number): number => (sign === "-" ? -n : n);
  const edits: Edit[] = [];
  const outside = (start: number, end: number): boolean => {
    for (let i = start; i < end; i += 1) {
      const mark = marks[i];
      if (mark !== undefined && mark !== " " && mark !== "\n") return false;
    }
    return true;
  };
  const overlaps = (start: number, end: number): boolean => edits.some((edit) => start < edit.end && end > edit.start);
  const collect = (pattern: RegExp, build: (m: RegExpExecArray) => string): void => {
    for (const m of masked.matchAll(pattern)) {
      const start = m.index ?? -1;
      const end = start + m[0].length;
      if (start < 0 || !outside(start, end) || overlaps(start, end)) continue;
      edits.push({ start, end, text: lit(build(m)) });
    }
  };
  collect(new RegExp(String.raw`\b(current_date|current_timestamp|now\(\)|curdate\(\)|sysdate\(\))\s*([+-])\s*(\d+)\b`, "gi"), (m) => offset(m[1] ?? "", signed(m[2], Number(m[3])), "day"));
  collect(new RegExp(String.raw`\b(date_sub|subdate|date_add|adddate)\s*\(\s*(${ARG})\s*,\s*interval\s+'?(-?\d+)'?\s*${UNIT}\s*\)`, "gi"), (m) => {
    const adding = (m[1] ?? "").toLowerCase().includes("add");
    return offset(m[2] ?? "", signed(adding ? "+" : "-", Number(m[3])), m[4] ?? "day");
  });
  collect(new RegExp(String.raw`(${ARG})\s*([+-])\s*interval\s+'?(-?\d+)'?\s*${UNIT}\b`, "gi"), (m) => offset(m[1] ?? "", signed(m[2], Number(m[3])), m[4] ?? "day"));
  collect(/\blimit\s+(\d+)\s*,\s*(\d+)\b/gi, (m) => `limit ${m[2]} offset ${m[1]}`);
  collect(/\bif\s*\(/gi, () => "iif(");
  // MySQL、Hive 的 left / right；SQLite 只有 substr
  collect(new RegExp(String.raw`\bleft\s*\(\s*(${ARG})\s*,\s*(\d+)\s*\)`, "gi"), (m) => `substr(${m[1]}, 1, ${m[2]})`);
  collect(new RegExp(String.raw`\bright\s*\(\s*(${ARG})\s*,\s*(\d+)\s*\)`, "gi"), (m) => `substr(${m[1]}, -${m[2]})`);
  // cast(x as decimal(18, 2)) → cast(x as real)：SQLite 没有定点小数，整数转完还是整数、相除会取整；Hive、MySQL 里是小数
  collect(/\bcast\s*\(\s*((?:[^()]|\([^()]*\))+?)\s+as\s+(?:decimal|numeric)\s*\(\s*\d+\s*,\s*[1-9]\d*\s*\)\s*\)/gi, (m) => `CAST(${m[1]} AS REAL)`);
  // 整数相除：Hive、MySQL 得小数，SQLite 取整。在除号前乘 1.0，两边一律按实数除（优先级相同、左结合，结果不变）
  for (let at = 0; at < masked.length; at += 1) {
    if (masked[at] !== "/" || !outside(at, at + 1) || overlaps(at, at + 1)) continue;
    edits.push({ start: at, end: at + 1, text: "* 1.0 /" });
  }
  collect(/\bcurrent_date\b(?!\s*\()/gi, () => `'${now.slice(0, 10)}'`);
  collect(/\bcurrent_timestamp\b(?!\s*\()/gi, () => `'${now}'`);
  let out = sql;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}

// ───────────── 装配 ─────────────

/** 装一个内存库：建表、灌数、补日期函数，然后只许读。 */
export function createDemoSql(tables: readonly DemoTableData[], now: () => Date = (): Date => new Date()): DemoSql {
  const db = new DatabaseSync(":memory:");
  const owners = new Map<string, string>();
  for (const table of tables) {
    owners.set(table.name.toLowerCase(), table.datasource);
    // 数值列按实数存：SQLite 的整数相除取整，Hive 与 MySQL 得小数。按实数存之后，只要式子里有数值列，相除就是小数。
    const defs = table.columns.map((column) => `${quote(column.name)} ${column.type === "number" ? "REAL" : "TEXT"}`);
    db.exec(`CREATE TABLE ${quote(table.name)} (${defs.join(", ")})`);
    const names = table.columns.map((column) => column.name);
    const insert = db.prepare(`INSERT INTO ${quote(table.name)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`);
    for (const row of table.rows) {
      insert.run(...names.map((name) => {
        const value = row[name];
        return typeof value === "number" || typeof value === "bigint" || typeof value === "string" ? value : null;
      }));
    }
  }
  registerDateFunctions(db, now);
  // 读取之外一律拒绝；内部表（sqlite_ 开头）也不让读。
  db.setAuthorizer((action, name) => {
    if (action === constants.SQLITE_READ && name !== null && /^sqlite_/i.test(name)) return constants.SQLITE_DENY;
    return READ_ACTIONS.has(action) ? constants.SQLITE_OK : constants.SQLITE_DENY;
  });

  const fail = (message: string, hint: string): never => {
    throw new DspError({ code: "SQL", message, hint });
  };

  return {
    query(sql, datasource, maxRows) {
      const started = Date.now();
      const problem = statementProblem(sql);
      if (problem !== undefined) fail(`演示数据源拒绝执行：${problem}`, "只接受一条以 SELECT 或 WITH 开头的查询语句");
      const statement = translate(sql, now());
      for (const table of extractSqlRefs(statement).tables) {
        const bare = table.slice(table.lastIndexOf(".") + 1).toLowerCase();
        const owner = owners.get(bare);
        if (owner === undefined) fail(`数据源 ${datasource} 里没有表 ${table}`, "只能用这个数据源里登记过的表");
        if (owner !== datasource) fail(`表 ${table} 属于数据源 ${owner}，不属于 ${datasource}`, "到表所在的数据源上查，或分两步查完再用 formula 关联");
      }
      const limit = Math.max(0, Math.floor(maxRows));
      let rows: Record<string, unknown>[] = [];
      let names: string[] = [];
      try {
        const stmt = db.prepare(`SELECT * FROM (${statement}) AS data_agent_read_only LIMIT ${limit}`);
        rows = stmt.all().map((row) => ({ ...row }));
        names = stmt.columns().map((column) => column.name);
      } catch (error) {
        fail(`演示数据源执行失败：${error instanceof Error ? error.message : String(error)}`, "检查这条语句的语法、函数与列名。演示数据源按通用 SQL 执行，已补 add_months、date_sub、date_add、year、month、day、datediff、date_format");
      }
      // 空结果也要有列名，后面步骤才知道这张表长什么样
      const table = rows.length === 0 ? tableFromRows([], names.map((name) => ({ name, type: "unknown" }))) : tableFromRows(rows);
      return { table, elapsedMs: Date.now() - started };
    },
    close(): void {
      db.close();
    },
  };
}
