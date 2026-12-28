// 命令记录与事件的构造、校验。纯函数，不含状态。
import { byteSize, type InboxLimits } from "../session/inbox.ts";
import {
  CommandError,
  STATUS_EVENT,
  previewOf,
  TERMINAL_STATUSES,
  type CommandEvent,
  type CommandEventType,
  type CommandInput,
  type CommandRecord,
  type CommandStatus,
  type DeliveryMode,
  type DispatchReceipt,
  type RunBudget,
  type Subject,
} from "./types.ts";

export function statusEvent(status: CommandStatus): CommandEventType {
  return STATUS_EVENT[status];
}

export interface EventExtra {
  runId?: string;
  status?: CommandStatus;
  errorCode?: string;
  errorMessage?: string;
}

/** 由命令记录生成事件内容。游标由存储分配。 */
export function commandEvent(type: CommandEventType, command: CommandRecord, timestamp: number, extra: EventExtra = {}): Omit<CommandEvent, "cursor"> {
  return {
    type,
    sessionId: command.sessionId,
    commandId: command.commandId,
    timestamp,
    runId: extra.runId ?? command.runId,
    attachedRunId: command.attachedRunId,
    status: extra.status ?? command.status,
    revision: command.revision,
    errorCode: extra.errorCode,
    errorMessage: extra.errorMessage,
    idempotencyKey: command.idempotencyKey,
    source: command.source,
    delivery: command.delivery,
    acceptedAt: command.acceptedAt,
    preview: previewOf(command.content),
  };
}

export function interruptedNote(message: string): { errorCode: string; errorMessage: string } {
  return { errorCode: "RUN_INTERRUPTED", errorMessage: message };
}

export function cancelledNote(message: string): { errorCode: string; errorMessage: string } {
  return { errorCode: "CANCELLED", errorMessage: message };
}

/** 还在等空闲的下一轮命令。 */
export function isWaiting(record: CommandRecord): boolean {
  return record.delivery === "next_turn" && (record.status === "accepted" || record.status === "queued");
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function makeRecord(input: CommandInput, delivery: DeliveryMode, commandId: string, now: number): CommandRecord {
  return {
    commandId,
    sessionId: input.sessionId,
    content: input.content,
    idempotencyKey: input.idempotencyKey,
    subject: { subjectId: input.subject.subjectId, tenantId: input.subject.tenantId, roles: [...input.subject.roles] },
    delivery,
    source: input.source ?? "user",
    traceId: input.traceId,
    status: "accepted",
    revision: 0,
    acceptedAt: now,
    expiresAt: input.expiresAt,
    ...(input.budget ? { budget: pickBudget(input.budget) } : {}),
  };
}

/** 只留下认识的三项，并取副本：命令上的预算进了账本，别把调用方的其它字段一并带进去。 */
export function pickBudget(budget: RunBudget): RunBudget {
  return {
    ...(budget.maxTurns !== undefined ? { maxTurns: budget.maxTurns } : {}),
    ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
    ...(budget.maxDurationMs !== undefined ? { maxDurationMs: budget.maxDurationMs } : {}),
  };
}

/** 预算的各项必须是正整数：0 轮、0 毫秒的运行没有意义，小数与负数更不行。 */
export function validateBudget(budget: RunBudget | undefined): void {
  if (budget === undefined) return;
  const invalid = (field: string): CommandError => new CommandError("INVALID_INPUT", `命令无效：预算的 ${field} 必须是正整数`);
  if (!budget || typeof budget !== "object") throw invalid("格式");
  for (const field of ["maxTurns", "maxTokens", "maxDurationMs"] as const) {
    const value = budget[field];
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) throw invalid(field);
  }
}

export function receiptOf(command: CommandRecord, idempotent: boolean, queuePosition?: number): DispatchReceipt {
  return {
    accepted: true,
    commandId: command.commandId,
    sessionId: command.sessionId,
    status: command.status,
    ...(queuePosition ? { queuePosition } : {}),
    ...(command.runId ? { runId: command.runId } : {}),
    ...(command.attachedRunId ? { attachedRunId: command.attachedRunId } : {}),
    idempotent,
  };
}

export function validateCommand(input: CommandInput, limits: InboxLimits): void {
  const invalid = (detail: string) => new CommandError("INVALID_INPUT", `命令无效：${detail}`);
  if (!input || typeof input !== "object") throw invalid("不是对象");
  if (typeof input.sessionId !== "string" || !input.sessionId.trim()) throw invalid("缺少会话标识");
  if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey || input.idempotencyKey.length > 256) {
    throw invalid("幂等键必须是非空字符串且不超过 256 个字符");
  }
  if (typeof input.content !== "string") throw invalid("正文必须是字符串");
  if (byteSize(input.content) > limits.maxTextBytes) throw invalid("正文超过长度上限");
  if (input.delivery !== undefined && !["next_turn", "steer", "follow_up"].includes(input.delivery)) throw invalid("未知的投递方式");
  if (input.source !== undefined && !["user", "api", "system"].includes(input.source)) throw invalid("未知的来源");
  if (input.expiresAt !== undefined && (!Number.isFinite(input.expiresAt) || input.expiresAt <= 0)) throw invalid("过期时间无效");
  validateBudget(input.budget);
  const subject = input.subject as Subject | undefined;
  if (!subject || typeof subject.subjectId !== "string" || !subject.subjectId) throw invalid("缺少主体");
  if (subject.tenantId !== undefined && typeof subject.tenantId !== "string") throw invalid("租户标识必须是字符串");
  if (!Array.isArray(subject.roles) || subject.roles.some((role) => typeof role !== "string")) throw invalid("角色必须是字符串数组");
}
