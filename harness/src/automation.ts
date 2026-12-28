// 自动化入口：巡检、定时任务与用户命令走同一条路——先成为命令、先落日志再准入。
// 幂等键由自动化标识与触发标识拼成：调度器重复投递同一次触发（至少一次语义）只会执行一次。
// 来源记为 system：门禁据此知道这一轮没有用户的直接授权。

import type { CommandInput, Subject } from "./command/types.ts";

export interface AutomationTrigger {
  automationId: string;
  /** 一次触发的标识，由调度器生成；同一次触发重投时保持不变。 */
  triggerId: string;
  sessionId: string;
  content: string;
  subject: Subject;
  expiresAt?: number;
  traceId?: string;
}

export function automationKey(automationId: string, triggerId: string): string {
  return `automation:${automationId}:${triggerId}`;
}

export function automationCommand(trigger: AutomationTrigger): CommandInput {
  return {
    sessionId: trigger.sessionId,
    content: trigger.content,
    idempotencyKey: automationKey(trigger.automationId, trigger.triggerId),
    subject: trigger.subject,
    source: "system",
    ...(trigger.expiresAt === undefined ? {} : { expiresAt: trigger.expiresAt }),
    ...(trigger.traceId === undefined ? {} : { traceId: trigger.traceId }),
  };
}
