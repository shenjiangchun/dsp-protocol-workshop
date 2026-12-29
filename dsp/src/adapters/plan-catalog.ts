/**
 * 协议计划的快照，给协议嵌套调用（protocol 步骤）用。
 *
 * 引擎取被调协议的 lookupProtocol 是同步的，注册表的读取是异步的，所以每次顶层运行前先取好一份快照。
 * 版本列表按服务的修订号缓存：注册表每写一次服务记录修订号加一，修订号没变就不再读它的版本。
 * 解析口径与注册表一致：只有激活过的版本可以被调用；被禁用的服务抛 CONFLICT（依赖已禁用）。
 */
import { DspError } from "../core/errors.ts";
import type { Plan } from "../protocol/plan.ts";
import type { Registry } from "../registry/registry.ts";
import type { ServiceRecord } from "../registry/types.ts";

/** 被调协议的定位：id 加版本号或别名；都不给就是当前生效版本。 */
export interface ProtocolRef {
  id: string;
  version?: number;
  alias?: string;
}

interface CachedVersions {
  revision: number;
  /** 版本号 → 编译计划。只含激活过的版本。 */
  plans: Map<number, Plan>;
}

export interface PlanCatalog {
  /** 重新读一遍服务与版本。每次顶层运行前调用。 */
  refresh(): Promise<void>;
  /** 引擎的 lookupProtocol：取不到返回 undefined；被禁用的服务抛 CONFLICT。 */
  lookup(ref: ProtocolRef): Plan | undefined;
  /** 候选覆盖（决策 D173）：依赖预跑期间，跟随生效版本的引用解析到这个候选。 */
  setCandidate(serviceId: string, plan: Plan, version: number): void;
  clearCandidate(serviceId: string): void;
}

export function createPlanCatalog(registry: Pick<Registry, "listServices" | "listVersions">): PlanCatalog {
  const cache = new Map<string, CachedVersions>();
  let services: ServiceRecord[] = [];
  let plans: ReadonlyMap<string, Plan> = new Map();
  const candidates = new Map<string, { plan: Plan; version: number }>();

  const key = (serviceId: string, version: number): string => `${serviceId}@${version}`;

  async function refresh(): Promise<void> {
    services = await registry.listServices();
    const merged = new Map<string, Plan>();
    for (const service of services) {
      let entry = cache.get(service.id);
      if (entry === undefined || entry.revision !== service.revision) {
        const versions = await registry.listVersions(service.id);
        const plansOf = new Map<number, Plan>();
        for (const version of versions) {
          if (version.state !== "draft" && version.plan !== undefined) plansOf.set(version.version, version.plan);
        }
        entry = { revision: service.revision, plans: plansOf };
        cache.set(service.id, entry);
      }
      for (const [version, plan] of entry.plans) merged.set(key(service.id, version), plan);
    }
    plans = merged;
  }

  /** 版本号：固定版本优先，其次别名（stable 始终是当前生效版本），最后是当前生效版本。 */
  function versionOf(service: ServiceRecord, ref: ProtocolRef): number | undefined {
    if (ref.version !== undefined) return ref.version;
    if (ref.alias !== undefined && ref.alias !== "stable") return service.alias[ref.alias];
    return service.activeVersion;
  }

  function lookup(ref: ProtocolRef): Plan | undefined {
    const service = services.find((item) => item.id === ref.id);
    if (service === undefined) return undefined;
    if (!service.enabled) {
      throw new DspError({
        code: "CONFLICT",
        message: `依赖已禁用：服务「${service.id}」已被禁用`,
        hint: "由服务负责人启用后再调用",
      });
    }
    // 候选覆盖（决策 D173）：只对「跟随生效版本」的引用生效（没给版本号、别名是 stable 或没给）；固定版本与固定别名不受影响。
    const followsActive = ref.version === undefined && (ref.alias === undefined || ref.alias === "stable");
    const candidate = followsActive ? candidates.get(service.id) : undefined;
    if (candidate !== undefined) return { ...candidate.plan, version: candidate.version };
    const version = versionOf(service, ref);
    const plan = version === undefined ? undefined : plans.get(key(service.id, version));
    // 带上版本号：嵌套调用的调用记录要写被调的是哪一版。
    return plan === undefined ? undefined : { ...plan, version };
  }

  return {
    refresh,
    lookup,
    setCandidate(serviceId, plan, version) {
      candidates.set(serviceId, { plan, version });
    },
    clearCandidate(serviceId) {
      candidates.delete(serviceId);
    },
  };
}
