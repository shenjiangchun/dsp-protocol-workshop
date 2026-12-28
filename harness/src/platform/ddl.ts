// 账本的建表语句与建表：语句来自 migrations/keel_command_store.sql（平台建表流程用的那一份），这里只做两件事——
// 把环境后缀换掉，以及给老版本 MySQL 做几处类型降级。接进平台时要么走平台的建表流程执行迁移文件，
// 要么启动时经 ensureKeelTables 建一次（IF NOT EXISTS，可重复执行）；两条路建出来的表一样。
import { readFileSync } from "node:fs";
import { keelTables } from "./mysql-command-store.ts";
import type { KeelTables } from "./mysql-command-store.ts";

/** 建表要的最小接口：query(sql) 回 { rows }（dsp 的 platform/mysql/pool.ts 的 Db 就是这个形状）。 */
export interface DdlExecutor {
  query(sql: string, params?: unknown[]): Promise<{ rows?: ReadonlyArray<Record<string, unknown>> }>;
}

export interface KeelDdlOptions {
  /**
   * 老版本 MySQL（低于 5.6：没有 JSON 类型、DATETIME 不能带小数秒）的降级写法：
   * JSON → LONGTEXT、DATETIME(3) 及其默认值 → DATETIME、utf8mb4 → utf8、幂等键的索引列收到 191 字符以内。
   * 平台的库按迁移文件原样建表；这一档只给本机自测与老库用。
   */
  legacy?: boolean;
}

/** 按语句拆开：去掉注释行，再按分号换行切。 */
function statements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(/;\s*(?:\r?\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** 数据库版本要不要用降级写法：低于 5.6 的 MySQL 要；MariaDB 与 8.0 不要。 */
export function needsLegacyDdl(version: string): boolean {
  const text = version.toLowerCase();
  if (text.includes("mariadb")) return false;
  const match = text.match(/(\d+)\.(\d+)/);
  if (match === null) return false;
  return Number(match[1]) < 5 || (Number(match[1]) === 5 && Number(match[2]) < 6);
}

/** 迁移文件原文：建表语句的唯一来源。 */
export function migrationSql(): string {
  return readFileSync(new URL("../../migrations/keel_command_store.sql", import.meta.url), "utf8");
}

/** 建表语句：迁移文件里的 _prod 名换成给定后缀对应的表名（没有表名就按 keelTables(suffix)）。 */
export function keelDdl(suffix = "", options: KeelDdlOptions = {}, tables: KeelTables = keelTables(suffix)): string[] {
  let sql = migrationSql().replaceAll("data_agent_keel_commands_prod", tables.commands)
    .replaceAll("data_agent_keel_events_prod", tables.events)
    .replaceAll("data_agent_keel_cursors_prod", tables.cursors);
  if (options.legacy === true) {
    sql = sql
      .replace(/\bJSON\b/g, "LONGTEXT")
      .replace(/DATETIME\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP\(3\) ON UPDATE CURRENT_TIMESTAMP\(3\)/g, "DATETIME")
      .replace(/DATETIME\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP\(3\)/g, "DATETIME")
      .replaceAll("DEFAULT CHARSET=utf8mb4", "DEFAULT CHARSET=utf8")
      .replace("idempotency_key VARCHAR(256)", "idempotency_key VARCHAR(191)");
  }
  return statements(sql);
}

/** 建表（IF NOT EXISTS，可重复执行）。没说要不要降级就先问数据库版本（SELECT VERSION()）。 */
export async function ensureKeelTables(db: DdlExecutor, suffix = "", options: KeelDdlOptions = {}): Promise<void> {
  let resolved: KeelDdlOptions = options;
  if (options.legacy === undefined) {
    const version = String((await db.query("SELECT VERSION() AS v")).rows?.[0]?.v ?? "");
    resolved = { legacy: version === "" ? false : needsLegacyDdl(version) };
  }
  for (const statement of keelDdl(suffix, resolved)) await db.query(statement);
}
