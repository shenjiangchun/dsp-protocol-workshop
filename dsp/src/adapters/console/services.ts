/**
 * 服务列表与详情的视图组装：注册表里的记录 + 协议文档 + 激活资格，折算成页面要的形状。
 */
import type { Actor, ServiceRecord, VersionRecord } from "../../registry/types.ts";
import { compare } from "../../registry/compat.ts";
import { decide, secondPersonReasons } from "../../registry/gate.ts";
import { allSteps } from "../../protocol/graph.ts";
import { protocolRisk } from "../../protocol/rules.ts";
import type { Plan, ProtocolFacts } from "../../protocol/plan.ts";
import { displayNameOf } from "./session.ts";
import type { ConsoleState } from "./state.ts";
import { caliberView } from "./caliber.ts";
import type {
  CompatView, DependentView, GateView, RiskLevel, ServiceDetail, ServiceListItem, ServiceStatus, VersionSummary,
} from "./types.ts";
import { exposeView, factsView, inputsView, issueView, loadXml, outputsView, stepsView, testsView } from "./views.ts";

const DAY_MS = 86_400_000;

export interface CallStats {
  calls: number;
  errors: number;
}

/** 近 N 天各服务的顶层调用次数与错误数（嵌套调用不算一次对外调用）。 */
export async function callStats(state: ConsoleState, days: number): Promise<Map<string, CallStats>> {
  const to = new Date();
  const from = new Date(to.getTime() - days * DAY_MS);
  const records = await state.runtime.calls({ from: from.toISOString(), to: to.toISOString(), limit: 5000 });
  const out = new Map<string, CallStats>();
  for (const record of records) {
    if (record.callerServiceId !== undefined) continue;
    const stat = out.get(record.serviceId) ?? { calls: 0, errors: 0 };
    stat.calls += 1;
    if (record.status === "error") stat.errors += 1;
    out.set(record.serviceId, stat);
  }
  return out;
}

/** 从未激活过的是草稿；激活过又被禁用的是已禁用；其余是已激活。 */
function statusOf(service: { enabled: boolean; activeVersion?: number }): ServiceStatus {
  if (service.activeVersion === undefined) return "draft";
  return service.enabled ? "active" : "disabled";
}

/** 最新版本；没有版本时为 undefined。 */
export function latestOf<T extends { version: number }>(versions: readonly T[]): T | undefined {
  return versions.reduce<T | undefined>((best, record) => (best === undefined || record.version > best.version ? record : best), undefined);
}

/** 协议密级：编译过的取计划里的事实，否则按数据源默认密级与 meta.risk 现算。 */
function riskOf(plan: Plan | undefined, xml: string | undefined, state: ConsoleState): RiskLevel {
  if (plan !== undefined) return plan.facts.risk;
  const doc = xml === undefined ? undefined : loadXml(xml).doc;
  return doc === undefined ? "low" : protocolRisk(doc, state.env);
}

const compatOf = (oldPlan: Plan | undefined, newPlan: Plan | undefined): CompatView | undefined =>
  oldPlan !== undefined && newPlan !== undefined ? compare(oldPlan, newPlan) : undefined;

/** 一键回退会回到的版本（决策 D170）：切换前的上一生效版本（activeBefore），与当前版本兼容才可一键回退；验收过不过要到回退时才知道。 */
const rollbackTarget = (service: ServiceRecord, active: VersionRecord | undefined, versions: VersionRecord[]): number | undefined => {
  if (active === undefined || service.activeBefore === undefined) return undefined;
  const target = versions.find((record) => record.version === service.activeBefore && record.state === "retired");
  if (target === undefined) return undefined;
  return compatOf(active.plan, target.plan)?.compatible === true ? target.version : undefined;
};

export async function listServices(state: ConsoleState, stats?: Map<string, CallStats>, actor?: Actor): Promise<ServiceListItem[]> {
  const { runtime } = state;
  const items: ServiceListItem[] = [];
  for (const service of await runtime.registry.listServices()) {
    const versions = await runtime.registry.listVersions(service.id);
    const latest = latestOf(versions);
    const doc = latest === undefined ? undefined : loadXml(latest.xml).doc;
    const stat = stats?.get(service.id);
    const pending = versions.find((record) => record.state === "draft" && (service.activeVersion === undefined || record.version > service.activeVersion));
    const canActivate = actor === undefined || latest?.plan === undefined ? undefined : decide(latest.plan, actor, latest, { sandboxVerified: state.sandboxVerified, ownerId: service.ownerId }).allowed;
    const item: ServiceListItem = {
      id: service.id,
      name: service.displayName ?? service.name,
      description: doc?.meta.description ?? "",
      ownerId: service.ownerId,
      ownerName: displayNameOf(state, service.ownerId),
      latestVersion: latest?.version ?? 0,
      enabled: service.enabled,
      status: statusOf(service),
      risk: riskOf(latest?.plan, latest?.xml, state),
      tags: doc?.meta.tags ?? [],
      expose: doc === undefined ? [] : exposeView(doc),
      datasources: doc === undefined ? [] : [...new Set(allSteps(doc).flatMap((step) => (step.tool === "sql" && step.datasource !== undefined ? [step.datasource] : [])))],
      needsSecondPerson: latest?.plan === undefined ? false : secondPersonReasons(latest.plan.facts).length > 0,
      issues: latest?.issues.length ?? 0,
      createdAt: service.createdAt,
      updatedAt: service.updatedAt,
    };
    if (canActivate !== undefined) item.canActivate = canActivate;
    if (service.activeVersion !== undefined) item.activeVersion = service.activeVersion;
    if (pending !== undefined) item.pendingVersion = pending.version;
    if (stat !== undefined) {
      item.calls7d = stat.calls;
      item.errorRate7d = stat.calls === 0 ? 0 : stat.errors / stat.calls;
    }
    items.push(item);
  }
  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function versionSummary(record: VersionRecord, activePlan: Plan | undefined, state: ConsoleState): VersionSummary {
  const summary: VersionSummary = {
    version: record.version,
    state: record.state,
    activatable: record.activatable,
    issues: record.issues.map(issueView),
    warnings: (record.warnings ?? []).map(issueView),
    createdBy: record.createdBy,
    createdByName: displayNameOf(state, record.createdBy),
    createdAt: record.createdAt,
    risk: riskOf(record.plan, record.xml, state),
    needsSecondPerson: record.plan === undefined ? false : secondPersonReasons(record.plan.facts).length > 0,
  };
  const compat = compatOf(activePlan, record.plan);
  if (compat !== undefined) summary.compat = compat;
  if (record.pending !== undefined) summary.pending = { breaking: [...record.pending.breaking], at: record.pending.at, by: record.pending.by };
  if (record.review !== undefined) {
    summary.review = { reviewerId: record.review.reviewerId, reviewerName: displayNameOf(state, record.review.reviewerId), at: record.review.at };
  }
  const note = state.notes.get(`${record.serviceId}@${record.version}`);
  if (note !== undefined) summary.note = note;
  return summary;
}

export interface DetailOptions {
  version?: number;
  stats?: Map<string, CallStats>;
}

const NO_FACTS: Omit<ServiceDetail["facts"], "risk"> = {
  usesScript: false, usesLlm: false, usesSecretCred: false, usesCallerCred: false, hasWrite: false, anonymous: false, dependsOnCaller: false, nondeterministic: false,
  mcpEligible: false, mcpIneligibleReasons: [], activation: "forbidden",
};

/** 服务详情：默认看生效版本，没有生效版本看最新版本。服务不存在返回 undefined。 */
export async function serviceDetail(state: ConsoleState, actor: Actor, serviceId: string, options: DetailOptions = {}): Promise<ServiceDetail | undefined> {
  const { runtime } = state;
  const service = await runtime.registry.get(serviceId);
  if (service === undefined) return undefined;
  const versions = await runtime.registry.listVersions(serviceId);
  const pick = options.version ?? service.activeVersion ?? Math.max(...versions.map((record) => record.version));
  const record = await runtime.registry.getVersion(serviceId, pick);
  const head = (await listServices(state, options.stats)).find((entry) => entry.id === serviceId);
  if (record === undefined || head === undefined) return undefined;
  const doc = loadXml(record.xml);
  const activeRecord = service.activeVersion === undefined ? undefined : await runtime.registry.getVersion(serviceId, service.activeVersion);
  const facts: ProtocolFacts | undefined = record.plan?.facts;

  // 激活资格：用注册表激活时的同一套判断，页面上提前告诉用户能不能点。
  const gate: GateView = { needsSecondPerson: false, reasons: [], problems: [], canActivate: false };
  if (record.plan !== undefined) {
    const decision = decide(record.plan, actor, record, { sandboxVerified: state.sandboxVerified, ownerId: service.ownerId });
    gate.needsSecondPerson = decision.needsSecondPerson;
    gate.reasons = decision.needsSecondPerson ? secondPersonReasons(record.plan.facts) : [];
    gate.problems = decision.allowed ? [] : [...decision.reasons];
    gate.canActivate = decision.allowed;
    gate.hint = decision.allowed ? (decision.needsSecondPerson ? "你符合第二人激活的资格，验收用例通过后即可激活" : "验收用例通过后即可激活") : decision.hint;
    if (decision.code !== undefined) gate.code = decision.code;
  } else {
    gate.hint = "协议没有编译通过，先按问题列表修正";
  }

  const detail: ServiceDetail = {
    service: head,
    version: record.version,
    xml: record.xml,
    versions: versions.map((entry) => versionSummary(entry, activeRecord?.plan, state)).sort((a, b) => b.version - a.version),
    dependents: (await runtime.registry.dependentsOf(serviceId)).map((dep) => ({ ...dep })),
    inputs: [],
    steps: [],
    outputs: [],
    expose: [],
    tests: [],
    facts: facts === undefined ? { ...NO_FACTS, risk: riskOf(undefined, record.xml, state) } : factsView(facts, record.plan?.policies.cacheTtlMs, record.plan?.outputs.some((output) => output.as === "download") ?? false),
    gate,
    loadErrors: doc.errors.map(issueView),
    contentHash: record.contentHash,
    caliber: await caliberView(state, record, versions),
  };
  if (doc.doc !== undefined) {
    detail.inputs = inputsView(doc.doc);
    detail.steps = stepsView(doc.doc);
    detail.outputs = outputsView(doc.doc);
    detail.expose = exposeView(doc.doc);
    detail.tests = testsView(doc.doc);
  }
  // 生效版本的定时任务：装了真调度器时给出下一次触发的时刻（任务号的规则见 registry/jobs.ts）
  const scheduler = state.scheduler;
  if (scheduler !== undefined && service.enabled && record.version === service.activeVersion) {
    // 任务号里的序号是「第几个 schedule 暴露」，不是它在 expose 里的位置
    let index = 0;
    for (const view of detail.expose) {
      if (view.kind !== "schedule") continue;
      const id = `${serviceId}@${record.version}#${index}`;
      index += 1;
      const next = scheduler.nextFires().get(id);
      const problem = scheduler.invalid().get(id);
      if (next !== undefined) view.next = new Date(next).toISOString();
      else if (problem !== undefined) view.nextProblem = problem;
      else view.nextProblem = scheduler.isRunning() ? "等下一次对账后开始计时" : "调度器没有在计时";
    }
  }
  const compat = compatOf(activeRecord?.plan, record.plan);
  if (compat !== undefined && service.activeVersion !== record.version) detail.compat = compat;
  const target = rollbackTarget(service, activeRecord, versions);
  if (target !== undefined) detail.rollbackTo = target;
  return detail;
}
