// 引擎的上限：一次运行受哪些数字约束，以及行数、单元格、字节、调用次数、节点、并发、时长的把关。
//
// 原则是“协议声明只能更严”：buildLimits 在协议策略、平台策略、默认值之间逐项取最小的。
// 把关分几处：MemoryAccountant 在每个产出表格的步骤之后算行数、单元格、字节；CallCounter 在每次数据源或
// 出站调用之前计数；Gate 限制同时在跑的步骤数；armRun 与 armStep 分别看住整次运行的总时长与单个步骤的时限。
// 超限抛 DspError（LIMIT），错误里附修复建议。

import type { DspError } from "../core/errors.ts";
import type { Table } from "../core/table.ts";
import { DEFAULT_LIMITS } from "../core/types.ts";
import type { JsonValue, Limits } from "../core/types.ts";
import type { Plan, ResolvedPolicies } from "../protocol/plan.ts";
import { dspError } from "./trace.ts";
import type { AbortCause, Where } from "./trace.ts";

export const PUSH_DOWN_HINT = "把计算下推到数据源；同一数据源的表并成一条 SQL";
export const FEWER_STEPS_HINT = "减少步骤数";

/** 值是否为表格。按结构判断（columns 与 rows 都是数组），不依赖表格是怎么构造出来的。 */
export function isTable(value: unknown): value is Table {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as { columns?: unknown; rows?: unknown };
  return Array.isArray(candidate.columns) && Array.isArray(candidate.rows);
}

/** 造一个上限错误（LIMIT）。 */
export function limitError(message: string, hint: string, where: Where = {}, detail?: JsonValue): DspError {
  return dspError("LIMIT", message, hint, where, detail);
}

/** 若干候选里取最严的（最小的正有限数）；无效的候选忽略。 */
function tighter(...candidates: Array<number | undefined>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0 && candidate < best) best = candidate;
  }
  return Math.floor(best);
}

/**
 * 协议声明与平台策略取更严者。协议策略里没有的项用平台值，再没有用默认值。
 * 计划提供 timeoutMs、maxRows（按单源行数处理）、maxDbCalls、maxHttpCalls、maxNodes、maxConcurrency；
 * maxRowsInMemory、maxCells、maxBytes 只来自平台与默认值。
 */
export function buildLimits(plan: Plan, platform: Partial<Limits> = {}): Limits {
  const declared = (plan.policies ?? {}) as Partial<ResolvedPolicies>;
  const defaults = DEFAULT_LIMITS;
  return Object.freeze({
    timeoutMs: tighter(declared.timeoutMs, platform.timeoutMs, defaults.timeoutMs),
    maxRowsPerSource: tighter(declared.maxRows, platform.maxRowsPerSource, defaults.maxRowsPerSource),
    maxRowsInMemory: tighter(platform.maxRowsInMemory, defaults.maxRowsInMemory),
    maxCells: tighter(platform.maxCells, defaults.maxCells),
    maxBytes: tighter(platform.maxBytes, defaults.maxBytes),
    maxDbCalls: tighter(declared.maxDbCalls, platform.maxDbCalls, defaults.maxDbCalls),
    maxHttpCalls: tighter(declared.maxHttpCalls, platform.maxHttpCalls, defaults.maxHttpCalls),
    maxNodes: tighter(declared.maxNodes, platform.maxNodes, defaults.maxNodes),
    maxConcurrency: tighter(declared.maxConcurrency, platform.maxConcurrency, defaults.maxConcurrency),
  });
}

// ───────────── 时长与并发 ─────────────

/** 整次运行的中止源。 */
export interface RunAbort {
  /** 目前根控制器被中止的原因；没有中止时为 undefined。 */
  cause(): AbortCause | undefined;
  /** 运行结束时调用：摘掉监听与计时器。 */
  dispose(): void;
}

/**
 * 把取消信号与总超时接到根控制器上。到时中止 root，调用方再把 root 的中止传给每个在跑的步骤。
 * timedOut 在总超时到点、且此前没有被取消时调用，由它造出 TIMEOUT 的中止原因。
 */
export function armRun(root: AbortController, signal: AbortSignal | undefined, totalMs: number, timedOut: () => void): RunAbort {
  let cause: AbortCause | undefined;
  const onAbort = (): void => {
    cause ??= "signal";
    root.abort(signal?.reason);
  };
  const onTimeout = (): void => {
    if (cause === undefined) {
      cause = "timeout";
      timedOut();
    }
  };
  if (signal !== undefined) {
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  const timer = root.signal.aborted ? undefined : setTimeout(onTimeout, totalMs);
  return {
    cause: () => cause,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

/** 一次步骤尝试的时限与中止。 */
export interface StepArm {
  /** 给工具的信号：步骤到时限，或整次运行被中止时中止。 */
  readonly signal: AbortSignal;
  /** 被中止时拒绝的 promise，用来与工具的结果赛跑：到时即抛，不等不理会信号的组件。 */
  readonly aborted: Promise<never>;
  /** 步骤到时限时的中止原因。 */
  readonly timeoutError: DspError;
  /** 这次尝试是否因自己的时限被中止。 */
  timedOut(): boolean;
  /** 尝试结束时调用：停掉计时器，不再跟随根控制器。 */
  dispose(): void;
}

/**
 * 给一次步骤尝试布防：根控制器被中止（取消、总超时、别的步骤让整次运行失败）时跟着中止；
 * 到了步骤的时限也中止，原因是一个带步骤的 TIMEOUT 错误。
 */
export function armStep(root: AbortSignal, timeoutMs: number, where: Where): StepArm {
  const controller = new AbortController();
  const onRootAbort = (): void => {
    controller.abort(root.reason);
  };
  root.addEventListener("abort", onRootAbort);
  let timedOut = false;
  const timeoutError = dspError(
    "TIMEOUT",
    `步骤 "${where.stepId ?? ""}" 超过 ${timeoutMs} 毫秒仍未完成`,
    "缩小这一步的取数范围、把计算下推到数据源，或给步骤声明更长的 timeoutMs",
    where,
  );
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(timeoutError);
  }, timeoutMs);
  const aborted = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  aborted.catch(() => undefined);
  if (root.aborted) onRootAbort();
  return {
    signal: controller.signal,
    aborted,
    timeoutError,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      root.removeEventListener("abort", onRootAbort);
    },
  };
}

/** 步骤并发闸门：同时在跑的步骤数不超过上限。先到先得，所以就绪的步骤按声明顺序启动。 */
export class Gate {
  private free: number;
  private readonly queue: Array<() => void> = [];

  constructor(limit: number) {
    this.free = Math.max(1, Math.floor(limit));
  }

  /** 取一个名额；没有空位时排队，等 release 来解。 */
  acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next !== undefined) next();
    else this.free++;
  }
}

// ───────────── 内存与调用次数 ─────────────

function valueBytes(value: unknown): number {
  switch (typeof value) {
    case "string":
      return value.length * 2;
    case "number":
      return 8;
    case "boolean":
      return 4;
    default:
      return 16;
  }
}

/** 一张表的行数、单元格数（行数 × 列数）与估算字节数（字符串按 UTF-16 长度乘 2，数值 8，布尔 4，其余 16）。 */
export function measureTable(table: Table): { rows: number; cells: number; bytes: number } {
  const names = table.columns.map((column) => column.name);
  const first = table.rows[0];
  if (names.length === 0 && first !== undefined) names.push(...Object.keys(first));
  let bytes = 0;
  for (const row of table.rows) {
    for (const name of names) bytes += valueBytes(row[name]);
  }
  return { rows: table.rows.length, cells: table.rows.length * names.length, bytes };
}

interface Accounted {
  rows: number;
  cells: number;
  bytes: number;
  truncated: boolean;
}

/** 一次运行内的内存核算。 */
export class MemoryAccountant {
  private readonly limits: Limits;
  private readonly seen = new WeakMap<object, Accounted>();
  private rows = 0;
  private cells = 0;
  private bytes = 0;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  usage(): { rows: number; cells: number; bytes: number } {
    return { rows: this.rows, cells: this.cells, bytes: this.bytes };
  }

  /**
   * 核算一个产物，只管表格。同一张表（同一个对象）只记一次，工具先调过 Runtime.account 的不会重复计。
   * 行数只累计未截断的表（截断的表已按单源上限裁过）；单元格与字节对所有的表都累计。
   */
  account(value: unknown, truncated: boolean, where: Where = {}): void {
    if (!isTable(value)) return;
    const previous = this.seen.get(value);
    if (previous !== undefined) {
      if (previous.truncated !== truncated) {
        this.rows += truncated ? -previous.rows : previous.rows;
        previous.truncated = truncated;
      }
      return;
    }
    const size = measureTable(value);
    this.seen.set(value, { ...size, truncated });
    if (!truncated) this.rows += size.rows;
    this.cells += size.cells;
    this.bytes += size.bytes;
    const { maxRowsInMemory, maxCells, maxBytes } = this.limits;
    if (this.rows > maxRowsInMemory) {
      throw limitError(
        `内存表行数超过上限：本步 ${size.rows} 行，累计 ${this.rows} 行，上限 ${maxRowsInMemory} 行`,
        PUSH_DOWN_HINT,
        where,
        { metric: "rows", used: this.rows, limit: maxRowsInMemory },
      );
    }
    if (this.cells > maxCells) {
      throw limitError(
        `内存表单元格数超过上限：本步 ${size.cells} 个，累计 ${this.cells} 个，上限 ${maxCells} 个`,
        PUSH_DOWN_HINT,
        where,
        { metric: "cells", used: this.cells, limit: maxCells },
      );
    }
    if (this.bytes > maxBytes) {
      throw limitError(
        `内存表字节数超过上限：本步约 ${size.bytes} 字节，累计约 ${this.bytes} 字节，上限 ${maxBytes} 字节`,
        PUSH_DOWN_HINT,
        where,
        { metric: "bytes", used: this.bytes, limit: maxBytes },
      );
    }
  }
}

/** 一次运行内的数据源调用与出站调用计数。超过上限的这一次调用被拒绝。 */
export class CallCounter {
  private readonly limits: Limits;
  private db = 0;
  private http = 0;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  get dbCalls(): number {
    return this.db;
  }

  get httpCalls(): number {
    return this.http;
  }

  countDbCall(where: Where = {}): void {
    if (this.db + 1 > this.limits.maxDbCalls) {
      throw limitError(
        `数据源调用次数超过上限：第 ${this.db + 1} 次调用被拒绝，上限 ${this.limits.maxDbCalls} 次`,
        FEWER_STEPS_HINT,
        where,
        { kind: "db", used: this.db, limit: this.limits.maxDbCalls },
      );
    }
    this.db++;
  }

  countHttpCall(where: Where = {}): void {
    if (this.http + 1 > this.limits.maxHttpCalls) {
      throw limitError(
        `出站调用次数超过上限：第 ${this.http + 1} 次调用被拒绝，上限 ${this.limits.maxHttpCalls} 次`,
        FEWER_STEPS_HINT,
        where,
        { kind: "http", used: this.http, limit: this.limits.maxHttpCalls },
      );
    }
    this.http++;
  }
}
