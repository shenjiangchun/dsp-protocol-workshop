/**
 * 注册表的生命周期操作（决策 D185）：暴露冲突校验、重命名、删除服务、删除版本。
 * 与 Registry 拆开保持单文件行数上限；store/审计/依赖查询由 Registry 注入。
 */
import { DspError } from "../core/errors.ts";
import type { JsonValue } from "../core/types.ts";
import type { Plan } from "../protocol/plan.ts";
import { jsonDetail } from "../runtime-contract.ts";
import type { AuditEvent } from "../runtime-contract.ts";
import type {
  Actor, DeleteServiceResult, DeleteVersionResult, DependentInfo, RegistryStore, ServiceRecord,
} from "./types.ts";

export interface LifecycleCtx {
  store: RegistryStore;
  iso: () => string;
  writeAudit: (event: Omit<AuditEvent, "at">) => Promise<void>;
}

export interface DeleteCtx extends LifecycleCtx {
  dependentsOf: (serviceId: string) => Promise<DependentInfo[]>;
  cancelJobs: (serviceId: string, version: number | undefined) => Promise<unknown> | undefined;
}

const conflict = (message: string, hint?: string): DspError => new DspError({ code: "CONFLICT", message, hint });
const notFound = (message: string, hint?: string): DspError => new DspError({ code: "NOT_FOUND", message, hint });
const CONFLICT_HINT = "重新发起一次";

function assertOwner(service: ServiceRecord, actor: Actor, action: string): void {
  if (actor.isAdmin || actor.id === service.ownerId) return;
  throw new DspError({ code: "FORBIDDEN", message: `只有服务负责人或管理员可以${action}`, hint: `服务「${service.id}」的负责人是 ${service.ownerId}` });
}

async function requireService(store: RegistryStore, serviceId: string): Promise<ServiceRecord> {
  const service = await store.getService(serviceId);
  if (service === undefined) throw notFound(`服务不存在：${serviceId}`, "先保存这个服务的协议");
  return service;
}

/** 同一 HTTP 方法+路径、同一 MCP 工具名不能被两个生效服务同时占用；保存/激活时校验。 */
export async function assertExposeAvailable(store: RegistryStore, serviceId: string, plan: Plan): Promise<void> {
  const conflicts: string[] = [];
  for (const other of await store.listServices()) {
    if (other.id === serviceId || other.activeVersion === undefined) continue;
    const record = await store.getVersion(other.id, other.activeVersion);
    if (record?.plan === undefined) continue;
    for (const expose of plan.expose) {
      if (expose.kind === "api") {
        const hit = record.plan.expose.some((item) => item.kind === "api" && item.method.toUpperCase() === expose.method.toUpperCase() && item.path === expose.path);
        if (hit) conflicts.push(`接口 ${expose.method.toUpperCase()} ${expose.path} 已被服务「${other.displayName ?? other.name}」（${other.id}）占用`);
      } else if (expose.kind === "mcp") {
        const hit = record.plan.expose.some((item) => item.kind === "mcp" && item.tool === expose.tool);
        if (hit) conflicts.push(`MCP 工具名「${expose.tool}」已被服务「${other.displayName ?? other.name}」（${other.id}）占用`);
      }
    }
  }
  if (conflicts.length > 0) {
    throw new DspError({
      code: "CONFLICT",
      message: `协议暴露与已有生效服务冲突：${conflicts.join("；")}`,
      hint: "改 expose 里的接口路径或 MCP 工具名；或先禁用/删除冲突的服务",
      detail: jsonDetail({ conflicts }),
    });
  }
}

/** 重命名展示名：写入 displayName，协议 meta.name 不变，升级保存后保留。 */
export async function rename(ctx: LifecycleCtx, serviceId: string, name: string, actor: Actor): Promise<ServiceRecord> {
  const trimmed = name.trim();
  if (trimmed === "") throw new DspError({ code: "INPUT", message: "服务名称不能为空", hint: "写一个简短的中文名称" });
  if (trimmed.length > 80) throw new DspError({ code: "INPUT", message: "服务名称太长（最多 80 个字符）", hint: "精简一下名称" });
  const service = await requireService(ctx.store, serviceId);
  assertOwner(service, actor, "重命名");
  return ctx.store.transaction(async () => {
    const fresh = await requireService(ctx.store, serviceId);
    assertOwner(fresh, actor, "重命名");
    const next = { ...fresh, displayName: trimmed, updatedAt: ctx.iso() };
    if (!(await ctx.store.putService(next, fresh.revision))) throw conflict("服务记录被并发修改，请重试", CONFLICT_HINT);
    await ctx.writeAudit({ type: "rename", serviceId, actorId: actor.id, detail: jsonDetail({ from: fresh.displayName ?? fresh.name, to: trimmed }) });
    return { ...next, revision: fresh.revision + 1 };
  });
}

/** 删除服务（owner/admin；有依赖方时拒绝）；连同全部版本一并删除。 */
export async function deleteService(ctx: DeleteCtx, serviceId: string, actor: Actor): Promise<DeleteServiceResult> {
  const service = await requireService(ctx.store, serviceId);
  assertOwner(service, actor, "删除");
  const dependents = await ctx.dependentsOf(serviceId);
  if (dependents.length > 0) {
    throw conflict(
      `服务「${service.id}」被其他服务依赖，不能删除`,
      `先修改或删除依赖它的服务：${dependents.map((item) => `「${item.name}」（${item.serviceId}）`).join("、")}`,
    );
  }
  const version = service.activeVersion;
  await ctx.cancelJobs(serviceId, version);
  await ctx.store.transaction(async () => {
    const fresh = await requireService(ctx.store, serviceId);
    assertOwner(fresh, actor, "删除");
    await ctx.writeAudit({ type: "delete", serviceId, version: fresh.activeVersion, actorId: actor.id, detail: jsonDetail({ kind: "service", name: fresh.displayName ?? fresh.name }) });
    await ctx.store.deleteService(serviceId);
  });
  return { serviceId, name: service.displayName ?? service.name };
}

/** 删除草稿或历史版本（owner/admin；生效版本不能删；最后一个版本不能删——用删除服务）。 */
export async function deleteVersion(ctx: LifecycleCtx, serviceId: string, version: number, actor: Actor): Promise<DeleteVersionResult> {
  const service = await requireService(ctx.store, serviceId);
  assertOwner(service, actor, "删除版本");
  const record = await ctx.store.getVersion(serviceId, version);
  if (record === undefined) throw notFound(`版本不存在：${serviceId} v${version}`, "刷新页面看最新版本");
  if (record.state === "active" || version === service.activeVersion) {
    throw conflict(`版本 v${version} 是当前生效版本，不能删除`, "先激活另一个版本，或删除整个服务");
  }
  if ((await ctx.store.listVersions(serviceId)).length <= 1) throw conflict(`服务「${serviceId}」只剩这一个版本`, "要移除整个服务请用删除服务");
  await ctx.store.transaction(async () => {
    const fresh = await requireService(ctx.store, serviceId);
    assertOwner(fresh, actor, "删除版本");
    const freshRecord = await ctx.store.getVersion(serviceId, version);
    if (freshRecord === undefined) throw notFound(`版本不存在：${serviceId} v${version}`, "刷新页面看最新版本");
    if (freshRecord.state === "active" || version === fresh.activeVersion) throw conflict(`版本 v${version} 是当前生效版本，不能删除`);
    if ((await ctx.store.listVersions(serviceId)).length <= 1) throw conflict(`服务「${serviceId}」只剩这一个版本`, "要移除整个服务请用删除服务");
    await ctx.store.deleteVersion(serviceId, version);
    if (fresh.activeBefore === version) {
      const { activeBefore: _drop, ...rest } = fresh;
      void _drop;
      if (!(await ctx.store.putService({ ...rest, updatedAt: ctx.iso() }, fresh.revision))) throw conflict("服务记录被并发修改，请重试", CONFLICT_HINT);
    }
    await ctx.writeAudit({ type: "delete", serviceId, version, actorId: actor.id, detail: jsonDetail({ kind: "version", state: record.state }) });
  });
  return { serviceId, version };
}
