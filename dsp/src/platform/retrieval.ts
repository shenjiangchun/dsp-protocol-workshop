/**
 * 语义检索（决策 D161）：与 ports.ts 同级的契约文件，协议平台的实现可以直接引用。
 * 检索负责「找相关」，精确目录（SemanticsPort/CheckEnv）负责「把关」。检索结果不是真相源：
 * 模型产出协议后仍要过编译器的存在性校验；检索不可用时回退到全量目录，不阻塞创建。
 */

export type RetrievalKind = "table" | "column" | "metric" | "term" | "enum" | "relation";

export interface RetrievalRequest {
  /** 用户原话或改写后的检索词。 */
  query: string;
  /** 本次需求锁定的数据源；必填且非空，禁止跨数据源检索。 */
  datasourceIds: readonly string[];
  /** 要召回哪几类；缺省全部。 */
  kinds?: readonly RetrievalKind[];
  /** 每类返回上限；默认 10。 */
  topK?: number;
  /** 关系展开跳数；默认 1，最大 2。 */
  hops?: number;
  /** 平台侧过滤（场景、密级等），透传。 */
  filters?: ReadonlyArray<{ field: string; operator: string; value: unknown }>;
}

export interface RetrievalItem {
  kind: RetrievalKind;
  /** 平台稳定 id，用于回查精确目录。 */
  id: string;
  /** 展示名（表名、指标名、术语名）。 */
  name: string;
  /** 相似度或融合分，0~1。 */
  score: number;
  /** 所属数据源 id；必须回填，核心据此再做一次隔离校验。 */
  datasourceId: string;
  /** 平台原始结构，核心不解释，只透传给模型。 */
  payload: unknown;
}

export interface RetrievalResult {
  items: readonly RetrievalItem[];
  /** 平台侧的召回说明，可给模型看。 */
  summary?: string;
  /** 是否因为上限被截断。 */
  truncated?: boolean;
}

export interface SemanticRetrievalPort {
  retrieve(req: RetrievalRequest): Promise<RetrievalResult>;
  /** 端口是否可用；不可用时核心回退到确定性目录。 */
  available(): boolean;
}
