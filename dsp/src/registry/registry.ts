/**
 * 注册表：保存、激活、禁用、启用、回退，以及运行期解析可调用的版本。
 *
 * 不变量：
 * - 不提供删除。已激活过的版本内容不可变（由存储保证），未激活的草稿被新草稿原地覆盖。
 * - 激活前依次过四道关：版本可激活、激活资格、验收用例全部通过、与当前生效版本兼容。
 *   不兼容时不切换，只把新版本标成“待确认”，等负责人显式确认（acceptBreaking）。
 * - 切换在一个事务里完成：换下旧版本、激活新版本、改服务指针与别名、写审计。
 *   审计写入失败，整个事务回滚。
 * - 禁用与启用只改 enabled，版本与定义都保留。
 */
import { DspError } from "../core/errors.ts";
import type { Issue } from "../core/errors.ts";
import type { JsonValue } from "../core/types.ts";
import type { Plan } from "../protocol/plan.ts";
import { hashText, jsonDetail } from "../runtime-contract.ts";
import type { AuditEvent, TestContext, TestReport } from "../runtime-contract.ts";
import { compare } from "./compat.ts";
import { decide } from "./gate.ts";
import { createJobBook } from "./jobs.ts";
import type { JobBook, JobSync } from "./jobs.ts";
import type {
  ActivateOptions,
  ActivateResult,
  Actor,
  AuditSink,
  DependentInfo,
  DisableResult,
  RegistryOptions,
  RegistryStore,
  ResolvedVersion,
  RetestResult,
  ReviewRecord,
  RollbackResult,
  SaveInput,
  SaveResult,
  ServiceRecord,
  VersionRecord,
} from "./types.ts";

const semantic = (message: string, hint: string, detail?: JsonValue): DspError => new DspError({ code: "SEMANTIC", message, hint, detail });
const notFound = (message: string, hint?: string): DspError => new DspError({ code: "NOT_FOUND", message, hint });
const forbidden = (message: string, hint?: string): DspError => new DspError({ code: "FORBIDDEN", message, hint });
const conflict = (message: string, hint?: string): DspError => new DspError({ code: "CONFLICT", message, hint });
const CONFLICT_HINT = "重新发起一次";
const failuresOf = (report: TestReport | undefined): string[] =>
  (report?.results ?? []).filter((result) => !result.ok).map((result) => `${result.name}：${result.message ?? "未通过"}`);

/** 负责人或管理员才能做，否则 FORBIDDEN。 */
export function assertOwner(service: ServiceRecord, actor: Actor, action: string): void {
  if (actor.isAdmin || actor.id === service.ownerId) return;
  throw new DspError({ code: "FORBIDDEN", message: `只有服务负责人或管理员可以${action}`, hint: `服务「${service.id}」的负责人是 ${service.ownerId}` });
}

function latestVersion(versions: VersionRecord[]): VersionRecord | undefined {
  let latest: VersionRecord | undefined;
  for (const record of versions) {
    if (latest === undefined || record.version > latest.version) latest = record;
  }
  return latest;
}

export class Registry {
  private readonly store: RegistryStore;
  private readonly compiler: RegistryOptions["compiler"];
  private readonly testRunner: RegistryOptions["runTests"];
  private readonly clock: () => Date;
  private readonly auditSink: AuditSink;
  private readonly sandboxVerified: boolean;
  private readonly jobs: JobBook | undefined;
  private readonly localAudit: AuditEvent[] = [];

  constructor(options: RegistryOptions) {
    this.store = options.store;
    this.compiler = options.compiler;
    this.testRunner = options.runTests;
    this.clock = options.now ?? (() => new Date());
    this.sandboxVerified = options.sandboxVerified ?? false;
    this.jobs = options.schedule === undefined ? undefined : createJobBook({ store: options.store, schedule: options.schedule });
    this.auditSink = options.audit ?? {
      audit: (event) => {
        this.localAudit.push(event);
      },
    };
  }

  /** 缺省审计接收端记下的事件（注入了 audit 时为空）。 */
  auditLog(): AuditEvent[] {
    return [...this.localAudit];
  }

  private iso(): string {
    return this.clock().toISOString();
  }

  private async writeAudit(event: Omit<AuditEvent, "at">): Promise<void> {
    await this.auditSink.audit({ ...event, at: this.iso() });
  }

  // ───────────── 查询 ─────────────

  get(serviceId: string): Promise<ServiceRecord | undefined> {
    return this.store.getService(serviceId);
  }

  listServices(): Promise<ServiceRecord[]> {
    return this.store.listServices();
  }

  getVersion(serviceId: string, version: number): Promise<VersionRecord | undefined> {
    return this.store.getVersion(serviceId, version);
  }

  listVersions(serviceId: string): Promise<VersionRecord[]> {
    return this.store.listVersions(serviceId);
  }

  private async requireService(serviceId: string): Promise<ServiceRecord> {
    const service = await this.store.getService(serviceId);
    if (service === undefined) throw notFound(`服务不存在：${serviceId}`, "先保存这个服务的协议");
    return service;
  }

  private requirePlan(record: VersionRecord): Plan {
    if (record.plan === undefined || !record.activatable) {
      throw semantic(
        `版本 ${record.serviceId} v${record.version} 不能激活：${record.issues.length > 0 ? "编译有问题" : "没有编译计划"}`,
        "按问题列表修正协议，保存成新版本后再激活",
        { issues: record.issues.map((issue) => `${issue.path ?? issue.code}：${issue.message}`) },
      );
    }
    return record.plan;
  }

  private async requireFresh(serviceId: string, version: number, contentHash: string): Promise<VersionRecord> {
    const record = await this.store.getVersion(serviceId, version);
    if (record === undefined || record.contentHash !== contentHash) {
      throw conflict(`版本 ${serviceId} v${version} 在操作过程中被修改了`, "重新发起一次");
    }
    return record;
  }

  // ───────────── 保存 ─────────────

  async save(input: SaveInput): Promise<SaveResult> {
    if (typeof input.xml !== "string" || input.xml.trim() === "") {
      throw new DspError({ code: "INPUT", message: "协议内容为空，不能保存", hint: "传入完整的协议 XML" });
    }
    const compiled = await this.compiler.compile(input.xml);
    const errors = compiled.errors ?? [];
    const warnings = compiled.warnings ?? [];
    const plan = errors.length === 0 ? compiled.plan : undefined;
    const serviceId = compiled.protocolId ?? input.serviceId;
    if (serviceId === undefined || serviceId === "") {
      throw new DspError({ code: "INPUT", message: "无法从协议里读出服务标识，不能保存", hint: "检查根元素：<protocol id=\"…\">", detail: jsonDetail({ errors: errors.map((issue) => issue.message) }) });
    }
    if (input.serviceId !== undefined && compiled.protocolId !== undefined && input.serviceId !== compiled.protocolId) {
      throw new DspError({ code: "INPUT", message: `协议的 id「${compiled.protocolId}」与指定的服务标识「${input.serviceId}」不一致`, hint: "两者保持一致" });
    }
    const forbiddenReasons = plan !== undefined && plan.facts.activation === "forbidden" ? plan.facts.activationReasons : [];
    const activatable = plan !== undefined && forbiddenReasons.length === 0;
    const issues: Issue[] = [
      ...errors,
      ...forbiddenReasons.map((message): Issue => ({ code: "SEMANTIC", message, hint: "按说明修正后重新保存" })),
    ];

    return this.store.transaction(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const service = await this.store.getService(serviceId);
        if (service !== undefined) assertOwner(service, input.actor, "保存新版本");
        const latest = latestVersion(await this.store.listVersions(serviceId));
        const overwrite = latest !== undefined && latest.state === "draft";
        const version = latest === undefined ? 1 : overwrite ? latest.version : latest.version + 1;
        const at = this.iso();
        const record: VersionRecord = {
          serviceId,
          version,
          xml: input.xml,
          contentHash: hashText(input.xml),
          state: "draft",
          activatable,
          issues,
          createdBy: input.actor.id,
          createdAt: at,
          plan,
          warnings,
        };
        const written =
          service === undefined
            ? await this.store.putService(
                { id: serviceId, name: compiled.name ?? serviceId, ownerId: input.actor.id, enabled: false, alias: {}, revision: 0, createdAt: at, updatedAt: at },
                0,
              )
            : await this.store.putService({ ...service, name: compiled.name ?? service.name, updatedAt: at }, service.revision);
        if (!written) continue;
        await this.store.putVersion(record);
        await this.writeAudit({
          type: "save",
          serviceId,
          version,
          actorId: input.actor.id,
          detail: jsonDetail({ activatable, errors: errors.length, overwrite }),
        });
        return { serviceId, version, activatable, issues, warnings };
      }
      throw conflict("保存时与其他操作冲突，请重试", "重新提交一次");
    });
  }

  // ───────────── 激活与升级 ─────────────

  async activate(serviceId: string, version: number, actor: Actor, options: ActivateOptions = {}): Promise<ActivateResult> {
    const service = await this.requireService(serviceId);
    const record = await this.store.getVersion(serviceId, version);
    if (record === undefined) throw notFound(`版本不存在：${serviceId} v${version}`, "先保存这个版本");
    // 草稿可以被重新保存（同一个版本号、内容换了）：调用方看过的不是这一份时不替它做决定
    if (options.expectedHash !== undefined && options.expectedHash !== record.contentHash) {
      throw conflict(
        `版本 ${serviceId} v${version} 的内容在你确认之后变了：草稿被重新保存`,
        "刷新页面重新看一遍；验收用例通过后再激活",
      );
    }
    if (record.state === "active") {
      return { switched: true, version, compatible: true, alreadyActive: true, dependents: await this.dependentsOf(serviceId), retested: [] };
    }
    const plan = this.requirePlan(record);

    // 一、激活资格。
    const gate = decide(plan, actor, record, { sandboxVerified: this.sandboxVerified, ownerId: service.ownerId });
    if (!gate.allowed) {
      throw new DspError({
        code: gate.code ?? "FORBIDDEN",
        message: `激活资格不满足：${gate.reasons.join("；")}`,
        hint: gate.hint,
        detail: jsonDetail({ needsSecondPerson: gate.needsSecondPerson, reasons: gate.reasons }),
      });
    }
    if (gate.needsSecondPerson && record.review !== undefined && record.review.contentHash !== record.contentHash) {
      throw forbidden("评审已失效：协议内容在评审之后发生了变化", "由另一位有资格的人重新激活，评审会绑定到新的内容哈希");
    }

    // 二、验收用例。
    this.requireTestsPassed(plan, await this.runTests(plan, { serviceId, version, ownerId: service.ownerId }));

    // 三、与当前生效版本比较兼容性。
    const previous = service.activeVersion === undefined ? undefined : await this.store.getVersion(serviceId, service.activeVersion);
    const breaking = previous?.plan === undefined ? [] : compare(previous.plan, plan).breaking;
    const compatible = breaking.length === 0;
    const audit = { serviceId, version, actorId: actor.id };

    if (!compatible && options.acceptBreaking !== true) {
      await this.store.transaction(async () => {
        const fresh = await this.requireFresh(serviceId, version, record.contentHash);
        await this.store.putVersion({ ...fresh, pending: { breaking, at: this.iso(), by: actor.id, contentHash: fresh.contentHash } });
        await this.writeAudit({ type: "upgrade", ...audit, detail: jsonDetail({ switched: false, reason: "incompatible", breaking }) });
      });
      return { switched: false, version, reason: "incompatible", breaking };
    }

    // 四、同一事务里切换。
    const review: ReviewRecord | undefined = gate.needsSecondPerson ? { reviewerId: actor.id, contentHash: record.contentHash, at: this.iso() } : undefined;
    await this.switch(serviceId, version, record.contentHash, {
      preserveEnabled: service.activeVersion !== undefined,
      review,
      audit: { type: service.activeVersion === undefined ? "activate" : "upgrade", ...audit, detail: jsonDetail({ compatible, breaking, previousVersion: previous?.version }) },
    });
    const dependents = await this.dependentsOf(serviceId);
    const retested = compatible ? [] : await this.retest(dependents);
    if (retested.length > 0) {
      await this.writeAudit({ type: "upgrade", ...audit, detail: jsonDetail({ phase: "retest", retested }) });
    }
    return { switched: true, version, previousVersion: previous?.version, compatible, dependents, retested };
  }

  private async runTests(plan: Plan, context: TestContext): Promise<TestReport | undefined> {
    if (this.testRunner === undefined) return undefined;
    try {
      return await this.testRunner(plan, context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, results: plan.tests.map((testCase) => ({ name: testCase.name, ok: false, message })) };
    }
  }

  private requireTestsPassed(plan: Plan, report: TestReport | undefined): void {
    if (plan.tests.length === 0) {
      throw semantic("激活前至少需要一个验收用例", "在协议的 tests 段里补验收用例，或在调试通过后把它固化成用例", { protocolId: plan.protocolId });
    }
    const results = report?.results ?? [];
    const failures = failuresOf(report);
    if (report === undefined || report.ok !== true || results.length === 0 || failures.length > 0) {
      throw semantic(
        `验收用例未全部通过（${plan.tests.length} 个用例，${failures.length || plan.tests.length} 个失败）`,
        failures.length > 0 ? `按下面的说明修正协议或用例后重新激活：${failures.join("；")}` : "用例没有执行：确认执行器与工具端口已经装配",
        { failures: failures.length > 0 ? failures : ["用例没有执行"] },
      );
    }
  }

  /** 在一个事务里把生效版本切到 version。调用方已经跑完耗时的检查。 */
  private async switch(
    serviceId: string,
    version: number,
    contentHash: string,
    opts: { preserveEnabled: boolean; review?: ReviewRecord; audit: Omit<AuditEvent, "at"> },
  ): Promise<void> {
    const outcome = await this.store.transaction(async () => {
      const service = await this.requireService(serviceId);
      const fresh = await this.requireFresh(serviceId, version, contentHash);
      const previousVersion = service.activeVersion;
      if (previousVersion !== undefined && previousVersion !== version) {
        const current = await this.store.getVersion(serviceId, previousVersion);
        if (current !== undefined) await this.store.putVersion({ ...current, state: "retired" });
      }
      await this.store.putVersion({ ...fresh, state: "active", pending: undefined, review: opts.review ?? fresh.review });
      const updated: ServiceRecord = {
        ...service,
        activeVersion: version,
        enabled: opts.preserveEnabled ? service.enabled : true,
        alias: { ...service.alias, stable: version },
        updatedAt: this.iso(),
      };
      if (!(await this.store.putService(updated, service.revision))) throw conflict("服务记录被并发修改，请重试", "重新发起一次");
      await this.writeAudit(opts.audit);
      return { previousVersion, enabled: updated.enabled };
    });
    await this.jobs?.cancel(serviceId, outcome.previousVersion);
    if (outcome.enabled) {
      const service = await this.requireService(serviceId);
      const record = await this.store.getVersion(serviceId, version);
      if (record !== undefined) this.jobs?.register(service, record);
    }
  }

  /** 不兼容切换之后，重跑仍然启用的依赖方的验收用例。尽力而为，不阻断切换。 */
  private async retest(dependents: DependentInfo[]): Promise<RetestResult[]> {
    const out: RetestResult[] = [];
    for (const dependent of dependents) {
      if (!dependent.enabled) continue;
      const record = await this.store.getVersion(dependent.serviceId, dependent.version);
      const owner = await this.store.getService(dependent.serviceId);
      if (record?.plan === undefined) continue;
      const report = await this.runTests(record.plan, { serviceId: dependent.serviceId, version: dependent.version, ownerId: owner?.ownerId ?? "" });
      const failures = failuresOf(report);
      out.push({ serviceId: dependent.serviceId, ok: report?.ok === true && failures.length === 0, failures });
    }
    return out;
  }

  // ───────────── 禁用、启用、回退 ─────────────

  async disable(serviceId: string, actor: Actor): Promise<DisableResult> {
    const service = await this.requireService(serviceId);
    assertOwner(service, actor, "禁用");
    const dependents = await this.dependentsOf(serviceId);
    const disabled = await this.store.transaction(async () => {
      const fresh = await this.requireService(serviceId);
      assertOwner(fresh, actor, "禁用");
      if (!fresh.enabled) return fresh;
      if (!(await this.store.putService({ ...fresh, enabled: false, updatedAt: this.iso() }, fresh.revision))) {
        throw conflict("服务记录被并发修改，请重试", CONFLICT_HINT);
      }
      await this.writeAudit({
        type: "disable",
        serviceId,
        version: fresh.activeVersion,
        actorId: actor.id,
        detail: jsonDetail({ dependents: dependents.map((dependent) => dependent.serviceId) }),
      });
      return { ...fresh, enabled: false };
    });
    await this.jobs?.cancel(serviceId, disabled.activeVersion);
    return { service: disabled, dependents };
  }

  async enable(serviceId: string, actor: Actor): Promise<ServiceRecord> {
    const service = await this.requireService(serviceId);
    assertOwner(service, actor, "启用");
    const enabled = await this.store.transaction(async () => {
      const fresh = await this.requireService(serviceId);
      assertOwner(fresh, actor, "启用");
      if (fresh.activeVersion === undefined) throw conflict(`服务「${serviceId}」没有生效版本，请先激活`);
      if (!fresh.enabled) {
        if (!(await this.store.putService({ ...fresh, enabled: true, updatedAt: this.iso() }, fresh.revision))) {
          throw conflict("服务记录被并发修改，请重试", "重新发起一次");
        }
        await this.writeAudit({ type: "enable", serviceId, version: fresh.activeVersion, actorId: actor.id });
      }
      return { ...fresh, enabled: true };
    });
    if (enabled.activeVersion !== undefined) {
      const record = await this.store.getVersion(serviceId, enabled.activeVersion);
      if (record !== undefined) this.jobs?.register(enabled, record);
    }
    return enabled;
  }

  /** 回退：从当前生效版本往下找，切到第一个仍然兼容且验收用例通过的版本。 */
  async rollback(serviceId: string, actor: Actor): Promise<RollbackResult> {
    const service = await this.requireService(serviceId);
    assertOwner(service, actor, "回退");
    const currentVersion = service.activeVersion;
    if (currentVersion === undefined) throw conflict(`服务「${serviceId}」没有生效版本，无法回退`);
    const current = await this.store.getVersion(serviceId, currentVersion);
    const currentPlan = current === undefined ? undefined : this.requirePlan(current);
    const candidates = (await this.store.listVersions(serviceId))
      .filter((record) => record.state === "retired" && record.version < currentVersion)
      .sort((a, b) => b.version - a.version);
    for (const candidate of candidates) {
      if (candidate.plan === undefined || currentPlan === undefined) continue;
      if (!compare(currentPlan, candidate.plan).compatible) continue;
      const report = await this.runTests(candidate.plan, { serviceId, version: candidate.version, ownerId: service.ownerId });
      if (report?.ok !== true || report.results.length === 0) continue;
      await this.switch(serviceId, candidate.version, candidate.contentHash, {
        preserveEnabled: true,
        audit: { type: "rollback", serviceId, version: candidate.version, actorId: actor.id, detail: jsonDetail({ from: currentVersion }) },
      });
      return { version: candidate.version, previousVersion: currentVersion, dependents: await this.dependentsOf(serviceId) };
    }
    throw conflict(`服务「${serviceId}」没有可回退的兼容版本`, "更早的版本与当前版本的入参或输出不兼容，或验收用例未通过；可以显式激活某个旧版本");
  }

  // ───────────── 运行期解析 ─────────────

  /** 依赖方：生效版本的计划里有 protocol 步骤调用了这个服务。扫描全部服务的生效版本，含已禁用的。 */
  async dependentsOf(serviceId: string): Promise<DependentInfo[]> {
    const out: DependentInfo[] = [];
    for (const service of await this.store.listServices()) {
      if (service.id === serviceId || service.activeVersion === undefined) continue;
      const record = await this.store.getVersion(service.id, service.activeVersion);
      if (record?.plan === undefined) continue;
      const calls = Object.values(record.plan.stepIndex).some((step) => step.body.kind === "protocol" && step.body.call.id === serviceId);
      if (calls) out.push({ serviceId: service.id, name: service.name, version: record.version, enabled: service.enabled });
    }
    return out.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
  }

  /** 当前生效版本。服务被禁用时抛 CONFLICT（依赖已禁用），没有生效版本抛 NOT_FOUND。 */
  async resolveActive(serviceId: string): Promise<ResolvedVersion> {
    const service = await this.requireService(serviceId);
    if (service.activeVersion === undefined) throw notFound(`服务「${serviceId}」没有生效版本`, "先激活一个版本");
    return this.resolveRecord(service, service.activeVersion);
  }

  /** 按别名取版本。stable 始终是当前生效版本；其他别名按服务记录里的别名表。 */
  async resolveByAlias(protocolId: string, alias: string): Promise<ResolvedVersion> {
    const service = await this.requireService(protocolId);
    const pinned = service.alias[alias] ?? (alias === "stable" ? service.activeVersion : undefined);
    if (pinned === undefined) {
      const names = Object.keys(service.alias).join("、");
      throw notFound(`服务「${protocolId}」没有别名「${alias}」`, names === "" ? "先用 activate 激活一个版本" : `可用的别名：${names}`);
    }
    return { ...(await this.resolveRecord(service, pinned)), alias };
  }

  /** 按固定版本号取版本。只有激活过的版本可以被调用。 */
  async resolveVersion(serviceId: string, version: number): Promise<ResolvedVersion> {
    const service = await this.requireService(serviceId);
    const record = await this.store.getVersion(serviceId, version);
    if (record === undefined) throw notFound(`版本不存在：${serviceId} v${version}`, "换成已经激活过的版本");
    if (record.state === "draft") throw notFound(`版本 ${serviceId} v${version} 还没有激活，不能调用`, "先激活，或改成已激活的版本");
    return this.resolveRecord(service, version);
  }

  private async resolveRecord(service: ServiceRecord, version: number): Promise<ResolvedVersion> {
    if (!service.enabled) throw conflict(`依赖已禁用：服务「${service.id}」已被禁用`, "由服务负责人启用后再调用");
    const record = await this.store.getVersion(service.id, version);
    if (record === undefined || record.state === "draft") {
      throw notFound(`服务「${service.id}」没有可调用的版本 v${version}`, "先激活这个版本");
    }
    return { service, version: record, plan: this.requirePlan(record) };
  }

  /** 定时任务对账：按存储里现在的状态登记或取消任务。多节点时每个节点启动时与周期性地调用；没有接调度器时什么都不做。 */
  syncSchedule(): Promise<JobSync> {
    const empty: JobSync = { registered: [], cancelled: [] };
    return this.jobs === undefined ? Promise.resolve(empty) : this.jobs.sync();
  }
}
