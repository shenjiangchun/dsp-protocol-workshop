/**
 * 依赖方的验收：
 * - preflightDependents（决策 D173）：激活切换前，把候选版本临时指给跟随生效版本的引用，先跑直接依赖方的验收用例。
 *   失败列表交回调用方，由它决定保留原版本；固定版本的依赖不参与。
 * - retestDependents：不兼容切换之后的尽力重跑（不阻断切换，决策 D28/D80 的补强）。
 */
import type { Plan } from "../protocol/plan.ts";
import type { TestReport, TestRunner } from "../runtime-contract.ts";
import type { DependentInfo, RegistryStore, RetestResult } from "./types.ts";

const failuresOf = (report: TestReport | undefined): string[] =>
  (report?.results ?? []).filter((result) => !result.ok).map((result) => `${result.name}：${result.message ?? "未通过"}`);

export interface PreflightOptions {
  store: RegistryStore;
  runTests: TestRunner | undefined;
  /** 候选覆盖（决策 D173）；没接就不预跑（老装配）。 */
  catalog?: { setCandidate(serviceId: string, plan: Plan, version: number): void; clearCandidate(serviceId: string): void };
  candidate: { serviceId: string; plan: Plan; version: number };
}

/** 直接依赖方在候选版本上重跑验收；只返回失败的（成功的不占列表）。 */
export async function preflightDependents(dependents: DependentInfo[], opts: PreflightOptions): Promise<RetestResult[]> {
  if (opts.catalog === undefined || opts.runTests === undefined) return [];
  const failed: RetestResult[] = [];
  for (const dependent of dependents) {
    if (!dependent.enabled) continue;
    const record = await opts.store.getVersion(dependent.serviceId, dependent.version);
    const owner = await opts.store.getService(dependent.serviceId);
    if (record?.plan === undefined) continue;
    opts.catalog.setCandidate(opts.candidate.serviceId, opts.candidate.plan, opts.candidate.version);
    let report: TestReport | undefined;
    try {
      report = await opts.runTests(record.plan, { serviceId: dependent.serviceId, version: dependent.version, ownerId: owner?.ownerId ?? "" });
    } finally {
      opts.catalog.clearCandidate(opts.candidate.serviceId);
    }
    const failures = failuresOf(report);
    if (report?.ok !== true || failures.length > 0) failed.push({ serviceId: dependent.serviceId, ok: false, failures });
  }
  return failed;
}

/** 不兼容切换之后重跑仍然启用的依赖方的验收用例。尽力而为，不阻断切换。 */
export async function retestDependents(dependents: DependentInfo[], opts: { store: RegistryStore; runTests: TestRunner | undefined }): Promise<RetestResult[]> {
  const out: RetestResult[] = [];
  if (opts.runTests === undefined) return out;
  for (const dependent of dependents) {
    if (!dependent.enabled) continue;
    const record = await opts.store.getVersion(dependent.serviceId, dependent.version);
    const owner = await opts.store.getService(dependent.serviceId);
    if (record?.plan === undefined) continue;
    const report = await opts.runTests(record.plan, { serviceId: dependent.serviceId, version: dependent.version, ownerId: owner?.ownerId ?? "" });
    const failures = failuresOf(report);
    out.push({ serviceId: dependent.serviceId, ok: report?.ok === true && failures.length === 0, failures });
  }
  return out;
}
