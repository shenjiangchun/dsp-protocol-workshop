/**
 * 对话内核（Keel）命令账本的库：地址、表名后缀、连接与建表都由对接层管。协议平台的表按 DEPLOY_ENV 带后缀，
 * 账本的三张表跟着同一个后缀，内外两套表永远落在同一个环境里。
 *
 * 这里不引用内核包（dsp 对内核只有动态加载）：装配层拿到连接后交给内核的 MySqlCommandStore，建表语句也用内核自己的
 * （harness 的 ensureKeelTables，语句来自它的迁移文件；老版本 MySQL 自动降级）。
 */
import { tableSuffix } from "./mysql/ddl.ts";
import { openDb } from "./mysql/pool.ts";

/** 一条语句的执行结果：只要行。给内核的建表用（它要读数据库版本）。 */
export interface LedgerRows {
  rows?: ReadonlyArray<Record<string, unknown>>;
}

/** 打开后的账本连接。 */
export interface LedgerConnection {
  /** 内核存储要的连接池（mysql2 的 Pool）。 */
  readonly pool: unknown;
  /** 在连接池上执行一条语句。 */
  query(sql: string): Promise<LedgerRows>;
  /** 断开连接。 */
  close(): Promise<void>;
}

export interface KernelLedger {
  /** 表名后缀：_prod / _uat / _dev。内核按它拼表名（keelTables(suffix)）。 */
  readonly suffix: string;
  /** 库地址。只给启动说明与排错用，不要打进日志。 */
  readonly url: string;
  /** 打开连接：连不上时在这里就报错。 */
  open(): Promise<LedgerConnection>;
}

export interface KernelLedgerOptions {
  url: string;
  /** 读 DEPLOY_ENV 用；不给按开发环境。 */
  env?: NodeJS.ProcessEnv;
  /** 直接给后缀（测试里隔离表名用），给了就不看 DEPLOY_ENV。 */
  suffix?: string;
  /** 账本的连接数：一个控制台进程用不了几个，默认 4。 */
  connectionLimit?: number;
}

export function createKernelLedger(options: KernelLedgerOptions): KernelLedger {
  const suffix = options.suffix ?? tableSuffix(options.env ?? {});
  return {
    suffix,
    url: options.url,
    async open() {
      const db = await openDb(options.url, { connectionLimit: options.connectionLimit ?? 4 });
      if (db.rawPool === undefined) {
        await db.close();
        throw new Error("连上了库却没有拿到连接池：内核账本需要 mysql2 的连接池");
      }
      return {
        pool: db.rawPool,
        async query(sql) {
          return { rows: (await db.query(sql)).rows };
        },
        close: () => db.close(),
      };
    },
  };
}
