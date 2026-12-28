/**
 * 内网对接 · 只读查询与数据源目录（QueryPort、DatasourcePort）。对接进度：未对接。
 *
 * 平台事实（资料 E、评估报告 P0-3）：SQL 只能经 dataSourceService.queryReadOnly 执行——正则禁词、只读事务、
 * 一万行 / 六十秒上限、静默截断到一万行、以数据源自己的账号执行；没有 EXPLAIN；返回只有 rowCount，没有截断标记。
 * queryReadOnly 是否支持绑定参数尚未在环境里确认（E5）。
 * 方言：协议的 <query> 由内核按数据源的方言转写（Dialect：mysql、opengauss、postgres、hive），这里只管执行渲染好的语句。
 *
 * 要做的事：
 *   · query：把 req.sql（渲染好的单条语句，不含占位符）、req.datasource、req.options.maxRows / timeoutMs、调用者
 *     （req.context.principal）交给 dataSourceService.queryReadOnly；结果装成 Table（core/table.ts 的 tableFromRows），
 *     列的类型拿不到就按字符串带回；耗时填 elapsedMs。
 *   · 截断契约（QueryResult.truncated）：内核会按 maxRows+1 请求。queryReadOnly 静默压到一万行、又没有截断标记，
 *     在 10000 行边界上区分不了「正好一万行」和「被压掉」：返回行数等于请求上限（maxRows+1）时置 truncated: true
 *     （拿不准就当截断，宁可误报）；能确定源没有压行（如行数小于请求上限）时给 false。平台侧给 queryReadOnly 补
 *     截断标记后（评估报告 PG-2），直接照搬平台的值。
 *   · 注意上限：多节点、多实例都要走同一个入口。
 *   · get：数据源目录——平台登记的数据源标识、方言（Dialect）、默认密级（defaultRisk）、是否强制评审（forceReview）。
 *     没有的数据源返回 undefined。
 * 本机的演示查询端口（内存里执行演示数据）在 intranet 模式下不装：查询只能走这里。
 */
import type { DatasourcePort, QueryPort } from "../ports.ts";
import { notConnected } from "./not-connected.ts";

export const QUERY_SPEC = { port: "只读查询（QueryPort）", file: "query.ts", todo: "接 dataSourceService.queryReadOnly（只读事务、一万行 / 六十秒上限、以数据源账号执行）；按截断契约回 truncated 标记" } as const;
export const DATASOURCE_SPEC = { port: "数据源目录（DatasourcePort）", file: "query.ts", todo: "从平台的数据源登记读标识、方言、默认密级、是否强制评审" } as const;

export function createIntranetQueryPort(): QueryPort {
  return notConnected<QueryPort>(QUERY_SPEC);
}

export function createIntranetDatasourcePort(): DatasourcePort {
  return notConnected<DatasourcePort>(DATASOURCE_SPEC);
}
