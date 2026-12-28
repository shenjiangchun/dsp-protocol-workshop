// 从 SQL 模板里提取引用的表与列，供登记检查（rules.ts）与运行期的数据权限校验使用。
//
// 做法（sdd/specs/001-protocol/design.md 的“表与列的提取”）：
//   1. 把语句扫一遍，标记字符串字面量、引号标识符、-- 与 /* */ 注释、{{ }} 模板块、括号深度
//   2. 记录 WITH 名字 AS ( … ) 定义的 CTE 名，取表名时排除（带模式的名字指向真实表，不因与 CTE 同名而排除）
//   3. 在 FROM、JOIN 之后取表名：支持 模式.表；FROM a, b；FROM a JOIN b ON …, c；遇 ( 跳过整个子查询（它不是表），
//      但子查询内部的 FROM、JOIN 照常处理
//   4. 列：对每张提取到的表，用它登记的列名在语句的标识符里做精确匹配（referencedColumns）；表名与别名声明不算列引用
//
// 与设计稿的一处不同：设计稿说“只看深度为 0 的标识符”，但样例 06、11 的主表在 CTE 内部（深度大于 0）。
// 只看深度 0 会漏掉它们，登记检查就形同虚设。所以任何深度上的 FROM、JOIN 都取表名；括号深度只用来识别子查询与 CTE。
//
// 提取过程不抛错：无法识别的结构不产生表名，但不影响其他表。

interface Tok {
  /** id：标识符；num：数字；p：单个标点。 */
  k: "id" | "num" | "p";
  v: string;
  /** 引号标识符（"…" 或 `…`）：它不可能是关键字。 */
  q?: true;
}

/** 提取到的一张表。 */
interface TableInfo {
  /** 语句里写的名字，含模式时是 模式.表。 */
  name: string;
  /** 不含模式的部分。 */
  bare: string;
  alias?: string;
}

/** 语句里出现的一个标识符。quals 是它前面的限定链（小写）：a.b.c 里 c 的 quals 是 ["a", "b"]。 */
interface IdentRef {
  name: string;
  lower: string;
  quals: string[];
  /** 后面紧跟 `.标识符`：它是限定链的第一段。当它是某张表的别名或名字时，它是限定符而不是列引用。 */
  lead?: true;
}

interface Analysis {
  /** 按全名（小写）去重的表，保持首次出现的顺序。 */
  tables: Map<string, TableInfo>;
  idents: IdentRef[];
  /** CTE 名（小写）。 */
  cte: Set<string>;
}

export interface SqlRefs {
  /** 引用到的表：FROM、JOIN 后的名字，已排除 CTE 名与子查询，含 模式.表 的写法，按首次出现的顺序。 */
  tables: string[];
  /** 每张表被引用的列。给了 registry 时是登记列里在语句中出现的，加上带限定的引用（别名.列、表.列）；没给时只有带限定的引用。 */
  columns: Record<string, string[]>;
}

// ───────────── 分词 ─────────────

const WHITESPACE: ReadonlySet<number> = new Set([32, 9, 10, 13, 12, 11]);
const QUOTE = 34; // "
const BACKTICK = 96; // `
const APOSTROPHE = 39; // '

function isDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isIdStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
}

function isIdChar(c: number): boolean {
  return isIdStart(c) || isDigit(c);
}

/** 从 i 处的引号读到配对的引号（连续两个引号表示引号本身）。返回 [内容结束位置, 是否闭合]。 */
function readQuoted(sql: string, i: number, quote: number): [number, boolean] {
  const n = sql.length;
  let j = i + 1;
  while (j < n) {
    if (sql.charCodeAt(j) === quote) {
      if (sql.charCodeAt(j + 1) === quote) {
        j += 2;
        continue;
      }
      return [j, true];
    }
    j++;
  }
  return [n, false];
}

/** 跳过 {{ … }} 模板块，返回其后的位置；没有闭合时到末尾。 */
function skipTemplate(sql: string, i: number): number {
  const end = sql.indexOf("}}", i + 2);
  return end < 0 ? sql.length : end + 2;
}

function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql.charCodeAt(i);
    if (WHITESPACE.has(c)) {
      i++;
    } else if (c === 45 && sql.charCodeAt(i + 1) === 45) {
      // -- 行注释
      const end = sql.indexOf("\n", i + 2);
      if (end < 0) break;
      i = end;
    } else if (c === 47 && sql.charCodeAt(i + 1) === 42) {
      // /* 块注释 */
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 2;
    } else if (c === APOSTROPHE) {
      // '字符串'：内容不参与提取
      const [end, closed] = readQuoted(sql, i, c);
      if (!closed) break;
      i = end + 1;
    } else if (c === 123 && sql.charCodeAt(i + 1) === 123) {
      i = skipTemplate(sql, i);
    } else if (c === QUOTE || c === BACKTICK) {
      // "标识符" 或 `标识符`
      const [end, closed] = readQuoted(sql, i, c);
      const doubled = String.fromCharCode(c).repeat(2);
      out.push({ k: "id", v: sql.slice(i + 1, end).replaceAll(doubled, String.fromCharCode(c)), q: true });
      if (!closed) break;
      i = end + 1;
    } else if (isDigit(c) || (c === 46 && isDigit(sql.charCodeAt(i + 1)))) {
      let j = c === 46 ? i + 1 : i;
      while (j < n && isDigit(sql.charCodeAt(j))) j++;
      if (sql.charCodeAt(j) === 46) {
        j++;
        while (j < n && isDigit(sql.charCodeAt(j))) j++;
      }
      const exponent = sql.charCodeAt(j);
      if (exponent === 101 || exponent === 69) {
        const sign = sql.charCodeAt(j + 1);
        let k = sign === 43 || sign === 45 ? j + 2 : j + 1;
        while (k < n && isDigit(sql.charCodeAt(k))) k++;
        if (k > j + 1) j = k;
      }
      out.push({ k: "num", v: sql.slice(i, j) });
      i = j;
    } else if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isIdChar(sql.charCodeAt(j))) j++;
      out.push({ k: "id", v: sql.slice(i, j) });
      i = j;
    } else {
      out.push({ k: "p", v: sql.charAt(i) });
      i++;
    }
  }
  return out;
}

// ───────────── 扫描 ─────────────

/** 这些词后面的标识符不是表别名。 */
const RESERVED: ReadonlySet<string> = new Set(
  (
    "ADD ALL ALTER AND ANY AS ASC BETWEEN BOTH BY CASE CAST COLUMN CROSS CUBE CURRENT_DATE CURRENT_TIMESTAMP CURRENT_USER " +
    "DEFAULT DELETE DESC DISTINCT DROP ELSE END ESCAPE EXCEPT EXISTS FALSE FETCH FIRST FOR FROM FULL GLOBAL GROUP GROUPING " +
    "HAVING IF IN INNER INSERT INTERSECT INTO IS JOIN KEY LATERAL LEADING LEFT LIKE LIMIT LOCAL MATCH MERGE NATURAL NOT NULL " +
    "OFFSET ON OR ORDER OUTER OVER PARTITION PREWHERE QUALIFY RECURSIVE RIGHT SELECT SET SOME STORED TABLE TABLESAMPLE THEN " +
    "TRAILING TRUE UNION UPDATE USING VALUES WHEN WHERE WINDOW WITH"
  ).split(" "),
);
/** 这些函数的参数里有 FROM（EXTRACT(x FROM y) 等），不是子句。 */
const FN_WITH_FROM: ReadonlySet<string> = new Set(["EXTRACT", "SUBSTRING", "TRIM", "POSITION", "OVERLAY"]);
/** 这些子句关键字之后不再是 FROM 的表列表：里面的逗号不是 FROM a, b 的逗号。 */
const CLAUSE_END: ReadonlySet<string> = new Set(
  ("SELECT WHERE GROUP ORDER HAVING LIMIT OFFSET UNION EXCEPT INTERSECT WINDOW QUALIFY FETCH SET RETURNING").split(" "),
);

interface Frame {
  /** WITH 所在的括号深度。 */
  depth: number;
  state: "name" | "named" | "body";
  name?: string;
  /** CTE 正文所在的深度。 */
  bodyDepth: number;
}

function walk(toks: Tok[]): Analysis {
  const result: Analysis = { tables: new Map(), idents: [], cte: new Set() };
  let depth = 0;
  let wantSource = false; // 刚见过 FROM 或 JOIN（或 FROM 列表里的逗号）：下一个标识符是表名或子查询
  let aliasPending = false; // 刚读完一个表名：接下来可选 AS 与别名
  let skipAlias = false; // 子查询刚闭合：接下来可选 AS 与别名，它不是表
  let lastTable: string | undefined; // 最近登记的表的全名（小写），别名归属它
  const subqueries: number[] = []; // 处于表位置的子查询的深度栈
  const fnStack: Array<string | undefined> = []; // 各层括号里紧挨着 "(" 的函数名
  const frames: Frame[] = []; // WITH … AS ( … ) 列表
  const inFrom: boolean[] = []; // 各层括号深度上是否正处于 FROM 的表列表里：逗号后面还有表

  for (let i = 0; i < toks.length; i++) {
    const token = toks[i];
    if (token === undefined) break;
    const next = toks[i + 1];
    const prev = toks[i - 1];
    if (token.k === "p") {
      if (token.v === "(") {
        fnStack[depth] = prev?.k === "id" && prev.q !== true ? prev.v.toUpperCase() : undefined;
        const frame = frames[frames.length - 1];
        if (frame !== undefined && frame.depth === depth && frame.state === "named" && prev?.k === "id" && prev.v.toUpperCase() === "AS") {
          cteAdd(result, frame.name); // 名字 AS ( ：CTE 正文开始。名字 (a, b) AS ( 是列清单，不在这里
          frame.state = "body";
          frame.bodyDepth = depth;
        }
        if (wantSource) subqueries.push(depth);
        wantSource = false;
        depth++;
      } else if (token.v === ")") {
        depth = Math.max(0, depth - 1);
        inFrom[depth + 1] = false; // 离开这一层括号：里面的 FROM 状态不再有效
        if (subqueries[subqueries.length - 1] === depth) {
          subqueries.pop();
          skipAlias = true;
        }
        const frame = frames[frames.length - 1];
        if (frame !== undefined && frame.state === "body" && frame.bodyDepth === depth) {
          if (next?.v === ",") frame.state = "name"; // 同一个 WITH 里还有下一个 CTE
          else frames.pop();
        }
      } else if (token.v === "," && (aliasPending || skipAlias || inFrom[depth] === true)) {
        wantSource = true; // FROM a, b；FROM a JOIN b ON …, c
        aliasPending = false;
        skipAlias = false;
      }
      continue;
    }
    if (token.k === "num") continue;

    // 标识符：先记下出现位置与限定链
    const upper = token.v.toUpperCase();
    const chain: string[] = [];
    for (let j = i - 1; toks[j]?.k === "p" && toks[j]?.v === "." && toks[j - 1]?.k === "id"; j -= 2) {
      chain.unshift((toks[j - 1]?.v ?? "").toLowerCase());
    }
    result.idents.push({
      name: token.v, lower: token.v.toLowerCase(), quals: chain,
      ...(next?.v === "." && toks[i + 2]?.k === "id" ? { lead: true as const } : {}),
    });
    const word = token.q !== true; // 引号标识符不可能是关键字

    if (skipAlias || aliasPending) {
      if (word && upper === "AS") continue;
      const wasSubquery = skipAlias;
      skipAlias = false;
      if (!word || !RESERVED.has(upper)) {
        if (!wasSubquery && lastTable !== undefined) {
          const info = result.tables.get(lastTable);
          if (info !== undefined && info.alias === undefined) info.alias = token.v;
        }
        aliasPending = true; // 别名之后还可能跟逗号：FROM a x, b
        result.idents.pop(); // 别名声明不是列引用
        continue;
      }
      aliasPending = false; // 不是别名，是关键字：落下去按关键字处理
    }

    // 关键字（引号标识符不可能是关键字）
    if (word) {
      if (CLAUSE_END.has(upper)) inFrom[depth] = false;
      if (upper === "WITH") {
        frames.push({ depth, state: "name", bodyDepth: -1 });
        continue;
      }
      const frame = frames[frames.length - 1];
      if (frame !== undefined && frame.depth === depth && frame.state === "name") {
        if (upper === "RECURSIVE") continue; // WITH RECURSIVE 名字 AS (…
        frame.name = token.v.toLowerCase();
        frame.state = "named";
        continue;
      }
      const prevUpper = prev?.k === "id" && prev.q !== true ? prev.v.toUpperCase() : "";
      // IS DISTINCT FROM、EXTRACT(x FROM y) 这类函数参数里的 FROM 不是子句。fnStack[depth - 1] 是包着当前这一层的函数名
      const insideFromFunction = FN_WITH_FROM.has(fnStack[depth - 1] ?? "");
      if (upper === "FROM" && prevUpper !== "DISTINCT" && !insideFromFunction) {
        wantSource = true;
        inFrom[depth] = true;
        continue;
      }
      if (upper === "JOIN" || upper === "STRAIGHT_JOIN") {
        wantSource = true;
        inFrom[depth] = true;
        continue;
      }
      if (upper === "LATERAL" || upper === "ONLY") continue;
    }

    // 表位置上的标识符：表名，可以是引号标识符，也可以是 模式.表
    if (!wantSource) continue;
    wantSource = false;
    if (word && RESERVED.has(upper)) continue; // 关键字（UNION … SELECT、VALUES …）
    if (next?.v === "(") continue; // UNNEST(…)、TABLE(…) 这类表函数

    let name = token.v;
    let end = i;
    while (toks[end + 1]?.v === "." && toks[end + 2]?.k === "id") {
      name += `.${toks[end + 2]?.v ?? ""}`;
      end += 2;
    }
    i = end;
    const key = name.toLowerCase();
    if (!result.tables.has(key)) result.tables.set(key, { name, bare: name.slice(name.lastIndexOf(".") + 1) });
    lastTable = key;
    aliasPending = true;
    result.idents.pop(); // 表名不是列引用
  }
  return result;
}

function cteAdd(result: Analysis, name: string | undefined): void {
  if (name !== undefined && name !== "") result.cte.add(name);
}

// ───────────── 对外 ─────────────

const cache = new Map<string, Analysis>();

function analyze(sql: string): Analysis {
  const hit = cache.get(sql);
  if (hit !== undefined) return hit;
  let analysis: Analysis;
  try {
    analysis = walk(tokenize(sql));
  } catch {
    analysis = { tables: new Map(), idents: [], cte: new Set() }; // 不抛错：认不出的语句当作没有表
  }
  if (cache.size >= 128) cache.clear();
  cache.set(sql, analysis);
  return analysis;
}

/** 真正的表：排除 CTE 名。带模式的名字（dw.sales）指向真实表，不因与 CTE 同名而被排除。 */
function realTables(analysis: Analysis): TableInfo[] {
  return [...analysis.tables.values()].filter((table) => !analysis.cte.has((table.name.includes(".") ? table.name : table.bare).toLowerCase()));
}

/** 能限定到这张表的名字：全名、不带模式的名、别名（都是小写）。 */
function qualifiers(table: TableInfo): Set<string> {
  return new Set([table.name.toLowerCase(), table.bare.toLowerCase(), ...(table.alias === undefined ? [] : [table.alias.toLowerCase()])]);
}

/** 在登记表里按名字找列：先精确匹配，再不分大小写匹配全名或不带模式名。 */
function registeredColumns(registry: ReadonlyMap<string, readonly string[]>, table: TableInfo): readonly string[] | undefined {
  const full = registry.get(table.name) ?? registry.get(table.bare);
  if (full !== undefined) return full;
  for (const [key, columns] of registry) {
    if (key.toLowerCase() === table.name.toLowerCase() || key.toLowerCase() === table.bare.toLowerCase()) return columns;
  }
  return undefined;
}

/**
 * 表 table 被引用的列。
 * - registered 给了：返回其中在语句里出现的列名（按标识符精确匹配，不分大小写，返回登记里的写法），外加带限定的引用；
 *   带别的表的别名或名字做限定的标识符不算在内。
 * - registered 没给：只返回带限定（别名.列、表.列）的引用。
 */
function columnsOf(analysis: Analysis, table: TableInfo, registered: readonly string[] | undefined): string[] {
  const mine = qualifiers(table);
  const others = new Set<string>();
  for (const other of analysis.tables.values()) {
    if (other !== table) for (const name of qualifiers(other)) others.add(name);
  }
  // 限定链的第一段如果是某张表（含本表）的别名或名字，它就是限定符：t.col 里的 t、dw.sales.col 里的 sales
  const names = new Set([...mine, ...others]);
  const wanted = new Map<string, string>((registered ?? []).map((name) => [name.toLowerCase(), name]));
  const out: string[] = [];
  const seen = new Set<string>();
  const take = (name: string): void => {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  };
  for (const ident of analysis.idents) {
    if (ident.lead === true && names.has(ident.lower)) continue;
    const qualifier = ident.quals[ident.quals.length - 1];
    const hit = wanted.get(ident.lower);
    if (qualifier !== undefined && others.has(qualifier) && !mine.has(qualifier)) continue; // 别的表的列
    if (qualifier !== undefined && mine.has(qualifier)) {
      take(hit ?? ident.name); // 别名.列、表.列
      continue;
    }
    if (hit !== undefined) take(hit); // 登记列里按标识符精确匹配到的；没给登记列时这里不会有
  }
  return out;
}

/**
 * 从语句里提取表与列。
 * registry（表名 → 登记的列名）可选：给了就把登记列里在语句中出现的列也填进 columns。
 */
export function extractSqlRefs(sql: string, registry?: ReadonlyMap<string, readonly string[]>): SqlRefs {
  if (typeof sql !== "string") return { tables: [], columns: {} };
  const analysis = analyze(sql);
  const tables = realTables(analysis);
  return {
    tables: tables.map((table) => table.name),
    columns: Object.fromEntries(tables.map((table) => [table.name, columnsOf(analysis, table, registry === undefined ? undefined : registeredColumns(registry, table))])),
  };
}

/** table 登记的列（columnNames）里，哪些在语句里被引用了。按首次出现的顺序，返回登记里的写法。 */
export function referencedColumns(sql: string, table: string, columnNames: readonly string[]): string[] {
  if (typeof sql !== "string" || columnNames.length === 0) return [];
  const analysis = analyze(sql);
  const key = table.toLowerCase();
  const bare = key.slice(key.lastIndexOf(".") + 1);
  const target = realTables(analysis).find((item) => item.name.toLowerCase() === key || item.bare.toLowerCase() === bare);
  return target === undefined ? [] : columnsOf(analysis, target, columnNames);
}
