/**
 * 控制台里的重复识别：把注册表里已有的服务折算成画像，交给 registry/similar 的纯函数比较。
 * 已有服务取生效版本（没有生效版本时取最新版本）来比：用户关心的是“现在在跑的那个是不是同一件事”。
 */
import { findSimilar, profileOf, SIMILAR_LIMIT } from "../../registry/similar.ts";
import type { SimilarCandidate, SimilarOptions, SimilarProfile } from "../../registry/similar.ts";
import type { ConsoleState } from "./state.ts";
import type { SimilarView } from "./types.ts";
import { loadXml } from "./views.ts";
import { latestOf } from "./services.ts";

export type { SimilarOptions };

/** 已有服务的画像：生效版本优先，其次最新版本；协议解析不出来的服务不参与比较。 */
export async function existingProfiles(state: ConsoleState): Promise<SimilarProfile[]> {
  const out: SimilarProfile[] = [];
  for (const service of await state.runtime.registry.listServices()) {
    const versions = await state.runtime.registry.listVersions(service.id);
    const pick = service.activeVersion === undefined ? latestOf(versions) : versions.find((record) => record.version === service.activeVersion);
    const doc = pick === undefined ? undefined : loadXml(pick.xml).doc;
    const profile = profileOf(doc, { status: service.activeVersion === undefined ? "draft" : service.enabled ? "active" : "disabled", version: pick?.version }, { registry: state.env.registeredTables });
    if (profile !== undefined) out.push(profile);
  }
  return out;
}

/**
 * 和这段协议相似的已有服务。excludeId 不给时排除协议自己的 id：给已有服务出新版本，不该提示它自己像自己。
 * 协议解析不出来时没有候选。
 */
export async function similarServices(state: ConsoleState, xml: string, options: SimilarOptions = {}): Promise<SimilarView[]> {
  const draft = profileOf(loadXml(xml).doc, {}, { registry: state.env.registeredTables });
  if (draft === undefined) return [];
  const candidates: SimilarCandidate[] = findSimilar(draft, await existingProfiles(state), { excludeId: options.excludeId ?? draft.id, limit: options.limit ?? SIMILAR_LIMIT });
  // 纯函数的输出与页面视图是同一个形状；这一步赋值让编译器守着两边不改岔
  const views: SimilarView[] = candidates;
  return views;
}
