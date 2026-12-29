/**
 * 本机演示的语义目录：从演示数据源目录（demodata.ts）生成 SemanticsPort 的精确目录实现。
 * 内网的实现见 platform/intranet/semantics.ts（平台语义资产）。演示目录是确定性清单，不是检索：
 * 同一数据源两次调用返回同一集合（顺序无关），编译期硬校验拿它当事实源。
 */
import type { ColumnMeta, RegisteredTable, SemanticsPort } from "../../platform/ports.ts";
import type { SemanticRetrievalPort } from "../../platform/retrieval.ts";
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
export function consoleSemanticsPort(): SemanticsPort {  const tables = consoleTables();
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

/**
 * 演示语义检索（决策 D161）：按数据源隔离，表/列名与描述对检索词做包含匹配（拆词），
 * 分数是命中词数与最长名长度的比值。演示目录没有指标/术语/图谱，这几类返回空。
 * 内网实现见 platform/intranet/semantics.ts（适配语义平台的聚合检索）。
 */
export function consoleRetrievalPort(): SemanticRetrievalPort {
  const tables = consoleTables();
  const rows = CONSOLE_DATASOURCES.flatMap((ds) =>
    ds.tables.flatMap((table) => [
      { ds: ds.id, kind: "table" as const, id: `${ds.id}:${table.name}`, name: table.name, text: `${table.name} ${table.comment}`, payload: { table: table.name, comment: table.comment, columns: table.columns.map((column) => column.name) } },
      ...table.columns.map((column) => ({ ds: ds.id, kind: "column" as const, id: `${ds.id}:${table.name}:${column.name}`, name: column.name, text: `${column.name} ${column.comment}`, payload: { table: table.name, column: column.name, comment: column.comment } })),
    ]),
  );
  const tokens = (query: string): string[] => {
    const words = query.toLowerCase().split(/[\s，。、；：""''（）()\-_/]+/).filter((token) => token.length >= 2);
    // 中文没有词边界：再补 2 字滑动窗口，业务词（客户、销售、工单）才能命中英文表名的中文注释
    const bigrams: string[] = [];
    for (let i = 0; i < query.length - 1; i += 1) {
      const pair = query.slice(i, i + 2);
      if (/[\u4e00-\u9fff]/.test(pair)) bigrams.push(pair);
    }
    return [...new Set([...words, ...bigrams])];
  };
  return {
    available() {
      return true;
    },
    async retrieve(req) {
      const allowed = new Set(req.datasourceIds);
      const words = tokens(req.query);
      const kinds = req.kinds === undefined ? undefined : new Set(req.kinds);
      const matched = rows
        .filter((row) => allowed.has(row.ds) && (kinds === undefined || kinds.has(row.kind)))
        .map((row) => {
          const hit = words.filter((word) => row.text.toLowerCase().includes(word)).length;
          return { row, hit };
        })
        .filter(({ hit }) => hit > 0)
        .sort((a, b) => b.hit - a.hit || b.row.name.length - a.row.name.length)
        .slice(0, req.topK ?? 10);
      const items = matched.map(({ row, hit }) => ({
        kind: row.kind,
        id: row.id,
        name: row.name,
        score: Math.min(1, hit / Math.max(1, words.length)),
        datasourceId: row.ds,
        payload: row.payload,
      }));
      return {
        items,
        summary: `命中 ${items.length} 项（表/列名与描述包含匹配）`,
        truncated: matched.length > (req.topK ?? 10),
      };
    },
  };
}
