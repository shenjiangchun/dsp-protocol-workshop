// formula 工具：把编译计划里的算子按顺序交给 formula 模块执行。
//
// 计划里的表达式已经是编译好的函数，而 formula 模块的算子按“源码字符串 + 作用域”求值，
// 所以这里给每个表达式登记一个键：算子规格里放键，求值器按键找到编译函数再调用。
// 表达式的作用域是 call.scope 与当前行的合并（行字段覆盖外层同名项）。
//
// 截断：输入带截断标记时，join、aggregate、pivot、unpivot、unnest 报 TRUNCATED；其余算子照常执行，
// 截断标记跟着当前表往下传，让后面的关联与聚合仍然拦得住。

import { DspError } from "../core/errors.ts";
import type { Row, Table } from "../core/table.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import {
  FormulaError,
  runAggregate,
  runDerive,
  runFilter,
  runJoin,
  runLimit,
  runPivot,
  runSelect,
  runSort,
  runUnion,
  runUnnest,
  runUnpivot,
  type AggregateColumn,
  type AggregateFunc,
  type DeriveOp,
  type EvalExpr,
  type PivotAgg,
  type WindowFunc,
} from "../formula/index.ts";
import type { ExprFn, FormulaOpPlan } from "../protocol/plan.ts";
import { bodyMismatch, errorText, fail, isTable } from "./expr.ts";

export const formulaTool: Tool = { name: "formula", run: runFormulaStep };

const TRUNCATED_HINT =
  "被截断的表只能用于展示明细，不能进入关联与聚合；在上游 SQL 里聚合、用 repeat 分批，或去掉上游步骤的 onTruncate=allow";

const WINDOW_FUNCS: readonly string[] = ["lag", "lead", "rank", "denseRank", "rowNumber", "share", "runningSum"];

/** 当前产物：表格，或（from 里没有表格时）来自 from 的 JSON 值，留给第一个算子 unnest 展开。 */
interface Current {
  table: Table | undefined;
  /** from 里的 JSON 值（不是表格时才有）。 */
  value?: unknown;
  /** 结果里含被截断的数据时为真。 */
  truncated: boolean;
  /** 被截断数据的来源引用，用于错误说明。 */
  sources: string[];
}

/** 按引用名取到的产物。 */
interface Found {
  value: unknown;
  truncated: boolean;
}

/** 求值器：把“按键取编译函数”包成 formula 模块要的 (源码, 作用域) 形式。 */
interface Evaluator {
  evalExpr: EvalExpr;
  /** 登记一个编译好的表达式，返回算子规格里用的键。 */
  key(fn: ExprFn): string;
}

async function runFormulaStep(call: ToolCall): Promise<ToolResult> {
  const body = call.node.body;
  if (body.kind !== "formula") fail(call, bodyMismatch(body.kind, "formula"));
  const ops = Array.isArray(body.ops) ? body.ops : [];
  const evaluator = createEvaluator();
  let current = initialInput(call, ops);
  for (const op of ops) {
    try {
      current = applyOp(call, op, current, evaluator);
    } catch (error) {
      if (error instanceof DspError) throw error;
      if (error instanceof FormulaError) {
        fail(
          call,
          { code: "TOOL", message: `表运算失败：${error.message}`, hint: "按信息检查该算子的列名与参数；列名要与前一个算子的输出一致" },
          error,
        );
      }
      fail(
        call,
        {
          code: "TOOL",
          message: `算子 ${String((op as { op?: unknown }).op)} 执行失败：${errorText(error)}`,
          hint: "检查算子里表达式引用的名字；它们要在入参与上游产物的范围内",
        },
        error,
      );
    }
  }
  if (current.table === undefined) {
    fail(call, { code: "TOOL", message: "算子执行完没有得到表格", hint: "最后一个算子要产出表格；展开 JSON 数组后用 unnest 变成行" });
  }
  return { products: { out: current.table }, truncated: current.truncated ? true : undefined };
}

function createEvaluator(): Evaluator {
  const compiled = new Map<string, ExprFn>();
  return {
    evalExpr: (key, scope) => {
      const fn = compiled.get(key);
      if (fn === undefined) throw new FormulaError("formula", "找不到已编译的表达式");
      return fn(scope);
    },
    key: (fn) => {
      const key = `expr:${compiled.size + 1}`;
      compiled.set(key, fn);
      return key;
    },
  };
}

/** 当前表初始为 from 里第一个引用的表格。没有任何表格而第一个算子是 unnest 时，当前产物可以是 JSON 值。 */
function initialInput(call: ToolCall, ops: FormulaOpPlan[]): Current {
  let first: Current | undefined;
  for (const ref of call.node.from) {
    const found = lookup(call, ref);
    if (found === undefined) continue;
    const sources = found.truncated ? [ref] : [];
    if (first === undefined) first = { table: undefined, value: found.value, truncated: found.truncated, sources };
    if (isTable(found.value)) return { table: found.value, truncated: found.truncated, sources };
  }
  if (first !== undefined && ops[0]?.op === "unnest") return first;
  fail(call, {
    code: "TOOL",
    message: "formula 步骤没有输入表格：from 里没有表格产物",
    hint: "给这一步的 from 加上一个产出表格的步骤；要展开 JSON 数组，把 unnest 放在第一个算子",
  });
}

/** 按引用名取产物：先问 call.resolve，取不到再按名字在 bindings 里找。 */
function lookup(call: ToolCall, ref: string): Found | undefined {
  const resolved = call.resolve(ref);
  if (resolved !== undefined) return { value: resolved.value, truncated: resolved.truncated === true || call.rt.isTruncated(ref) };
  const bound = call.bindings[lastSegment(ref)];
  return bound === undefined ? undefined : { value: bound, truncated: call.rt.isTruncated(ref) };
}

function lastSegment(ref: string): string {
  return ref.slice(ref.lastIndexOf(".") + 1);
}

function firstSegment(ref: string): string {
  return ref.split(".")[0] ?? ref;
}

/** 当前表；from 里没有表格时报 TOOL。 */
function requireTable(call: ToolCall, current: Current, op: string): Table {
  if (current.table === undefined) {
    fail(call, {
      code: "TOOL",
      message: `${op} 需要表格作为输入，但当前产物不是表格`,
      hint: "这个算子要作用在表格上；先用 sql 取数，或先用 unnest 把数组变成表格",
    });
  }
  return current.table;
}

/** 按引用名取表格，不是表格产物时报 TOOL。 */
function refTable(call: ToolCall, ref: string, label: string): Found & { table: Table } {
  const found = lookup(call, ref);
  if (found === undefined || !isTable(found.value)) {
    fail(call, {
      code: "TOOL",
      message: `${label} "${ref}" 不是表格产物`,
      hint: "join 的 left、right 与 union 的 with 只能引用产出表格的步骤或产物",
    });
  }
  return { value: found.value, truncated: found.truncated, table: found.value };
}

function compiled(call: ToolCall, fn: unknown, label: string): ExprFn {
  if (typeof fn !== "function") {
    fail(call, { code: "TOOL", message: `${label} 不是已编译的表达式`, hint: "这是编译计划的问题：算子里的表达式应在编译期编译成函数" });
  }
  return fn as ExprFn;
}

/** 输入带截断标记时报 TRUNCATED。 */
function rejectTruncated(call: ToolCall, op: string, sources: string[]): void {
  if (sources.length === 0) return;
  fail(call, {
    code: "TRUNCATED",
    message: `上游步骤 ${sources.join("、")} 的结果被截断，不能参与 ${op}`,
    hint: TRUNCATED_HINT,
    detail: { op, sources },
  });
}

/** 保持截断状态的算子：输出沿用当前表的截断标记。 */
function withTable(current: Current, table: Table): Current {
  return { ...current, table };
}

/** 不再含截断数据的算子：输出不带截断标记。 */
function fresh(table: Table): Current {
  return { table, truncated: false, sources: [] };
}

function applyOp(call: ToolCall, op: FormulaOpPlan, current: Current, evaluator: Evaluator): Current {
  const { evalExpr } = evaluator;
  switch (op.op) {
    case "select":
      return withTable(current, runSelect(requireTable(call, current, "select"), { op: "select", columns: op.cols }, evalExpr, call.scope));
    case "filter":
      return withTable(
        current,
        runFilter(requireTable(call, current, "filter"), { op: "filter", where: evaluator.key(compiled(call, op.where, "filter 的条件")) }, evalExpr, call.scope),
      );
    case "derive":
      return withTable(current, runDerive(requireTable(call, current, "derive"), deriveSpec(call, op, evaluator), evalExpr, call.scope));
    case "limit":
      return withTable(current, runLimit(requireTable(call, current, "limit"), { op: "limit", count: op.count, offset: op.offset }, evalExpr, call.scope));
    case "sort":
      return withTable(current, runSort(requireTable(call, current, "sort"), { op: "sort", by: op.by }, evalExpr, call.scope));
    case "pivot": {
      rejectTruncated(call, "pivot", current.sources);
      return fresh(
        runPivot(
          requireTable(call, current, "pivot"),
          { op: "pivot", rows: op.rows, columns: op.columns, value: op.value, agg: pivotAgg(call, op.agg) },
          evalExpr,
          call.scope,
        ),
      );
    }
    case "aggregate": {
      rejectTruncated(call, "aggregate", current.sources);
      return fresh(runAggregate(requireTable(call, current, "aggregate"), { op: "aggregate", groupBy: op.by, columns: aggregateColumns(call, op.columns) }, evalExpr, call.scope));
    }
    case "join": {
      const left = refTable(call, op.left, "关联的左表");
      const right = refTable(call, op.right, "关联的右表");
      rejectTruncated(
        call,
        "join",
        [...(left.truncated ? [op.left] : []), ...(right.truncated ? [op.right] : [])],
      );
      if (op.type !== "inner" && op.type !== "left" && op.type !== "outer") {
        fail(call, { code: "TOOL", message: `不支持的关联类型 "${String(op.type)}"`, hint: "join 的 type 只能是 inner、left、outer" });
      }
      // 右表别名取引用名的第一段（步骤名）：两侧同名的右表列改名为 `步骤名.列名`。
      return fresh(
        runJoin(left.table, { op: "join", with: right.table, as: firstSegment(op.right), on: op.on, kind: op.type, cardinality: op.cardinality }, evalExpr, call.scope),
      );
    }
    case "union": {
      const others = op.with.map((ref) => ({ ref, ...refTable(call, ref, "union 的表格") }));
      const sources = [...current.sources, ...others.filter((item) => item.truncated).map((item) => item.ref)];
      const table = runUnion(requireTable(call, current, "union"), { op: "union", with: others.map((item) => item.table) }, evalExpr, call.scope);
      return { table, truncated: sources.length > 0, sources };
    }
    case "unpivot":
      rejectTruncated(call, "unpivot", current.sources);
      return fresh(runUnpivot(requireTable(call, current, "unpivot"), { op: "unpivot", columns: op.columns, name: op.name, value: op.value }, evalExpr, call.scope));
    case "unnest": {
      rejectTruncated(call, "unnest", current.sources);
      return fresh(runUnnest(unnestInput(call, current, op), { op: "unnest", field: op.field }, evalExpr, call.scope));
    }
    default:
      fail(call, {
        code: "TOOL",
        message: `未知的 formula 算子 "${String((op as { op?: unknown }).op)}"`,
        hint: "可用算子：select、filter、derive、join、aggregate、sort、pivot、unpivot、limit、union、unnest",
      });
  }
}

/**
 * unnest 的输入：当前产物是表格就用它；不是表格时（JSON 数组、单个对象或标量）把它当成“每行一个元素”的表格交给算子展开。
 * 数组的每个元素是一“行”：对象自己成为一行，标量包成 value 列，空值跳过。
 */
function unnestInput(call: ToolCall, current: Current, op: Extract<FormulaOpPlan, { op: "unnest" }>): Table {
  if (current.table !== undefined) return current.table;
  if (op.field !== undefined) {
    fail(call, {
      code: "TOOL",
      message: `unnest 的 field "${op.field}" 要作用在表格上，但当前产物不是表格`,
      hint: "去掉 field 直接展开数组，或先给这一步的 from 加上一个产出表格的步骤",
    });
  }
  const value = current.value;
  if (value === undefined) {
    fail(call, { code: "TOOL", message: "unnest 没有可展开的产物：from 里没有数组", hint: "把产出数组的步骤写进这一步的 from" });
  }
  return { columns: [], rows: (Array.isArray(value) ? value : [value]) as Row[] };
}

/** aggregate 的列：formula 模块的 first/last 只认一个排序列，这里取计划里第一个排序键。 */
function aggregateColumns(
  call: ToolCall,
  columns: Extract<FormulaOpPlan, { op: "aggregate" }>["columns"],
): AggregateColumn[] {
  return columns.map((column) => {
    singleOrderKey(call, column.orderBy, `聚合列 "${column.as}" 的 orderBy`);
    const spec: AggregateColumn = { func: aggregateFunc(call, column.func, column.as), as: column.as };
    if (column.field !== undefined) spec.field = column.field;
    const first = column.orderBy?.[0];
    if (first !== undefined) spec.orderBy = first.field;
    return spec;
  });
}

const PIVOT_AGGS: readonly string[] = ["sum", "count", "avg", "min", "max"];
const AGGREGATE_FUNCS: readonly string[] = ["sum", "count", "countDistinct", "avg", "min", "max", "first", "last"];

/** pivot 的聚合方式；计划里没给时按协议默认值 sum。 */
function pivotAgg(call: ToolCall, agg: string | undefined): PivotAgg {
  const value = agg ?? "sum";
  if (!PIVOT_AGGS.includes(value)) {
    fail(call, { code: "TOOL", message: `pivot 不支持的聚合方式 "${value}"`, hint: "agg 只能是 sum、count、avg、min、max" });
  }
  return value as PivotAgg;
}

function aggregateFunc(call: ToolCall, func: string, name: string): AggregateFunc {
  if (!AGGREGATE_FUNCS.includes(func)) {
    fail(call, {
      code: "TOOL",
      message: `聚合列 "${name}" 的聚合函数 "${func}" 不受支持`,
      hint: "func 只能是 sum、count、countDistinct、avg、min、max、first、last",
    });
  }
  return func as AggregateFunc;
}

/**
 * formula 模块的窗口函数只按一个排序列工作。多个排序键时这里直接报错，
 * 因为只按第一个键算出来的结果与协议写的意思不一致，宁可报错也不能算错。
 */
function singleOrderKey(call: ToolCall, orderBy: unknown, label: string): void {
  if (Array.isArray(orderBy) && orderBy.length > 1) {
    fail(call, {
      code: "TOOL",
      message: `${label} 有 ${orderBy.length} 个排序键，窗口函数目前只支持一个`,
      hint: "只保留最主要的那个排序列；需要多级排序时下推到数据源的 SQL",
    });
  }
}

/**
 * derive 的规格：
 * - 不给 func：逐行求值的派生列，expr 是表达式；
 * - 给 func：窗口函数。排序方向原样交给 formula 模块（orderDesc）：协议里写了方向就按它，
 *   没写时 rank/denseRank 按降序（最大值名次为 1），其余按升序。
 */
function deriveSpec(call: ToolCall, op: Extract<FormulaOpPlan, { op: "derive" }>, evaluator: Evaluator): DeriveOp {
  singleOrderKey(call, op.orderBy, `派生列 "${op.name}" 的 orderBy`);
  const order = op.orderBy?.[0];
  if (op.func === undefined) {
    return { op: "derive", name: op.name, value: evaluator.key(compiled(call, op.expr, `派生列 "${op.name}" 的表达式`)) };
  }
  if (!WINDOW_FUNCS.includes(op.func)) {
    fail(call, {
      code: "TOOL",
      message: `不支持的窗口函数 "${String(op.func)}"`,
      hint: "可用：lag、lead、rank、denseRank、rowNumber、share、runningSum",
    });
  }
  const spec: DeriveOp = { op: "derive", name: op.name, func: op.func as WindowFunc, partitionBy: op.partitionBy };
  if (op.expr !== undefined) spec.expr = evaluator.key(op.expr);
  if (order !== undefined) {
    spec.orderBy = order.field;
    // 降序、或协议里写了方向（含显式 asc）就按它；没写方向的升序键不传 orderDesc，让 rank/denseRank 取默认的降序。
    if (order.desc || order.direction !== undefined) spec.orderDesc = order.desc;
  }
  if (op.offset !== undefined) spec.offset = op.offset;
  return spec;
}
