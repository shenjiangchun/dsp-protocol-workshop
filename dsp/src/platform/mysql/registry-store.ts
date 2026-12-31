/**
 * 注册表存储的 MySQL 实现。领域代码（Registry）不关心用的是内存还是它。
 *
 * - 服务表的主键就是服务 id；`putService` 是修订号条件写入（UPDATE … WHERE revision = ?），不符返回 false。
 * - 版本表的规则与内存实现一致：版本号只增、草稿可以被覆盖、激活过的版本内容不可变、同一时间只有一个生效版本。
 *   判断与写入都放在一个事务里，先锁住所属的服务行，同一个服务的写入因此串行，不会两个人同时激活。
 * - 编译计划里有函数，存不进库：记录全文按 JSON 存（不含计划），读出时按内容哈希重新编译；
 *   计划按内容哈希缓存在本进程里，同一个版本只编译一次。
 * - 多节点：别的节点改了记录，本节点最多隔 cacheTtlMs 才读到（默认 1 秒，与“各节点以一秒周期核对注册表版本号”一致）；
 *   本节点自己写过之后立刻读到新的。
 */
import type { Issue } from "../../core/errors.ts";
import { DspError } from "../../core/errors.ts";
import type { Plan } from "../../protocol/plan.ts";
import type { RegistryStore, ServiceRecord, VersionRecord, VersionState } from "../../registry/types.ts";
import { toMySqlTime } from "./ddl.ts";
import type { DspTables } from "./ddl.ts";
import { errnoOf } from "./pool.ts";
import type { Db, QueryResult } from "./pool.ts";

/** 读出记录时重新编译协议要的东西：与 Compiler.compile 同形。 */
export type PlanCompiler = (xml: string) => Promise<{ errors: Issue[]; plan?: Plan }> | { errors: Issue[]; plan?: Plan };

export interface MySqlRegistryStoreOptions {
  db: Db;
  tables: DspTables;
  compile: PlanCompiler;
  /** 读缓存的有效期（毫秒）。0 表示每次直读库。默认 1000。 */
  cacheTtlMs?: number;
  /** 编译计划缓存最多放多少个版本。默认 256。 */
  planCacheSize?: number;
  /** 建表时带不带小数秒，与 dspDdl 的 fractional 一致。默认带。 */
  fractional?: boolean;
  now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 1000;
const DEFAULT_PLAN_CACHE_SIZE = 256;
/** 读缓存条目的上限：到了就整体清空，实现简单，也不会越用越大。 */
const READ_CACHE_LIMIT = 512;
const ER_DUP_ENTRY = 1062;
const STATES: ReadonlySet<string> = new Set<VersionState>(["draft", "active", "retired"]);

const notFound = (message: string, hint?: string): DspError => new DspError({ code: "NOT_FOUND", message, hint });
const conflict = (message: string, hint?: string): DspError => new DspError({ code: "CONFLICT", message, hint });
const invalid = (message: string): DspError => new DspError({ code: "INPUT", message });
const broken = (message: string, cause: unknown): DspError => new DspError({
  code: "INTERNAL",
  message,
  hint: "记录被改坏了：从备份恢复，或者删掉这条记录重新保存",
  detail: { cause: cause instanceof Error ? cause.message : String(cause) },
});

function copyIssues(issues: Issue[]): Issue[] {
  return issues.map((issue) => ({ ...issue }));
}

function copyService(rec: ServiceRecord): ServiceRecord {
  return { ...rec, alias: { ...rec.alias } };
}

function copyVersion(rec: VersionRecord): VersionRecord {
  return {
    ...rec,
    issues: copyIssues(rec.issues),
    warnings: rec.warnings === undefined ? undefined : copyIssues(rec.warnings),
    review: rec.review === undefined ? undefined : { ...rec.review },
    pending: rec.pending === undefined ? undefined : { ...rec.pending },
  };
}

function assertService(rec: ServiceRecord): void {
  if (typeof rec.id !== "string" || rec.id === "") throw invalid("服务记录缺少标识");
  if (rec.id.length > 128) throw invalid(`服务标识不能超过 128 个字符：${rec.id}`);
  if (!Number.isInteger(rec.revision) || rec.revision < 0) throw invalid(`服务「${rec.id}」的修订号必须是非负整数`);
}

function assertVersion(rec: VersionRecord): void {
  if (typeof rec.serviceId !== "string" || rec.serviceId === "") throw invalid("版本记录缺少服务标识");
  if (rec.serviceId.length > 128) throw invalid(`服务标识不能超过 128 个字符：${rec.serviceId}`);
  if (!Number.isInteger(rec.version) || rec.version < 1) throw invalid(`版本号必须是正整数，收到 ${String(rec.version)}`);
  if (!STATES.has(rec.state)) throw invalid(`版本状态只能是 draft、active、retired，收到 ${String(rec.state)}`);
}

/** 激活过的版本只允许改 state、review、pending，其余字段都算内容。编译计划按内容重新生成，不参与比较。 */
function sameContent(a: VersionRecord, b: VersionRecord): boolean {
  return (
    a.xml === b.xml &&
    a.contentHash === b.contentHash &&
    a.createdBy === b.createdBy &&
    a.createdAt === b.createdAt &&
    a.activatable === b.activatable &&
    JSON.stringify(a.issues) === JSON.stringify(b.issues) &&
    JSON.stringify(a.warnings ?? []) === JSON.stringify(b.warnings ?? [])
  );
}

function timeOf(iso: string, what: string, fractional: boolean): string {
  const text = toMySqlTime(iso, fractional);
  if (text === undefined) throw invalid(`记录的${what}不是合法的时间：${iso}`);
  return text;
}

function parseJson(text: unknown, message: string): unknown {
  try {
    return JSON.parse(String(text));
  } catch (cause) {
    throw broken(message, cause);
  }
}

function rowToService(row: Record<string, unknown>): ServiceRecord {
  const parsed = parseJson(row.record_json, `服务「${String(row.id)}」的记录不是合法的 JSON`) as Partial<ServiceRecord>;
  if (typeof parsed.id !== "string") throw broken(`服务「${String(row.id)}」的记录缺少标识`, null);
  return copyService({ name: "", ownerId: "", enabled: false, alias: {}, createdAt: "", updatedAt: "", ...parsed, id: parsed.id, revision: Number(row.revision) });
}

/** 行里的记录全文还原成版本记录（不含计划）。库里存的状态与版本号为准。 */
function rowToVersion(row: Record<string, unknown>): VersionRecord {
  const { plan: _plan, ...parsed } = parseJson(row.record_json, `版本 ${String(row.service_id)} v${String(row.version)} 的记录不是合法的 JSON`) as Partial<VersionRecord>;
  void _plan;
  return copyVersion({ issues: [], ...parsed, serviceId: String(row.service_id), version: Number(row.version), state: row.state as VersionState } as VersionRecord);
}

const SERVICE_COLUMNS = "id, revision, record_json";
const VERSION_COLUMNS = "service_id, version, state, record_json";

export function createMySqlRegistryStore(options: MySqlRegistryStoreOptions): RegistryStore {
  const { db, tables, compile } = options;
  const fractional = options.fractional !== false;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const planCacheSize = options.planCacheSize ?? DEFAULT_PLAN_CACHE_SIZE;
  const now = options.now ?? ((): number => Date.now());
  const plans = new Map<string, Plan | undefined>();
  const reads = new Map<string, { at: number; value: unknown }>();

  function invalidate(): void {
    reads.clear();
  }

  /** 在事务里就直读写事务的连接：读得到本事务刚写的，写也跟着提交或回滚。 */
  function runner(): (sql: string, params?: unknown[]) => Promise<QueryResult> {
    return db.current() ?? db.query;
  }

  /** 事务外按键缓存一小段时间；读缓存关掉时每次直读库。 */
  async function cached<T>(key: string, loader: (run: (sql: string, params?: unknown[]) => Promise<QueryResult>) => Promise<T>): Promise<T> {
    const run = runner();
    if (db.current() !== undefined || cacheTtlMs <= 0) return loader(run);
    const hit = reads.get(key);
    const at = now();
    if (hit !== undefined && at - hit.at < cacheTtlMs) return hit.value as T;
    const value = await loader(run);
    if (reads.size >= READ_CACHE_LIMIT) invalidate();
    reads.set(key, { at, value });
    return value;
  }

  /** 读出记录时重新编译。同一个内容哈希只编译一次；编译不出来的记成 undefined。 */
  async function withPlan(record: VersionRecord): Promise<VersionRecord> {
    if (record.plan === undefined && !plans.has(record.contentHash)) {
      const compiled = await compile(record.xml);
      plans.set(record.contentHash, compiled.errors.length === 0 ? compiled.plan : undefined);
      if (plans.size > planCacheSize) {
        const oldest = plans.keys().next().value;
        if (oldest !== undefined) plans.delete(oldest);
      }
    }
    return { ...record, plan: plans.get(record.contentHash) ?? record.plan };
  }

  async function getVersionRow(run: (sql: string, params?: unknown[]) => Promise<QueryResult>, serviceId: string, version: number): Promise<VersionRecord | undefined> {
    const row = (await run(`SELECT ${VERSION_COLUMNS} FROM ${tables.version} WHERE service_id = ? AND version = ?`, [serviceId, version])).rows[0];
    return row === undefined ? undefined : withPlan(rowToVersion(row));
  }

  return {
    transaction: (fn) => db.transaction(fn),

    async getService(id) {
      return cached(`service:${id}`, async (run) => {
        const row = (await run(`SELECT ${SERVICE_COLUMNS} FROM ${tables.service} WHERE id = ?`, [id])).rows[0];
        return row === undefined ? undefined : rowToService(row);
      });
    },

    async listServices() {
      return cached("services", async (run) => (await run(`SELECT ${SERVICE_COLUMNS} FROM ${tables.service} ORDER BY id`)).rows.map(rowToService));
    },

    async putService(rec, expectedRevision) {
      assertService(rec);
      if (rec.revision !== expectedRevision) {
        throw conflict(`记录的修订号 ${rec.revision} 与条件写入的期望修订号 ${expectedRevision} 不一致`, "用读出来的那条记录改完再写回");
      }
      const json = JSON.stringify({ ...rec, revision: expectedRevision + 1 });
      const updatedAt = timeOf(rec.updatedAt, "更新时间", fractional);
      const run = runner();
      if (expectedRevision === 0) {
        try {
          await run(
            `INSERT INTO ${tables.service} (id, name, revision, enabled, active_version, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [rec.id, rec.name, expectedRevision + 1, rec.enabled ? 1 : 0, rec.activeVersion ?? null, json, timeOf(rec.createdAt, "创建时间", fractional), updatedAt],
          );
        } catch (err) {
          // 已经有这个服务：与内存实现一样返回 false，不抛错
          if (errnoOf(err) === ER_DUP_ENTRY) return false;
          throw err;
        }
        invalidate();
        return true;
      }
      const result = await run(
        `UPDATE ${tables.service} SET name = ?, enabled = ?, active_version = ?, revision = revision + 1, record_json = ?, updated_at = ? WHERE id = ? AND revision = ?`,
        [rec.name, rec.enabled ? 1 : 0, rec.activeVersion ?? null, json, updatedAt, rec.id, expectedRevision],
      );
      if (result.affectedRows !== 1) return false;
      invalidate();
      return true;
    },

    async getVersion(serviceId, version) {
      return cached(`version:${serviceId}@${version}`, (run) => getVersionRow(run, serviceId, version));
    },

    async listVersions(serviceId) {
      return cached(`versions:${serviceId}`, async (run) => {
        const rows = (await run(`SELECT ${VERSION_COLUMNS} FROM ${tables.version} WHERE service_id = ? ORDER BY version`, [serviceId])).rows;
        const out: VersionRecord[] = [];
        for (const row of rows) out.push(await withPlan(rowToVersion(row)));
        return out;
      });
    },

    async deleteService(id) {
      await db.transaction(async (tx) => {
        await tx(`DELETE FROM ${tables.version} WHERE service_id = ?`, [id]);
        await tx(`DELETE FROM ${tables.service} WHERE id = ?`, [id]);
      });
      invalidate();
    },

    async deleteVersion(serviceId, version) {
      await db.transaction(async (tx) => {
        await tx(`DELETE FROM ${tables.version} WHERE service_id = ? AND version = ?`, [serviceId, version]);
      });
      invalidate();
    },

    async putVersion(rec) {
      assertVersion(rec);
      const { plan: _plan, ...record } = rec;
      void _plan;
      const json = JSON.stringify(record);
      const updatedAt = timeOf(new Date(now()).toISOString(), "更新时间", fractional);
      await db.transaction(async (tx) => {
        // 先锁服务行：同一个服务的版本写入因此串行
        if ((await tx(`SELECT revision FROM ${tables.service} WHERE id = ? FOR UPDATE`, [rec.serviceId])).rows.length === 0) {
          throw notFound(`服务「${rec.serviceId}」不存在，不能写入版本`, "先创建服务记录");
        }
        const found = (await tx(`SELECT ${VERSION_COLUMNS} FROM ${tables.version} WHERE service_id = ? AND version = ? FOR UPDATE`, [rec.serviceId, rec.version])).rows[0];
        if (found === undefined) {
          const max = Number((await tx(`SELECT MAX(version) AS max_version FROM ${tables.version} WHERE service_id = ?`, [rec.serviceId])).rows[0]?.max_version ?? 0);
          if (rec.version <= max) throw conflict(`版本号只能递增：已有版本 ${max}，不能写入 ${rec.version}`, "用更大的版本号");
          if (rec.state !== "draft") throw conflict(`新写入的版本 ${rec.version} 必须是草稿`);
          await tx(
            `INSERT INTO ${tables.version} (service_id, version, state, activatable, content_hash, record_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [rec.serviceId, rec.version, rec.state, rec.activatable ? 1 : 0, rec.contentHash, json, timeOf(rec.createdAt, "创建时间", fractional), updatedAt],
          );
          return;
        }
        const existing = rowToVersion(found);
        if (existing.state === "draft") {
          if (rec.state === "retired") throw conflict(`版本 ${rec.version} 从未激活过，不能直接标为 retired`);
        } else {
          if (rec.state === "draft") throw conflict(`版本 ${rec.version} 已激活过，不能改回草稿`);
          if (!sameContent(existing, rec)) throw conflict(`版本 ${rec.version} 已激活过，内容不可变`, "把改动保存成新版本");
        }
        if (rec.state === "active") {
          const others = await tx(`SELECT version FROM ${tables.version} WHERE service_id = ? AND state = 'active' AND version <> ? LIMIT 1 FOR UPDATE`, [rec.serviceId, rec.version]);
          if (others.rows.length > 0) {
            throw conflict(`服务「${rec.serviceId}」已有生效版本 ${String(others.rows[0]?.version)}，同一时间只能有一个生效版本`, "先把原生效版本标为 retired");
          }
        }
        await tx(`UPDATE ${tables.version} SET state = ?, activatable = ?, content_hash = ?, record_json = ?, updated_at = ? WHERE service_id = ? AND version = ?`, [
          rec.state, rec.activatable ? 1 : 0, rec.contentHash, json, updatedAt, rec.serviceId, rec.version,
        ]);
      });
      invalidate();
    },
  };
}
