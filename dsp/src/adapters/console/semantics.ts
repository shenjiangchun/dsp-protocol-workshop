/**
 * 本机演示的语义目录：从演示数据源目录（demodata.ts）生成 SemanticsPort 的精确目录实现。
 * 内网的实现见 platform/intranet/semantics.ts（平台语义资产）。演示目录是确定性清单，不是检索：
 * 同一数据源两次调用返回同一集合（顺序无关），编译期硬校验拿它当事实源。
 */
import type { ColumnMeta, RegisteredTable, SemanticsPort } from "../../platform/ports.ts";
import { CONSOLE_DATASOURCES, REGION_CODES } from "./demodata.ts";

const tableIdOf = (datasource: string, table: string): string => `${datasource}:${table}`;

/** 演示目录的全部表。 */
export function consoleTables(): RegisteredTable[] {
  return CONSOLE_DATASOURCES.flatMap((ds) =>
    ds.tables.map((table) => ({
      id: tableIdOf(ds.id, table.name),
      table: table.name,
      datasource: ds.id,
      ...(ds.defaultRisk === undefined ? {} : { risk: ds.defaultRisk }),
      forceReview: ds.forceReview,
      registered: true,
    })),
  );
}

function columnsOf(datasourceId: string, tableName: string): ColumnMeta[] | undefined {
  const ds = CONSOLE_DATASOURCES.find((entry) => entry.id === datasourceId);
  const table = ds?.tables.find((entry) => entry.name === tableName);
  if (table === undefined) return undefined;
  return table.columns.map((column) => ({ name: column.name, type: column.type, ...(column.risk === undefined ? {} : { risk: column.risk }) }));
}

/** 演示语义端口：精确目录 + 枚举 + 定义指纹。 */
export function consoleSemanticsPort(): SemanticsPort {
  const tables = consoleTables();
  const byId = new Map(tables.map((table) => [table.id, table]));
  const byName = new Map(tables.map((table) => [table.table, table]));
  const fingerprint = JSON.stringify(tables.map(({ id, table, datasource, risk, forceReview }) => [id, table, datasource, risk ?? null, forceReview]));
  return {
    async describeTable(table) {
      const found = byName.get(table);
      if (found === undefined) return undefined;
      const columns = columnsOf(found.datasource, found.table) ?? [];
      return { table, columns, registered: true };
    },
    async listTables(datasourceId) {
      return tables.filter((table) => table.datasource === datasourceId);
    },
    async listColumns(tableId) {
      const found = byId.get(tableId);
      if (found === undefined) return [];
      return columnsOf(found.datasource, found.table) ?? [];
    },
    async enumValues(columnId) {
      // 演示目录里 region_code 列有枚举取值（与 consoleEnumValues 的 d.region.code 同一份）
      const column = columnId.slice(columnId.lastIndexOf(":") + 1);
      return column === "region_code" ? [...REGION_CODES] : [];
    },
    async definitionsFingerprint() {
      return fingerprint;
    },
  };
}
