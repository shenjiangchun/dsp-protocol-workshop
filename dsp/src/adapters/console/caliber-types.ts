/**
 * 口径指纹与漂移巡检的视图类型：服务端构造（caliber.ts），页面消费。
 * 只用 TypeScript 自带类型，与 ../types.ts 一样可以直接被页面 `import type`；页面统一从 ../types.ts 引。
 */

export type CaliberBindingKind = "metric" | "dimension" | "term";

/** 一个语义绑定，以及（接了语义平台时）它在平台上的当前状态。 */
export interface CaliberBindingView {
  kind: CaliberBindingKind;
  ref: string;
  alias?: string;
  version?: string;
  /** 平台上当前的版本与内容指纹；没接语义平台时没有这一项。 */
  platform?: {
    version?: string;
    fingerprint: string;
    /** same：与协议引用的版本一致；changed：平台上的版本比协议引用的新；unpinned：协议或平台没给版本号，判断不了；missing：平台上没有这个定义。 */
    state: "same" | "changed" | "unpinned" | "missing";
    /** 取不到平台定义时的原因。 */
    problem?: string;
  };
}

/** sql 步骤用到的一张表与它的列。 */
export interface CaliberTableView {
  datasource: string;
  table: string;
  columns: string[];
}

/** 口径相对对照版本的一处变化。 */
export interface CaliberChangeView {
  kind: "binding-added" | "binding-removed" | "binding-version" | "table-added" | "table-removed" | "column-added" | "column-removed";
  /** 一句话说清变了什么。 */
  text: string;
}

export interface CaliberVersionFingerprint {
  version: number;
  fingerprint: string;
}

export interface CaliberBaseline extends CaliberVersionFingerprint {
  state: "draft" | "active" | "retired";
  /** previous-activated：比它旧的、激活过又被换下的版本里最新的一个；active：当前生效版本（看草稿或历史版本时与它比）。 */
  relation: "previous-activated" | "active";
}

export interface CaliberView {
  /** 这份口径属于哪个版本（详情页正在看的版本）。 */
  version: number;
  /** 这个版本的口径指纹。 */
  fingerprint: string;
  bindings: CaliberBindingView[];
  tables: CaliberTableView[];
  /** 对照的版本。没有可对照的版本时为空。 */
  baseline?: CaliberBaseline;
  /** 相对对照版本的逐条差异；没有差异时是空数组。 */
  changes: CaliberChangeView[];
  /** 各版本的口径指纹，版本号从大到小。 */
  history: CaliberVersionFingerprint[];
  /** 是否接了语义平台。 */
  semantics: boolean;
  /** 一句话说明这次比较的依据。 */
  note: string;
}
