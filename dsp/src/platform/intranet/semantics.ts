/**
 * 内网对接 · 语义层登记与校验环境（SemanticsPort、CheckEnv、给模型看的环境信息）。对接进度：未对接。
 *
 * 平台事实（资料 D、评估报告 P0-2）：语义资产有术语、指标、表、字段定义；没有外键表，可连接边在 ukf_edge_t（列级）；
 * 指标有两态——带物理绑定，或只有口径文字；只有列密级（内部公开 / 秘密 / 机密），没有脱敏；改口径是原地更新，没有版本链。
 * 平台的 MCP 工具 term_search、metric_search、table_metadata_retrieval、field_metadata_retrieval、enum_search 是
 * ES 向量 + 关键词 + RRF 的模糊检索（相似度排序），不是按数据源的精确全量目录；默认 SSE 传输，代码里没有鉴权。
 *
 * 三个东西都从这里出：
 *   · SemanticsPort（精确目录，编译期硬校验的事实源）：
 *       listTables(datasourceId)：一个数据源下已登记的全部表（RegisteredTable：id、table、datasource、risk、forceReview）。
 *       listColumns(tableId)：一张表下已登记的全部列（ColumnMeta：name、type、risk、dimType=平台的 col_dim_type）。
 *       enumValues(columnId)：枚举列的候选值。
 *       definitionsFingerprint()：语义资产的指纹，资产变化时编译缓存按它失效。
 *     ★ 必须是确定性目录（平台要新增精确目录 REST，或经受控只读连接直查 uat_wenshu_table_metadata_t /
 *       column_metadata_t / column_dim_t，见评估报告 P0-2 与 PG-1）；禁止用 MCP 检索的结果充数——
 *       用 top_k 检索当目录，漏表/漏列会被当成未登记误拒，相似表被当成已登记误放。
 *     describeTable 是兼容旧契约的按表名查询，实现时按 listTables + listColumns 拼。
 *   · CheckEnv：编译器的校验环境（protocol/rules.ts）——数据源目录、表名到登记的列名、凭据引用、渲染目标。
 *     每次编译取一次（给函数），平台目录变了不用重启。用上面四个方法拼。
 *   · 环境信息文本：放进模型版智能体的系统提示词，写清楚有哪些数据源、表、列、枚举维度的取值、指标的口径。
 *     本机版见 adapters/console/agent/model/context.ts 的 catalogText，照那个详略写。
 */
import { notConnected, notConnectedError } from "./not-connected.ts";
import type { CheckEnv } from "../../protocol/rules.ts";
import type { SemanticsPort } from "../ports.ts";
import type { SemanticRetrievalPort } from "../retrieval.ts";
import type { AgentCatalog } from "../types.ts";

export const SEMANTICS_SPEC = { port: "语义层登记（SemanticsPort）", file: "semantics.ts", todo: "精确目录：listTables / listColumns / enumValues / definitionsFingerprint（平台精确目录 REST 或只读直查语义库；禁止 MCP 检索充数）" } as const;
export const ENVIRONMENT_SPEC = { port: "校验环境（CheckEnv）", file: "semantics.ts", todo: "由数据源目录、表与字段定义、凭据登记拼出编译器的校验环境" } as const;
export const CATALOG_SPEC = { port: "给模型的环境信息", file: "semantics.ts", todo: "把数据源、表、列、枚举取值、指标口径写成一段文本给模型" } as const;
export const RETRIEVAL_SPEC = { port: "语义检索（SemanticRetrievalPort）", file: "semantics.ts", todo: "适配语义平台的聚合检索（/api/v1/semantic/retrieve：query + datasource_ids + kinds，每项回填 datasource_id；核心只依赖端口，不依赖 MCP/ES）" } as const;

export function createIntranetSemanticsPort(): SemanticsPort {
  return notConnected<SemanticsPort>(SEMANTICS_SPEC);
}

/**
 * 语义检索（决策 D161）：没接上时 available 恒为 false——核心自动回退到全量目录（降级契约 S10）。
 * 接上后返回平台的聚合检索实现：datasource_ids 必填、每项回填 datasource_id，核心会再校验一次隔离。
 */
export function createIntranetRetrievalPort(): SemanticRetrievalPort {
  return {
    available() {
      return false;
    },
    async retrieve() {
      throw notConnectedError(RETRIEVAL_SPEC, "retrieve");
    },
  };
}

/** 校验环境每次编译取一次：没接上时编译就报“未对接”，不要给一份空的目录（那样报的是“数据源未登记”，会误导）。 */
export function createIntranetCheckEnv(): () => Promise<CheckEnv> {
  return async () => {
    throw notConnectedError(ENVIRONMENT_SPEC, "load");
  };
}

/** 环境信息：没接上时让对话报“未对接”。 */
export function createIntranetCatalog(): AgentCatalog {
  return async () => {
    throw notConnectedError(CATALOG_SPEC, "catalog");
  };
}
