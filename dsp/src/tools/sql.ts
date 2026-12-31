// sql 工具：把渲染好的单条语句交给查询端口执行。
// 顺序：渲染 → 数据权限（有 authorizeSql 走平台重写，否则回退表级 check）→ 查询 → 截断判断。
// 权限被拒即不执行；截断默认报错，步骤声明 allow 才放行。

import { DspError } from "../core/errors.ts";
import type { Table } from "../core/table.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import type { PermissionDecision, QueryResult, SqlRewriteDecision } from "../platform/ports.ts";
import type { PlanStep } from "../protocol/plan.ts";
import { bodyMismatch, errorText, fail, isTable, portContext, portError, stepTimeoutMs } from "./expr.ts";

export const sqlTool: Tool = { name: "sql", run: runSql };

/** 被截断且步骤不允许时报错时的修复提示。 */
export const TRUNCATED_HINT = "在 SQL 里聚合，或用 repeat 分批，或在步骤上声明 onTruncate=allow";

type SqlBody = Extract<PlanStep["body"], { kind: "sql" }>;

async function runSql(call: ToolCall): Promise<ToolResult> {
  const { rt } = call;
  const body = call.node.body;
  if (body.kind !== "sql") fail(call, bodyMismatch(body.kind, "sql"));

  const sql = await authorizedSql(call, body);

  const query = rt.ports.query;
  if (!query) {
    fail(call, { code: "TOOL", message: "没有接查询端口，无法执行 SQL", hint: "部署时需要接入查询端口（ports.query）" });
  }
  const maxRows = maxRowsOf(body.maxRows, rt.limits.maxRowsPerSource, body.datasourceMaxRows);
  const context = portContext(call);
  rt.countDbCall();
  let result: QueryResult;
  try {
    // 多取一行用来判断是否截断；适配器按新契约也可以直接在结果上给 truncated 标记。
    result = await query.query({
      datasource: body.datasource,
      sql,
      options: { maxRows: maxRows + 1, timeoutMs: stepTimeoutMs(call) },
      context,
    });
  } catch (error) {
    throw portError(call, error, { message: "查询执行失败", hint: "检查 SQL 的语法、表名与字段名，或确认数据源可用" });
  }

  const table = tableOf(call, result, sql, body);
  const rows = table.rows.length;
  // 适配器给了源侧截断标记就以它为准（新契约）；没给（旧契约）保留「多取一行」与平台上限的保守判断：
  // 拿到上限那么多行时分不清是正好这么多还是被压掉了，只能当作可能被截断。上限取步骤声明、平台上限与数据源上限的最小值。
  const sourceTruncated = result.truncated === true;
  const atCap = maxRows === capOf(rt.limits.maxRowsPerSource, body.datasourceMaxRows);
  const maybeTruncated = sourceTruncated || rows > maxRows || (result.truncated === undefined && atCap && rows === maxRows);
  if (!maybeTruncated) return { products: { out: table } };
  if (body.onTruncate !== "allow") {
    fail(call, {
      code: "TRUNCATED",
      message: rows > maxRows
        ? `查询结果超过 ${maxRows} 行，被截断`
        : sourceTruncated
          ? "数据源侧对结果做了截断（源没有回传截断之外的行）"
          : `查询结果达到平台上限 ${maxRows} 行，可能被截断`,
      hint: TRUNCATED_HINT,
      detail: { maxRows, rows },
    });
  }
  return { products: { out: { columns: table.columns, rows: table.rows.slice(0, maxRows) } }, truncated: true };
}

function renderSql(call: ToolCall, body: SqlBody): string {
  let rendered: unknown;
  try {
    rendered = body.renderSql(call.scope);
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "SQL", message: `SQL 渲染失败：${errorText(error)}`, hint: "检查 SQL 模板里的表达式与控制块；名字要在本步骤的作用域内" },
      error,
    );
  }
  const sql = String(rendered);
  if (sql.includes("{{")) {
    fail(call, {
      code: "SQL",
      message: "SQL 渲染后还留有未替换的占位符 {{",
      hint: "检查 SQL 模板：表达式写法、分片与控制块是否闭合；入参的值里带 {{ 时先在表达式里清洗",
    });
  }
  if (sql.trim() === "") {
    fail(call, { code: "SQL", message: "SQL 渲染后是空的", hint: "检查模板里的条件块是否把整条语句都包住了" });
  }
  return sql;
}

/**
 * 渲染语句并过数据权限，返回要执行的语句（可能被平台重写过）。
 * 优先走 authorizeSql（行级/维度条件在平台返回的语句里）；适配器没实现时才回退到表级 check。
 */
async function authorizedSql(call: ToolCall, body: SqlBody): Promise<string> {
  const rendered = renderSql(call, body);
  if (call.rt.devNoPermissionCheck) return rendered;
  const tables = permissionTables(body);
  const port = call.rt.ports.permission;
  if (!port) {
    fail(call, {
      code: "FORBIDDEN",
      message: "没有接数据权限端口，出于安全默认拒绝执行",
      hint: "部署时需要接入数据权限端口（ports.permission）；只有测试环境可以用 devNoPermissionCheck 跳过校验",
    });
  }
  if (port.authorizeSql !== undefined) {
    let decision: SqlRewriteDecision;
    try {
      decision = await port.authorizeSql({
        principal: call.rt.principal,
        sql: rendered,
        tables,
        datasource: body.datasource,
        context: portContext(call),
      });
    } catch (error) {
      if (error instanceof DspError) throw error;
      fail(
        call,
        {
          code: "FORBIDDEN",
          message: `数据权限校验出错，出于安全默认拒绝执行：${errorText(error)}`,
          hint: "确认数据权限服务可用；在它恢复之前不会执行查询",
        },
        error,
      );
    }
    if (decision.allowed !== true) {
      const reason = decision.denyReason === undefined || decision.denyReason === "" ? tables.map(({ table }) => table).join("、") : decision.denyReason;
      fail(call, {
        code: "FORBIDDEN",
        message: `无权读取数据表：${reason}`,
        hint: "需要取得这些表的读取权限；请向管理员申请，或去掉协议里用到这些表的地方",
      });
    }
    // 放行必须同时给出要执行的语句（重写后的或原句）：适配器走重写入口却只回「允许」不给语句，按协议错误拒绝执行（fail-closed）。
    if (typeof decision.sql !== "string" || decision.sql.trim() === "") {
      fail(call, {
        code: "FORBIDDEN",
        message: "数据权限适配器返回了允许但没有给出要执行的语句",
        hint: "authorizeSql 放行时必须带 sql（重写后的语句；没有行级条件时回原句）——这是适配器的协议错误，修复前不会执行查询",
      });
    }
    // 平台给的语句（行级/维度条件在这里）就是要执行的语句。
    return decision.sql;
  }
  if (body.requiresSqlRewrite === true) {
    fail(call, {
      code: "FORBIDDEN",
      message: "这个数据源要求 SQL 重写鉴权，但权限适配器没有实现 authorizeSql",
      hint: "数据源登记为 requiresSqlRewrite（行级/维度权限只能靠重写落实）：适配器必须实现 authorizeSql，禁止回退表级 check；未实现前一律拒绝",
    });
  }
  await checkPermission(call, tables);
  return rendered;
}

/**
 * 表级数据权限：按主体对语句引用的表逐表校验，任何一张表没有获得放行都不执行。
 * 没有权限端口时同样拒绝（安全默认拒绝）；只有测试环境的 devNoPermissionCheck 能跳过。
 */
async function checkPermission(call: ToolCall, tables: Array<{ table: string; columns: string[] }>): Promise<void> {
  const port = call.rt.ports.permission;
  if (!port) {
    fail(call, {
      code: "FORBIDDEN",
      message: "没有接数据权限端口，出于安全默认拒绝执行",
      hint: "部署时需要接入数据权限端口（ports.permission）；只有测试环境可以用 devNoPermissionCheck 跳过校验",
    });
  }
  let decisions: PermissionDecision[];
  try {
    decisions = await port.check({ principal: call.rt.principal, tables, context: portContext(call) });
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      {
        code: "FORBIDDEN",
        message: `数据权限校验出错，出于安全默认拒绝执行：${errorText(error)}`,
        hint: "确认数据权限服务可用；在它恢复之前不会执行查询",
      },
      error,
    );
  }
  // 没有给出判定的表也算被拒：安全默认拒绝。
  const byTable = new Map((Array.isArray(decisions) ? decisions : []).map((decision) => [decision.table, decision]));
  const denied = tables.filter(({ table }) => byTable.get(table)?.allowed !== true);
  if (denied.length === 0) return;
  const reasons = denied.map(({ table }) => {
    const reason = byTable.get(table)?.reason;
    return reason === undefined || reason === "" ? table : `${table}（${reason}）`;
  });
  const names = denied.map(({ table }) => table);
  fail(call, {
    code: "FORBIDDEN",
    message: `无权读取数据表：${reasons.join("、")}`,
    hint: `需要取得数据表 ${names.join("、")} 的读取权限；请向管理员申请，或去掉协议里用到这些表的地方`,
    detail: { tables: names },
  });
}

/** 语句引用的表（去重、保持顺序）与各自的列。 */
function permissionTables(body: SqlBody): Array<{ table: string; columns: string[] }> {
  const tables: Array<{ table: string; columns: string[] }> = [];
  const seen = new Set<string>();
  for (const table of Array.isArray(body.tables) ? body.tables : []) {
    if (typeof table !== "string" || seen.has(table)) continue;
    seen.add(table);
    const columns = body.columns?.[table];
    tables.push({ table, columns: Array.isArray(columns) ? columns.filter((column) => typeof column === "string") : [] });
  }
  return tables;
}

/** 行数上限：步骤声明的、平台上限与数据源上限取小。声明不是有效数字时用平台/数据源上限。 */
function maxRowsOf(declared: number, platformCap: number, datasourceCap?: number): number {
  const limit = Number.isFinite(declared) ? Math.floor(declared) : Number.isFinite(platformCap) ? platformCap : 0;
  return Math.max(0, Math.min(limit, capOf(platformCap, datasourceCap)));
}

/** 平台上限与数据源上限取小（数据源没给就按平台上限）。 */
function capOf(platformCap: number, datasourceCap?: number): number {
  if (datasourceCap !== undefined && Number.isFinite(datasourceCap) && datasourceCap > 0) {
    return Number.isFinite(platformCap) ? Math.min(platformCap, Math.floor(datasourceCap)) : Math.floor(datasourceCap);
  }
  return platformCap;
}

function tableOf(call: ToolCall, result: QueryResult, sql: string, body: SqlBody): Table {
  if (!isTable(result?.table)) {
    fail(call, {
      code: "TOOL",
      message: "查询端口返回的结果不是表格",
      hint: "检查查询端口的适配器：结果要转成含 columns 与 rows 两个数组的表格",
    });
  }
  const table = result.table;
  if (table.columns.length > 0) return table;
  // 有些适配器对 0 行结果只回 rows: []、没有列元数据：保住列结构，后面的 formula join 才能按列名工作（决策 D186）
  if (table.rows.length > 0) {
    const first = table.rows[0] ?? {};
    return { columns: Object.keys(first).map((name) => ({ name, type: "unknown" })), rows: table.rows };
  }
  const names = body.outputColumns !== undefined && body.outputColumns.length > 0 ? body.outputColumns : selectColumnNames(sql);
  return names.length === 0 ? table : { columns: names.map((name) => ({ name, type: "unknown" })), rows: [] };
}

/** 从 SQL 的最外层 SELECT 列表尽量读出输出列名（0 行结果且适配器没给列元数据时兜底用）。 */
export function selectColumnNames(sql: string): string[] {
  const text = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  const select = /\bselect\b/i.exec(text);
  if (select === null) return [];
  let i = (select.index ?? 0) + 6;
  const skipSpace = (): void => { while (i < text.length && /\s/.test(text[i] ?? "")) i += 1; };
  skipSpace();
  if (/^distinct\b/i.test(text.slice(i))) i += 8;
  const parts: string[] = [];
  let depth = 0;
  let start = i;
  let quote = "";
  for (; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote !== "") {
      if (ch === quote && text[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(") { depth += 1; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && ch === ",") { parts.push(text.slice(start, i)); start = i + 1; continue; }
    if (depth === 0 && /\bfrom\b/i.test(text.slice(i, i + 4)) && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
      parts.push(text.slice(start, i));
      break;
    }
  }
  if (parts.length === 0) parts.push(text.slice(start));
  const names: string[] = [];
  for (const part of parts) {
    let expr = part.trim();
    if (expr === "" || expr === "*" || /\.\*$/.test(expr)) continue;
    const asMatch = /\s+as\s+[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?\s*$/i.exec(expr);
    if (asMatch !== null) { names.push(asMatch[1] ?? ""); continue; }
    // 没有 AS：取末尾的标识符（列名或隐式别名）
    const tail = /(?:^|[\s.])([A-Za-z_][A-Za-z0-9_]*)[`"]?\s*$/.exec(expr);
    if (tail !== null && /^[A-Za-z_][A-Za-z0-9_]*$/.test(expr) === false) {
      // 表达式有别名形式 `expr alias`
      const simple = /^[`"]?([A-Za-z_][A-Za-z0-9_]*)[`"]?$/.test(expr);
      if (!simple) { names.push(tail[1] ?? ""); continue; }
    }
    if (/^[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?$/.test(expr) || /\.[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?$/.test(expr)) {
      const last = /([A-Za-z_][A-Za-z0-9_]*)[`"]?$/.exec(expr);
      if (last !== null) names.push(last[1] ?? "");
    }
  }
  return [...new Set(names.filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))];
}
