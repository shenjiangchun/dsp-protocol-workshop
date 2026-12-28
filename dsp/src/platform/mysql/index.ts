/**
 * 把运行期接到 MySQL 上：建表（IF NOT EXISTS，可重复执行）、注册表存储、调用记录与审计的存储、定时触发的租约。
 *
 * 什么时候用：设了 DSP_MYSQL_URL 才连（接入方或本机验证时给）；没设就走内存存储。接入平台时由适配器在装配处调用这里，
 * 领域代码不认识 MySQL。建表语句也可以单独拿出来交给平台的建表流程：dspDdl(tables)。
 */
import type { MonitorStore } from "../../monitor/types.ts";
import type { JobStore, ScheduleLease } from "../ports.ts";
import type { RegistryStore } from "../../registry/types.ts";
import { dspDdl, dspTableNames, tableSuffix } from "./ddl.ts";
import { createMySqlScheduleLease } from "./lease-store.ts";
import { createMySqlJobStore } from "./job-store.ts";
import type { DspTables } from "./ddl.ts";
import { createMySqlMonitorStore } from "./monitor-store.ts";
import { openDb } from "./pool.ts";
import type { Db } from "./pool.ts";
import { createMySqlRegistryStore } from "./registry-store.ts";
import type { PlanCompiler } from "./registry-store.ts";

export interface MySqlStoresOptions {
  /** mysql://user:pass@host:port/db。不要写进代码或日志。 */
  url: string;
  /** 读出版本记录时重新编译协议。 */
  compile: PlanCompiler;
  /** 表名后缀，默认按 DEPLOY_ENV 推（prod / uat / 其它按开发）。 */
  suffix?: string;
  env?: NodeJS.ProcessEnv;
  /** 时间列带不带小数秒。默认按数据库版本判断：低于 5.6 的 MySQL 不带。 */
  fractional?: boolean;
  /** 注册表读缓存的有效期（毫秒），默认 1000；0 表示每次直读库。 */
  cacheTtlMs?: number;
  connectionLimit?: number;
  now?: () => number;
}

export interface MySqlStores {
  db: Db;
  tables: DspTables;
  registryStore: RegistryStore;
  monitorStore: MonitorStore;
  /** 定时触发的租约：多节点时交给调度器（cron-scheduler）。 */
  scheduleLease: ScheduleLease;
  /** 异步任务（Prefer: respond-async），跨重启。 */
  jobStore: JobStore;
  /** 数据库版本，例如 5.5.62。 */
  version: string;
  close(): Promise<void>;
}

/** 版本号 → 时间列能不能带小数秒：MySQL 5.6 起支持 DATETIME(3)；MariaDB 与 8.0 都支持。 */
export function supportsFractionalSeconds(version: string): boolean {
  const text = version.toLowerCase();
  if (text.includes("mariadb")) return true;
  const match = text.match(/(\d+)\.(\d+)/);
  if (match === null) return true;
  return Number(match[1]) > 5 || (Number(match[1]) === 5 && Number(match[2]) >= 6);
}

export async function createMySqlStores(options: MySqlStoresOptions): Promise<MySqlStores> {
  const db = await openDb(options.url, { connectionLimit: options.connectionLimit });
  let version = "";
  let fractional = options.fractional;
  try {
    version = String((await db.query("SELECT VERSION() AS v")).rows[0]?.v ?? "");
    if (fractional === undefined) fractional = supportsFractionalSeconds(version);
    const tables = dspTableNames(options.suffix ?? tableSuffix(options.env));
    for (const statement of dspDdl(tables, { fractional })) await db.query(statement);
    const registryStore = createMySqlRegistryStore({ db, tables, compile: options.compile, cacheTtlMs: options.cacheTtlMs, fractional, now: options.now });
    const monitorStore = createMySqlMonitorStore({ db, tables, fractional, now: options.now });
    const scheduleLease = createMySqlScheduleLease({ db, table: tables.lease, now: options.now });
    const jobStore = createMySqlJobStore({ db, table: tables.job });
    return { db, tables, registryStore, monitorStore, scheduleLease, jobStore, version, close: () => db.close() };
  } catch (err) {
    await db.close();
    throw err;
  }
}

export { dspDdl, dspTableNames, tableSuffix };
export type { DspTables, PlanCompiler };
