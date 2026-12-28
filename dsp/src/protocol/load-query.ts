// <query> 的映射：XML 元素 → 语法树（query/ast.ts）。转写与校验在 query 模块，这里只负责读出来。

import type { XmlElement } from "../xml/index.ts";
import type { CmpOp, Grain, QueryAgg, QueryCond, QueryDecl, QueryRange, QuerySort, QueryWin } from "../query/ast.ts";
import { elementKids } from "./structure.ts";
import type { ShapeContext } from "./structure.ts";
import { at, shape, TX } from "./map-util.ts";

/** <query>：声明式的查询，见 query 模块。形状问题已由形状检查报过，这里按默认值尽力读出来。 */
export function mapQuery(ctx: ShapeContext, el: XmlElement, path: string): QueryDecl {
  const query: QueryDecl = { table: "", columns: [], where: [], having: [], ...at(el, path) };
  for (const kid of elementKids(ctx, el, path, "query")) {
    const child = kid.el;
    const place = at(child, kid.path);
    switch (kid.local) {
      case "from":
        query.table = child.attrs.table ?? "";
        break;
      case "dim":
        query.columns.push({ kind: "dim", name: child.attrs.name ?? "", ...place });
        break;
      case "bucket": {
        const bucket = shape<{ name: string; of: string; grain: string }>({ name: "", of: "", grain: "month" }, child, "bucket", ["name", "of", "grain"]);
        query.columns.push({ kind: "bucket", name: bucket.name, of: bucket.of, grain: bucket.grain as Grain, store: child.attrs.store === "date" ? "date" : "string", ...place });
        break;
      }
      case "agg": {
        const agg = shape<{ func: string; name: string; field?: string }>({ func: "sum", name: "" }, child, "agg", ["func", "name", "field"]);
        const expr = TX(child);
        // sum、avg、min、max 没写 field 也没写正文：聚合同名的那一列（<agg func="sum" name="sales_amt"/>）
        const field = agg.field ?? (agg.func !== "count" && expr === "" ? agg.name : undefined);
        query.columns.push({
          kind: "agg", func: agg.func as QueryAgg["func"], name: agg.name, field, expr: expr === "" ? undefined : expr, ...place,
        });
        break;
      }
      case "win": {
        const win = shape<{ func: string; name: string; of?: string; partitionBy?: string[]; order?: unknown; offset?: number }>(
          { func: "rank", name: "", partitionBy: [] }, child, "win", ["func", "name", "of", "partitionBy", "order", "offset"],
        );
        query.columns.push({
          kind: "win", func: win.func as QueryWin["func"], name: win.name, of: win.of, partitionBy: win.partitionBy ?? [],
          order: (Array.isArray(win.order) ? win.order : []) as QuerySort[], offset: win.offset, ...place,
        });
        break;
      }
      case "where":
        query.where = mapConditions(ctx, child, kid.path);
        break;
      case "having":
        query.having = mapConditions(ctx, child, kid.path);
        break;
      case "order": {
        const order = shape<{ by: unknown }>({ by: [] }, child, "order", ["by"]);
        query.order = Array.isArray(order.by) ? (order.by as QuerySort[]) : [];
        break;
      }
      case "take": {
        const value = TX(child);
        if (value !== "") query.take = value;
        break;
      }
      default:
        break;
    }
  }
  return query;
}

/** <where>、<having> 与 and、or、not 里的条件。 */
function mapConditions(ctx: ShapeContext, el: XmlElement, path: string): QueryCond[] {
  const out: QueryCond[] = [];
  for (const kid of elementKids(ctx, el, path, "where")) {
    const child = kid.el;
    const place = at(child, kid.path);
    switch (kid.local) {
      case "cmp": {
        const cmp = shape<{ name: string; op: string; value?: string; field?: string; when?: string }>({ name: "", op: "eq" }, child, "cmp", ["name", "op", "value", "field", "when"]);
        out.push({ kind: "cmp", name: cmp.name, op: cmp.op as CmpOp, value: cmp.value, field: cmp.field, when: cmp.when, ...place });
        break;
      }
      case "range": {
        const range = shape<{ name: string; grain?: string; last?: string; offset?: string; from?: string; to?: string; complete?: boolean; format?: string; when?: string }>(
          { name: "" }, child, "range", ["name", "grain", "last", "offset", "from", "to", "complete", "format", "when"],
        );
        out.push({
          kind: "range", name: range.name, grain: range.grain as Grain | undefined, last: range.last, offset: range.offset, from: range.from, to: range.to,
          complete: range.complete, format: range.format as QueryRange["format"], when: range.when, ...place,
        });
        break;
      }
      case "cond":
        out.push({ kind: "expr", expr: TX(child), when: child.attrs.when, ...place });
        break;
      case "and":
      case "or":
        out.push({ kind: "group", op: kid.local as "and" | "or", items: mapConditions(ctx, child, kid.path), when: child.attrs.when, ...place });
        break;
      default:
        out.push({ kind: "group", op: "and", not: true, items: mapConditions(ctx, child, kid.path), when: child.attrs.when, ...place });
    }
  }
  return out;
}
