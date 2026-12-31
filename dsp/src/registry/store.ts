/**
 * 注册表存储的内存实现。本机开发与测试用；生产换成 MySQL 实现，领域代码不变。
 *
 * 并发：所有读写排成一条队列串行执行。事务用“写时复制”保证原子性：进入事务时复制两张表，
 * 事务里的写入落在副本上，抛错就把旧的表换回来。记录在写入与读出时都做浅复制，
 * 调用方拿到的对象与存储里的对象不共用引用（编译计划含函数，按约定视为不可变，按引用保存）。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { DspError } from "../core/errors.ts";
import type { Issue } from "../core/errors.ts";
import type { RegistryStore, ServiceRecord, VersionRecord, VersionState } from "./types.ts";

interface TxScope {
  active: boolean;
}

const STATES: ReadonlySet<string> = new Set<VersionState>(["draft", "active", "retired"]);

const notFound = (message: string, hint?: string): DspError => new DspError({ code: "NOT_FOUND", message, hint });
const conflict = (message: string, hint?: string): DspError => new DspError({ code: "CONFLICT", message, hint });
const invalid = (message: string): DspError => new DspError({ code: "INPUT", message });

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
  if (!Number.isInteger(rec.revision) || rec.revision < 0) throw invalid(`服务「${rec.id}」的修订号必须是非负整数`);
}

function assertVersion(rec: VersionRecord): void {
  if (typeof rec.serviceId !== "string" || rec.serviceId === "") throw invalid("版本记录缺少服务标识");
  if (!Number.isInteger(rec.version) || rec.version < 1) throw invalid(`版本号必须是正整数，收到 ${String(rec.version)}`);
  if (!STATES.has(rec.state)) throw invalid(`版本状态只能是 draft、active、retired，收到 ${String(rec.state)}`);
}

function maxVersion(byVersion: Map<number, VersionRecord>): number {
  let max = 0;
  for (const number of byVersion.keys()) if (number > max) max = number;
  return max;
}

/** 激活过的版本只允许改 state、review、pending，其余字段都算内容。 */
function sameContent(a: VersionRecord, b: VersionRecord): boolean {
  return (
    a.xml === b.xml &&
    a.contentHash === b.contentHash &&
    a.plan === b.plan &&
    a.createdBy === b.createdBy &&
    a.createdAt === b.createdAt &&
    a.activatable === b.activatable &&
    JSON.stringify(a.issues) === JSON.stringify(b.issues) &&
    JSON.stringify(a.warnings ?? []) === JSON.stringify(b.warnings ?? [])
  );
}

export function createMemoryRegistryStore(): RegistryStore {
  const scope = new AsyncLocalStorage<TxScope>();
  let services = new Map<string, ServiceRecord>();
  let versions = new Map<string, Map<number, VersionRecord>>();
  let tail: Promise<unknown> = Promise.resolve();

  function transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (scope.getStore()?.active) return fn();
    const run = tail.then(async () => {
      const before = { services, versions };
      services = new Map(services);
      versions = new Map([...versions].map(([id, byVersion]) => [id, new Map(byVersion)]));
      try {
        return await scope.run({ active: true }, fn);
      } catch (err) {
        services = before.services;
        versions = before.versions;
        throw err;
      }
    });
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    transaction,

    async getService(id) {
      return transaction(async () => {
        const rec = services.get(id);
        return rec === undefined ? undefined : copyService(rec);
      });
    },

    async putService(rec, expectedRevision) {
      assertService(rec);
      return transaction(async () => {
        const existing = services.get(rec.id);
        if (existing === undefined ? expectedRevision !== 0 : existing.revision !== expectedRevision) return false;
        if (rec.revision !== expectedRevision) {
          throw conflict(`记录的修订号 ${rec.revision} 与条件写入的期望修订号 ${expectedRevision} 不一致`, "用读出来的那条记录改完再写回");
        }
        services.set(rec.id, { ...copyService(rec), revision: expectedRevision + 1 });
        return true;
      });
    },

    async listServices() {
      return transaction(async () => [...services.values()].map(copyService));
    },

    async getVersion(serviceId, version) {
      return transaction(async () => {
        const rec = versions.get(serviceId)?.get(version);
        return rec === undefined ? undefined : copyVersion(rec);
      });
    },

    async listVersions(serviceId) {
      return transaction(async () => [...(versions.get(serviceId)?.values() ?? [])].map(copyVersion).sort((a, b) => a.version - b.version));
    },

    async deleteService(id) {
      await transaction(async () => {
        services.delete(id);
        versions.delete(id);
      });
    },

    async deleteVersion(serviceId, version) {
      await transaction(async () => {
        const byVersion = versions.get(serviceId);
        if (byVersion === undefined) return;
        byVersion.delete(version);
      });
    },

    async putVersion(rec) {
      assertVersion(rec);
      await transaction(async () => {
        if (!services.has(rec.serviceId)) {
          throw notFound(`服务「${rec.serviceId}」不存在，不能写入版本`, "先创建服务记录");
        }
        let byVersion = versions.get(rec.serviceId);
        if (byVersion === undefined) {
          byVersion = new Map();
          versions.set(rec.serviceId, byVersion);
        }
        const existing = byVersion.get(rec.version);
        if (existing === undefined) {
          const max = maxVersion(byVersion);
          if (rec.version <= max) throw conflict(`版本号只能递增：已有版本 ${max}，不能写入 ${rec.version}`, "用更大的版本号");
          if (rec.state !== "draft") throw conflict(`新写入的版本 ${rec.version} 必须是草稿`);
          byVersion.set(rec.version, copyVersion(rec));
          return;
        }
        if (existing.state === "draft") {
          if (rec.state === "retired") throw conflict(`版本 ${rec.version} 从未激活过，不能直接标为 retired`);
        } else {
          if (rec.state === "draft") throw conflict(`版本 ${rec.version} 已激活过，不能改回草稿`);
          if (!sameContent(existing, rec)) {
            throw conflict(`版本 ${rec.version} 已激活过，内容不可变`, "把改动保存成新版本");
          }
        }
        if (rec.state === "active") {
          for (const [number, other] of byVersion) {
            if (number !== rec.version && other.state === "active") {
              throw conflict(`服务「${rec.serviceId}」已有生效版本 ${number}，同一时间只能有一个生效版本`, "先把原生效版本标为 retired");
            }
          }
        }
        byVersion.set(rec.version, copyVersion(rec));
      });
    },
  };
}
