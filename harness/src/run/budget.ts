// 运行预算：一次运行最多跑多少轮、用多少 token、跑多久。超了就停，运行标成失败，错误码说明是哪一种用完了。
// 预算从三处来——平台硬上限、会话缺省、命令上的覆盖——每一项取最严的（见 resolveBudget）。
// 检查的时机跟着 pi SDK 能给的信号走：SDK 没有在两轮之间停下的钩子，所以轮次在下一次模型调用开始时拦住
// （这一次调用不再发出），词元在上一次调用结束时拦住，时长由定时器看守。三类超限都在这里判定，路由只管执行。

import type { BudgetVerdict, RunBudget } from "../command/types.ts";
import type { RunTurn } from "../session/session-like.ts";

export const BUDGET_FIELDS = ["maxTurns", "maxTokens", "maxDurationMs"] as const;

/** 哪一项预算用完对应的错误码。会话自己报 budget_exhausted 却没说是哪一项时，仍记 BUDGET_EXHAUSTED。 */
export const BUDGET_ERROR_CODES: Readonly<Record<BudgetVerdict["kind"], string>> = {
  turns: "BUDGET_TURNS_EXHAUSTED",
  tokens: "BUDGET_TOKENS_EXHAUSTED",
  time: "BUDGET_TIME_EXHAUSTED",
};

/** 到现在为止这次运行用了多少：几次模型调用、多少输入与输出的 token。 */
export interface RunUsage {
  turns: number;
  inputTokens: number;
  outputTokens: number;
}

/** 三处来源取最严：每一项取给出的里面最小的；三处都没给出的那一项不限。 */
export function resolveBudget(...sources: Array<RunBudget | undefined>): RunBudget {
  const budget: RunBudget = {};
  for (const field of BUDGET_FIELDS) {
    const values = sources.flatMap((source) => (source?.[field] === undefined ? [] : [source[field]]));
    if (values.length > 0) budget[field] = Math.min(...values);
  }
  return budget;
}

export function budgetMessage(verdict: BudgetVerdict): string {
  if (verdict.kind === "turns") return `轮次预算用完：最多 ${verdict.limit} 次模型调用，第 ${verdict.used + 1} 次被拦下`;
  if (verdict.kind === "tokens") return `词元预算用完：上限 ${verdict.limit}，已经用了 ${verdict.used}`;
  return `时长预算用完：上限 ${verdict.limit} 毫秒，已经跑了 ${verdict.used} 毫秒`;
}

/**
 * 一次运行的预算守卫。会话每开始、每结束一次模型调用都报到 report，路由拿它返回的判定去停运行。
 * 上限是“最多”：刚好等于上限不算超。
 */
export class BudgetGuard {
  readonly budget: RunBudget;
  readonly usage: RunUsage = { turns: 0, inputTokens: 0, outputTokens: 0 };
  /** 第一项用完的预算；定下来之后不再改。 */
  verdict: BudgetVerdict | undefined;
  private readonly now: () => number;
  private readonly startedAt: number;

  constructor(budget: RunBudget, now: () => number) {
    this.budget = budget;
    this.now = now;
    this.startedAt = now();
  }

  /** 截止时间，写进运行作用域：过了它，平台调用应当拒绝。没有时长预算就没有截止时间。 */
  deadline(): number | undefined {
    return this.budget.maxDurationMs === undefined ? undefined : this.startedAt + this.budget.maxDurationMs;
  }

  /** 按时钟离上限还差多少毫秒，最少 0。没有时长预算返回 undefined。定时器据此决定下一次何时再看。 */
  remainingMs(): number | undefined {
    if (this.budget.maxDurationMs === undefined) return undefined;
    return Math.max(0, this.budget.maxDurationMs - (this.now() - this.startedAt));
  }

  /** 记下这次调用的进度并检查三项预算。返回第一项用完的预算；都没超返回 undefined。 */
  report(turn: RunTurn): BudgetVerdict | undefined {
    if (this.verdict) return this.verdict;
    if (turn.phase === "start") {
      // 轮次在下一轮开始之前拦住：这一下不被允许，不再往上数，所以 used 是已经放行的次数。
      if (this.budget.maxTurns !== undefined && this.usage.turns + 1 > this.budget.maxTurns) {
        return this.stop({ kind: "turns", limit: this.budget.maxTurns, used: this.usage.turns });
      }
      this.usage.turns += 1;
    } else {
      this.usage.inputTokens += turn.usage.input;
      this.usage.outputTokens += turn.usage.output;
      const used = this.usage.inputTokens + this.usage.outputTokens;
      if (this.budget.maxTokens !== undefined && used > this.budget.maxTokens) return this.stop({ kind: "tokens", limit: this.budget.maxTokens, used });
    }
    return this.checkTime();
  }

  /** 只检查时长。定时器到点时用；时钟由构造参数给出，所以注入的时钟不动时定时器不会误判。 */
  checkTime(): BudgetVerdict | undefined {
    if (this.verdict) return this.verdict;
    const elapsed = this.now() - this.startedAt;
    if (this.budget.maxDurationMs !== undefined && elapsed > this.budget.maxDurationMs) return this.stop({ kind: "time", limit: this.budget.maxDurationMs, used: elapsed });
    return undefined;
  }

  private stop(verdict: BudgetVerdict): BudgetVerdict {
    this.verdict = verdict;
    return verdict;
  }
}
