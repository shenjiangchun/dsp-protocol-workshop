/**
 * 服务详情里的口径指纹与漂移巡检：当前版本的口径、对照版本的口径、逐条差异；接了语义平台时再逐个核对引用的定义。
 * 口径与指纹的算法在 protocol/caliber.ts，这里只做取版本、选对照版本、折算成页面视图。
 */
import { caliberFingerprint, caliberOf, definitionState, diffCaliber } from "../../protocol/caliber.ts";
import type { Caliber, DefinitionCurrent, DefinitionState } from "../../protocol/caliber.ts";
import type { VersionRecord } from "../../registry/types.ts";
import type { CaliberBindingView, CaliberChangeView, CaliberTableView, CaliberView } from "./caliber-types.ts";
import type { ConsoleState } from "./state.ts";
import { loadXml } from "./views.ts";

const NO_SEMANTICS = "没有接语义平台，只比较版本之间";
const WITH_SEMANTICS = "已接语义平台，按平台当前的版本逐个核对引用的定义";

/** 一个版本的口径：协议解析不出来按空口径算。 */
function caliberOfRecord(state: ConsoleState, record: VersionRecord): Caliber {
  return caliberOf(loadXml(record.xml).doc, { registry: state.env.registeredTables });
}

/**
 * 对照版本：看的是生效版本时，取上一个激活过的版本（比它旧的、激活过又被换下的版本里最新的一个）；
 * 看的是别的版本（草稿、历史版本）时，取当前生效版本——草稿要知道的是“激活之后口径会怎么变”。没有时为 undefined。
 */
function baselineOf(current: VersionRecord, versions: readonly VersionRecord[]): VersionRecord | undefined {
  if (current.state === "active") {
    return versions.filter((record) => record.state === "retired" && record.version < current.version).sort((a, b) => b.version - a.version)[0];
  }
  return versions.find((record) => record.state === "active");
}

/** 接了语义平台时逐个核对：取不到（平台出错或没有这个定义）不让页面失败，记在 problem 里。 */
async function platformOf(state: ConsoleState, binding: CaliberBindingView): Promise<CaliberBindingView["platform"] | undefined> {
  const definitions = state.definitions;
  if (definitions === undefined) return undefined;
  let current: DefinitionCurrent | undefined;
  try {
    current = await definitions.current({ kind: binding.kind, ref: binding.ref, ...(binding.alias === undefined ? {} : { alias: binding.alias }), ...(binding.version === undefined ? {} : { version: binding.version }) });
  } catch (err: unknown) {
    return { fingerprint: "", state: "missing", problem: `取不到平台上的定义：${err instanceof Error ? err.message : String(err)}` };
  }
  const state2: DefinitionState = definitionState(binding, current);
  const view: NonNullable<CaliberBindingView["platform"]> = { fingerprint: current?.fingerprint ?? "", state: state2 };
  if (current?.version !== undefined) view.version = current.version;
  if (current === undefined) view.problem = "平台上没有这个定义";
  return view;
}

export async function caliberView(state: ConsoleState, current: VersionRecord, versions: readonly VersionRecord[]): Promise<CaliberView> {
  const caliber = caliberOfRecord(state, current);
  const baselineRecord = baselineOf(current, versions);
  const baselineCaliber = baselineRecord === undefined ? undefined : caliberOfRecord(state, baselineRecord);
  const changes: CaliberChangeView[] = baselineCaliber === undefined ? [] : diffCaliber(baselineCaliber, caliber).map((change) => ({ kind: change.kind, text: change.text }));

  const bindings = await Promise.all(
    caliber.bindings.map(async (binding): Promise<CaliberBindingView> => {
      const view: CaliberBindingView = { kind: binding.kind, ref: binding.ref };
      if (binding.alias !== undefined) view.alias = binding.alias;
      if (binding.version !== undefined) view.version = binding.version;
      const platform = await platformOf(state, view);
      if (platform !== undefined) view.platform = platform;
      return view;
    }),
  );
  const tables: CaliberTableView[] = caliber.tables.map((table) => ({ datasource: table.datasource, table: table.table, columns: [...table.columns] }));

  const semantics = state.definitions !== undefined;
  let note: string;
  let baseline: CaliberView["baseline"];
  if (baselineRecord === undefined || baselineCaliber === undefined) {
    note = `${current.state === "draft" && current.version === 1 ? "这是第一个版本，还没有激活过的版本可对照" : "没有可对照的版本"}；${semantics ? WITH_SEMANTICS : NO_SEMANTICS}。`;
  } else {
    baseline = {
      version: baselineRecord.version,
      state: baselineRecord.state,
      relation: current.state === "active" ? "previous-activated" : "active",
      fingerprint: caliberFingerprint(baselineCaliber),
    };
    const whom = current.state === "active" ? `上一个激活过的版本 v${baselineRecord.version}` : `当前生效版本 v${baselineRecord.version}`;
    note = `${changes.length === 0 ? `与${whom} 相比，引用没有变化` : `与${whom} 相比有 ${changes.length} 处变化`}；${semantics ? WITH_SEMANTICS : NO_SEMANTICS}。`;
  }

  return {
    version: current.version,
    fingerprint: caliberFingerprint(caliber),
    bindings,
    tables,
    ...(baseline === undefined ? {} : { baseline }),
    changes,
    history: [...versions].sort((a, b) => b.version - a.version).map((record): CaliberView["history"][number] => ({ version: record.version, fingerprint: caliberFingerprint(caliberOfRecord(state, record)) })),
    semantics,
    note,
  };
}
