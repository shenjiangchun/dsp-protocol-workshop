/**
 * 服务生命周期的写操作：重命名、删除服务、删除版本（决策 D185）。
 * 与 api.ts 的返回形状一致（{ ok, result, message }）；失败时抛 DspError，由 api.ts 的 handleApi 统一转成错误响应。
 */
import { DspError } from "../../core/errors.ts";
import type { ActionView, ConsoleUser } from "./types.ts";
import type { ConsoleState } from "./state.ts";
import type { Actor } from "../../registry/types.ts";

const actorOf = (user: ConsoleUser): Actor => ({ id: user.id, isAdmin: user.isAdmin, roles: [...user.roles] });

export async function renameService(state: ConsoleState, user: ConsoleUser, serviceId: string, name: string | undefined): Promise<ActionView<unknown>> {
  if (name === undefined) throw new DspError({ code: "INPUT", message: "没有给新名称", hint: "带上 name" });
  const service = await state.runtime.registry.rename(serviceId, name, actorOf(user));
  return { ok: true, result: service, message: `已重命名为「${service.displayName ?? service.name}」。` };
}

export async function deleteService(state: ConsoleState, user: ConsoleUser, serviceId: string): Promise<ActionView<unknown>> {
  const result = await state.runtime.registry.deleteService(serviceId, actorOf(user));
  return { ok: true, result, message: `已删除服务「${result.name}」。` };
}

export async function deleteVersion(state: ConsoleState, user: ConsoleUser, serviceId: string, version: number | undefined): Promise<ActionView<unknown>> {
  if (version === undefined || !Number.isInteger(version)) throw new DspError({ code: "INPUT", message: "没有给要删除的版本号", hint: "带上 version" });
  const result = await state.runtime.registry.deleteVersion(serviceId, version, actorOf(user));
  return { ok: true, result, message: `已删除 v${result.version}。` };
}
