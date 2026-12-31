/**
 * 验收用例的改名与删除（决策 D185）：用例写在协议的 <tests> 段里，修改通过 runtime.save 保存为新版本（草稿覆盖原草稿）。
 * 返回与 api.ts 的 ActionView 一致。
 */
import { DspError } from "../../core/errors.ts";
import type { Actor } from "../../registry/types.ts";
import type { ConsoleUser } from "./types.ts";
import type { ConsoleState } from "./state.ts";

const escAttr = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const actorOf = (user: ConsoleUser): Actor => ({ id: user.id, isAdmin: user.isAdmin, roles: [...user.roles] });
const casePattern = (name: string): RegExp => new RegExp(`([ \\t]*)<case\\s+name="${name.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}"[^>]*>[\\s\\S]*?</case>\\n?`);

/** 从协议 XML 里移除一个用例；没有 <tests> 或找不到时报错。 */
export function removeCase(xml: string, name: string): string {
  const pattern = casePattern(name);
  if (!pattern.test(xml)) throw new DspError({ code: "NOT_FOUND", message: `验收用例「${name}」不存在`, hint: "刷新页面看最新用例" });
  const next = xml.replace(pattern, "");
  // 删完空了就把 <tests> 段去掉，避免留下空段
  return next.replace(/\n?[ \t]*<tests>\s*<\/tests>\n?/g, "\n");
}

/** 给用例改名/改标签；新名字不能与已有用例重名。 */
export function renameCase(xml: string, name: string, newName: string | undefined, newLabel: string | undefined): string {
  const pattern = casePattern(name);
  const found = pattern.exec(xml);
  if (found === null) throw new DspError({ code: "NOT_FOUND", message: `验收用例「${name}」不存在`, hint: "刷新页面看最新用例" });
  const targetName = (newName ?? name).trim();
  const targetLabel = newLabel === undefined ? undefined : newLabel.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(targetName)) {
    throw new DspError({ code: "INPUT", message: "用例名只能是字母、数字、下划线、连字符（1–64 个字符）", hint: "例如 default-inputs、east-6-months" });
  }
  if (targetName !== name && new RegExp(`<case\\s+name="${targetName.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}"`).test(xml)) {
    throw new DspError({ code: "CONFLICT", message: `已经有用例叫「${targetName}」`, hint: "换一个名字" });
  }
  const opening = /^([ \t]*)<case\s+([^>]*)>/.exec(found[0]);
  if (opening === null) throw new DspError({ code: "INTERNAL", message: "用例的 XML 形状不对" });
  let attrs = opening[2] ?? "";
  attrs = attrs.replace(/\bname="[^"]*"/, `name="${escAttr(targetName)}"`);
  if (targetLabel !== undefined) {
    if (/\blabel="[^"]*"/.test(attrs)) attrs = attrs.replace(/\blabel="[^"]*"/, `label="${escAttr(targetLabel)}"`);
    else attrs = `label="${escAttr(targetLabel)}" ${attrs}`;
  }
  const openTag = `${opening[1] ?? ""}<case ${attrs}>`;
  const replaced = found[0].replace(/^([ \t]*)<case\s+[^>]*>/, openTag);
  return xml.slice(0, found.index) + replaced + xml.slice(found.index + found[0].length);
}

export async function saveEditedXml(state: ConsoleState, user: ConsoleUser, serviceId: string, version: number | undefined, xml: string, action: string): Promise<{ ok: true; result: { serviceId: string; version: number; activatable: boolean }; message: string }> {
  if (version === undefined || !Number.isInteger(version)) throw new DspError({ code: "INPUT", message: "没有给版本号", hint: "带上 version" });
  const record = await state.runtime.registry.getVersion(serviceId, version);
  if (record === undefined) throw new DspError({ code: "NOT_FOUND", message: `版本不存在：${serviceId} v${version}`, hint: "刷新页面看最新版本" });
  if (record.state === "active") {
    throw new DspError({ code: "CONFLICT", message: `v${version} 是当前生效版本，不能直接改用例`, hint: "先在版本页签生成新版本，或对草稿版本操作" });
  }
  const saved = await state.runtime.save({ xml, actor: actorOf(user) });
  const message = saved.version === version ? `已${action}，草稿 v${saved.version} 已更新。` : `已${action}，保存为新版本 v${saved.version}（激活后生效）。`;
  return { ok: true, result: { serviceId: saved.serviceId, version: saved.version, activatable: saved.activatable }, message };
}

export async function deleteTest(state: ConsoleState, user: ConsoleUser, serviceId: string, version: number | undefined, name: string | undefined): Promise<{ ok: true; result: { serviceId: string; version: number; activatable: boolean }; message: string }> {
  if (name === undefined || name.trim() === "") throw new DspError({ code: "INPUT", message: "没有给用例名", hint: "带上 name" });
  const record = await state.runtime.registry.getVersion(serviceId, version ?? 0);
  if (record === undefined) throw new DspError({ code: "NOT_FOUND", message: `版本不存在：${serviceId} v${version ?? 0}`, hint: "刷新页面看最新版本" });
  return saveEditedXml(state, user, serviceId, version, removeCase(record.xml, name), `删除用例「${name}」`);
}

export async function renameTest(state: ConsoleState, user: ConsoleUser, serviceId: string, version: number | undefined, name: string | undefined, newName: string | undefined, newLabel: string | undefined): Promise<{ ok: true; result: { serviceId: string; version: number; activatable: boolean }; message: string }> {
  if (name === undefined || name.trim() === "") throw new DspError({ code: "INPUT", message: "没有给用例名", hint: "带上 name" });
  if (newName === undefined && newLabel === undefined) throw new DspError({ code: "INPUT", message: "没有给新的用例名或标签", hint: "至少给 newName 或 newLabel" });
  const record = await state.runtime.registry.getVersion(serviceId, version ?? 0);
  if (record === undefined) throw new DspError({ code: "NOT_FOUND", message: `版本不存在：${serviceId} v${version ?? 0}`, hint: "刷新页面看最新版本" });
  return saveEditedXml(state, user, serviceId, version, renameCase(record.xml, name, newName, newLabel), `更新用例「${name}」`);
}
