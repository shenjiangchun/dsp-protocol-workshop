/**
 * 可观测的评估口（决策 D49）：统计三个口径——脚本占比、formula 超限率、同源未合并告警数。
 * 口径定义：
 *   · 脚本占比：生效中的服务里含 script 步骤的占比（facts.usesScript）；
 *   · formula 超限率：近 7 天（默认）调用记录里，formula 步骤执行次数中被截断的占比；
 *   · 同源未合并告警数：生效版本的计划里 SAME_SOURCE_JOIN 告警（决策 D02）的条数。
 * 超过阈值就重新评估约束：这里只出数字，阈值判断与后续动作由评审流程决定。
 */
import type { CallRecord } from "../../monitor/types.ts";
import type { Plan } from "../../protocol/plan.ts";
import { ruleOf } from "../../protocol/index.ts";
import type { ConsoleState } from "./state.ts";

export interface AssessStats {
  /** 生效中的服务数。 */
  activeServices: number;
  /** 生效服务里含 script 步骤的个数与占比（0 到 1）。 */
  scriptServices: number;
  scriptShare: number;
  /** 统计窗口内（天）formula 步骤的执行次数与被截断的次数、占比。 */
  windowDays: number;
  formulaExecutions: number;
  formulaTruncated: number;
  formulaTruncatedRate: number;
  /** 生效版本里 SAME_SOURCE_JOIN 告警的条数。 */
  sameSourceWarnings: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 统计三个口径。窗口默认 7 天。 */
export async function assessStats(state: ConsoleState, days = 7): Promise<AssessStats> {
  const registry = state.runtime.registry;
  const services = await registry.listServices();
  const plans = new Map<string, Plan>();
  let activeServices = 0;
  for (const service of services) {
    if (!service.enabled || service.activeVersion === undefined) continue;
    activeServices += 1;
    try {
      const resolved = await registry.resolveActive(service.id);
      if (resolved !== undefined) plans.set(service.id, resolved.plan);
    } catch {
      // 激活信息读不到的不计
    }
  }
  const scriptServices = [...plans.values()].filter((plan) => plan.facts.usesScript).length;
  const sameSourceWarnings = [...plans.values()].reduce((sum, plan) => sum + plan.facts.warnings.filter((warning) => ruleOf(warning) === "SAME_SOURCE_JOIN").length, 0);

  const from = new Date(state.now().getTime() - days * DAY_MS).toISOString();
  const records = await state.runtime.ports.monitorStore.query({ from, limit: 10_000 });
  let formulaExecutions = 0;
  let formulaTruncated = 0;
  for (const record of records) {
    formulaExecutions += formulaStepCount(record, plans.get(record.serviceId), (meta) => {
      if (meta.truncated === true) formulaTruncated += 1;
    });
  }
  return {
    activeServices,
    scriptServices,
    scriptShare: activeServices === 0 ? 0 : scriptServices / activeServices,
    windowDays: days,
    formulaExecutions,
    formulaTruncated,
    formulaTruncatedRate: formulaExecutions === 0 ? 0 : formulaTruncated / formulaExecutions,
    sameSourceWarnings,
  };
}

/** 一次调用里的 formula 步骤执行次数；每执行一次回调一次（被截断与否在那里计）。 */
function formulaStepCount(record: CallRecord, plan: Plan | undefined, each: (meta: CallRecord["steps"][string]) => void): number {
  let count = 0;
  for (const [stepId, meta] of Object.entries(record.steps)) {
    if (plan?.stepIndex[stepId]?.tool !== "formula") continue;
    count += 1;
    each(meta);
  }
  return count;
}

/** /console/api/assess 的处理函数。 */
export async function assess(state: ConsoleState, query: Record<string, string | string[]>): Promise<AssessStats> {
  const days = typeof query.days === "string" ? Number(query.days) : 7;
  return assessStats(state, Number.isFinite(days) && days > 0 ? days : 7);
}
