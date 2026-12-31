/**
 * 机密服务的访问控制（决策 D185）：机密服务只对负责人、管理员、评审角色（dsp-reviewer）开放协议查看与调试。
 * 页面接口、调试、预览、对话修改都从这里把关；数据权限端口另按机密列拦截查询。
 */
import { DspError } from "../../core/errors.ts";
import { protocolRisk } from "../../protocol/rules.ts";
import type { Draft, ConsoleUser } from "./types.ts";
import type { ConsoleState } from "./state.ts";
import { loadXml } from "./views.ts";

/** 是否有权访问机密服务：管理员、评审角色、或服务的负责人。 */
export function canAccessConfidential(user: Pick<ConsoleUser, "id" | "isAdmin" | "roles">, ownerId: string | undefined): boolean {
  if (user.isAdmin) return true;
  if (user.roles.includes("dsp-reviewer")) return true;
  return ownerId !== undefined && user.id === ownerId;
}

export function confidentialDenied(ownerId?: string): DspError {
  return new DspError({
    code: "FORBIDDEN",
    message: "无权查看或调试机密服务",
    hint: `机密服务仅对负责人、管理员或评审角色（dsp-reviewer）开放${ownerId === undefined ? "" : `；负责人是 ${ownerId}`}`,
  });
}

/** 一份客户端提交的协议（调试/预览）若涉及机密且对应到已有服务，校验当前登录人是否可访问。 */
export async function guardXmlConfidential(state: ConsoleState, user: ConsoleUser, xml: string): Promise<void> {
  const doc = loadXml(xml).doc;
  if (doc === undefined || protocolRisk(doc, state.env) !== "confidential") return;
  const service = doc.id === undefined ? undefined : await state.runtime.registry.get(doc.id);
  if (service !== undefined && !canAccessConfidential(user, service.ownerId)) throw confidentialDenied(service.ownerId);
}

/** 对话要修改的草稿/服务若为机密且当前登录人无权访问，直接拒绝（避免模型回复里带出协议）。 */
export async function guardDraftConfidential(state: ConsoleState, user: ConsoleUser, draft: Draft): Promise<void> {
  const id = draft.serviceId ?? (draft.xml === undefined ? undefined : loadXml(draft.xml).doc?.id);
  if (id === undefined) return;
  const service = await state.runtime.registry.get(id);
  if (service === undefined) return;
  const versions = await state.runtime.registry.listVersions(id);
  const latest = versions.reduce<{ version: number } | undefined>((best, item) => (best === undefined || item.version > best.version ? item : best), undefined);
  const record = latest === undefined ? undefined : await state.runtime.registry.getVersion(id, latest.version);
  const doc = record === undefined ? undefined : loadXml(record.xml).doc;
  const risk = record?.plan?.facts.risk ?? (doc === undefined ? undefined : protocolRisk(doc, state.env));
  if (risk === "confidential" && !canAccessConfidential(user, service.ownerId)) throw confidentialDenied(service.ownerId);
  if (draft.xml !== undefined) await guardXmlConfidential(state, user, draft.xml);
}
