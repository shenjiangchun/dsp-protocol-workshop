/**
 * 控制台数据源清单：内网读语义建模平台的精确目录，本机用演示目录（调用方回退 CONSOLE_DATASOURCES）。
 * 只在 intranet 模式且语义端口已接上时生效；返回 undefined 表示用演示目录兜底。
 */
import type { ConsoleState } from "./state.ts";
import type { DatasourceView } from "./types.ts";

interface DatasourcesCtx {
  state: ConsoleState;
}

/** 内网的数据源清单直接来自语义平台（表与列按精确目录取）；本机返回 undefined 由调用方回退演示目录。 */
export async function intranetDatasources(ctx: DatasourcesCtx, count: Map<string, number>): Promise<DatasourceView[] | undefined> {
  const semantics = ctx.state.platform.tools.semantics;
  if (ctx.state.platform.mode !== "intranet" || semantics === undefined) return undefined;
  const out: DatasourceView[] = [];
  for (const [id, info] of ctx.state.env.datasources) {
    const tables: DatasourceView["tables"] = [];
    for (const table of await semantics.listTables(id)) {
      const columns = await semantics.listColumns(table.id);
      tables.push({
        name: table.table,
        comment: table.comment ?? "",
        columns: columns.map((column) => ({
          name: column.name,
          type: column.type ?? "string",
          ...(column.risk === undefined ? {} : { risk: column.risk }),
          comment: column.comment ?? "",
        })),
      });
    }
    out.push({
      id,
      name: info.name ?? `数据源 ${id}`,
      dialect: info.dialect,
      defaultRisk: info.defaultRisk ?? "secret",
      forceReview: info.forceReview === true,
      description: info.description ?? "来自语义建模平台的精确目录",
      tables,
      serviceCount: count.get(id) ?? 0,
    });
  }
  return out;
}
