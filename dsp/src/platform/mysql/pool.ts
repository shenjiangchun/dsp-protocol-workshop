/**
 * MySQL 连接池的薄封装。
 *
 * - mysql2 只在真正连库时才动态加载：运行期包本身仍然零依赖，不配数据库就不需要它（本机演示用内存存储）。
 * - 事务用连接级的 beginTransaction / commit / rollback，与平台的 withMysqlTransaction 同一种做法；
 *   事务里的嵌套调用沿用同一个连接，由 AsyncLocalStorage 传下去。
 * - 驱动的错误一律包成 DspError（INTERNAL）：原文放在 detail 里，不把驱动的原始异常直接抛给页面。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Pool, PoolConnection } from "mysql2/promise";
import { DspError } from "../../core/errors.ts";

export interface QueryResult {
  rows: Record<string, unknown>[];
  affectedRows: number;
}

/** 执行一条语句。事务里拿到的是绑定到同一个连接的版本。 */
export type QueryRunner = (sql: string, params?: unknown[]) => Promise<QueryResult>;

export interface Db {
  /** 在连接池上执行一条语句，自动提交。在事务里时要改用 current() 给的执行器。 */
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  /** 在一个事务里跑：成功提交，抛错回滚。已经在事务里时直接沿用。 */
  transaction<T>(fn: (tx: QueryRunner) => Promise<T>): Promise<T>;
  /** 当前是否在事务里：在的话返回绑定到事务连接的执行器，读写都要用它，才能读到本事务刚写的、也能跟着回滚。 */
  current(): QueryRunner | undefined;
  /** 底层的 mysql2 连接池：接第三方的存储实现时交给它（例如内核的命令账本）。没有连库时没有。 */
  readonly rawPool?: Pool;
  close(): Promise<void>;
}

export interface DbOptions {
  connectionLimit?: number;
}

const scope = new AsyncLocalStorage<QueryRunner>();

/** 驱动错误里的编号：MySQL 的 ER_DUP_ENTRY 是 1062，判断“已存在”要用它。 */
export function errnoOf(err: unknown): number | undefined {
  if (!(err instanceof DspError) || err.detail === undefined || typeof err.detail !== "object" || Array.isArray(err.detail)) return undefined;
  const errno = (err.detail as { errno?: unknown }).errno;
  return typeof errno === "number" ? errno : undefined;
}

function wrap(err: unknown): DspError {
  if (err instanceof DspError) return err;
  const source = err as { message?: string; errno?: number; code?: string };
  return new DspError({
    code: "INTERNAL",
    message: `存储读写失败：${source?.message ?? String(err)}`,
    hint: "确认数据库可用、表已建好之后重试",
    detail: { errno: typeof source?.errno === "number" ? source.errno : null, code: source?.code ?? null },
  });
}

async function run(target: Pool | PoolConnection, sql: string, params?: unknown[]): Promise<QueryResult> {
  try {
    const [result] = (await target.query(sql, params)) as [unknown, unknown];
    if (Array.isArray(result)) return { rows: result as Record<string, unknown>[], affectedRows: result.length };
    const header = result as { affectedRows?: number } | undefined;
    return { rows: [], affectedRows: header?.affectedRows ?? 0 };
  } catch (err) {
    throw wrap(err);
  }
}

/** 打开连接池并试连一次：连不上在这里就报明确的错，不留到第一次读写。 */
export async function openDb(url: string, options: DbOptions = {}): Promise<Db> {
  let mysql;
  try {
    mysql = await import("mysql2/promise");
  } catch (err) {
    throw new DspError({
      code: "INTERNAL",
      message: "连 MySQL 需要 mysql2 包，当前没有安装",
      hint: "在本包里执行 npm install（mysql2 是开发依赖），或者不配数据库、改用内存存储",
      detail: { cause: err instanceof Error ? err.message : String(err) },
    });
  }
  const pool: Pool = mysql.createPool({
    uri: url,
    waitForConnections: true,
    connectionLimit: options.connectionLimit ?? 10,
    // 时间一律以文本列与毫秒数存取，不让驱动做时区换算
    dateStrings: true,
    multipleStatements: false,
  });
  try {
    await run(pool, "SELECT 1");
  } catch (err) {
    await pool.end().catch(() => undefined);
    throw err;
  }

  const direct: QueryRunner = (sql, params) => run(pool, sql, params);

  const db: Db = {
    query: direct,
    current: () => scope.getStore(),
    rawPool: pool,
    async transaction<T>(fn: (tx: QueryRunner) => Promise<T>): Promise<T> {
      const outer = scope.getStore();
      if (outer !== undefined) return fn(outer);
      let conn: PoolConnection;
      try {
        conn = await pool.getConnection();
      } catch (err) {
        throw wrap(err);
      }
      const tx: QueryRunner = (sql, params) => run(conn, sql, params);
      try {
        try {
          await conn.beginTransaction();
        } catch (err) {
          throw wrap(err);
        }
        let value: T;
        try {
          value = await scope.run(tx, () => fn(tx));
        } catch (err) {
          await conn.rollback().catch(() => undefined);
          throw wrap(err);
        }
        try {
          await conn.commit();
        } catch (err) {
          await conn.rollback().catch(() => undefined);
          throw wrap(err);
        }
        return value;
      } finally {
        conn.release();
      }
    },
    async close() {
      await pool.end().catch(() => undefined);
    },
  };
  return db;
}
