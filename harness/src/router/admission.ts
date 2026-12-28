// 准入单元：下一轮投递、运行中转向、跟进。
import type { AdmissionContext } from "./context.ts";
import {
  CommandError,
  isCommandError,
  submissionKey,
  type CommandInput,
  type CommandRecord,
  type DispatchReceipt,
} from "../command/types.ts";
import { cancelledNote, commandEvent, describeError, isWaiting, makeRecord, receiptOf, validateCommand } from "../command/record.ts";
import type { AgentSessionLike, SessionQueueInput } from "../session/session-like.ts";

type QueueKind = "steer" | "follow_up";

// ── 下一轮投递 ───────────────────────────────────────────────

/** 同一幂等键的在途提交合并成一次：先到的那次的结果就是后来的提交拿到的回执。 */
export function submitNextTurn(ctx: AdmissionContext, input: CommandInput): Promise<DispatchReceipt> {
  const key = submissionKey(input.sessionId, input.idempotencyKey);
  const inFlight = ctx.pending.get(key);
  if (inFlight) return inFlight.then((receipt) => ({ ...receipt, idempotent: true }));
  const operation = admitNextTurn(ctx, input);
  ctx.pending.set(key, operation);
  return operation.finally(() => {
    if (ctx.pending.get(key) === operation) ctx.pending.delete(key);
  });
}

async function admitNextTurn(ctx: AdmissionContext, input: CommandInput): Promise<DispatchReceipt> {
  const sessionId = input.sessionId;
  await ctx.ensureLoaded(sessionId);
  const existing = await ctx.findByKey(sessionId, input.idempotencyKey);
  if (existing) return replay(ctx, existing);

  await ctx.resolveSession(sessionId);
  const command = makeRecord(input, "next_turn", ctx.newId(), ctx.now());
  const duplicate = await journal(ctx, command);
  if (duplicate) return replay(ctx, duplicate);

  let position: number;
  try {
    position = ctx.inbox.enqueue(command);
  } catch (error) {
    if (isCommandError(error) && error.code === "SESSION_QUEUE_FULL") {
      await ctx.transition(command, "failed", {}, { errorCode: "SESSION_QUEUE_FULL", errorMessage: describeError(error) });
    }
    throw error;
  }
  await ctx.transition(command, "queued", { queuedAt: ctx.now() });
  void ctx.drain(sessionId).catch(() => undefined);
  return receiptOf(ctx.current(command), false, position);
}

/** 已有的同键命令：返回它的回执；它还在等空闲时顺手触发一次排空。 */
function replay(ctx: AdmissionContext, existing: CommandRecord): DispatchReceipt {
  if (isWaiting(existing)) void ctx.drain(existing.sessionId).catch(() => undefined);
  return receiptOf(existing, true, ctx.inbox.positionOf(existing.sessionId, existing.commandId) || undefined);
}

/**
 * 先落日志再准入：日志写成功之后命令才可能被执行。
 * 同一幂等键已被写入时（例如另一个实例抢先一步）返回已有的那条命令。
 */
async function journal(ctx: AdmissionContext, command: CommandRecord): Promise<CommandRecord | undefined> {
  try {
    await ctx.deps.store.appendCommand(command);
  } catch (error) {
    const existing = await ctx.findByKey(command.sessionId, command.idempotencyKey);
    if (!existing) throw error;
    return existing;
  }
  ctx.remember(command);
  await ctx.events().publish(commandEvent("command_accepted", command, ctx.now()));
  return undefined;
}

// ── 转向与跟进 ────────────────────────────────────────────────

/** 转向与跟进不进收件箱：它们必须附着一个正在进行的运行。 */
export async function attach(ctx: AdmissionContext, input: CommandInput, kind: QueueKind): Promise<DispatchReceipt> {
  validateCommand(input, ctx.inbox.limits);
  const sessionId = input.sessionId;
  await ctx.ensureLoaded(sessionId);
  const existing = await ctx.findByKey(sessionId, input.idempotencyKey);
  if (existing) return receiptOf(existing, true);

  const session = await ctx.resolveSession(sessionId);
  const active = ctx.runs.activeOf(sessionId);
  if (!active || session.getActiveRunId() !== active.runId) {
    throw new CommandError(
      kind === "steer" ? "STEER_REQUIRES_RUNNING_SESSION" : "FOLLOW_UP_REQUIRES_RUNNING_SESSION",
      kind === "steer" ? "转向要求会话正在运行" : "跟进要求会话正在运行",
    );
  }
  const command = makeRecord(input, kind, ctx.newId(), ctx.now());
  command.attachedRunId = active.runId;
  const duplicate = await journal(ctx, command);
  if (duplicate) return receiptOf(duplicate, true);

  const dispatching = await ctx.transition(command, "dispatching");
  if (dispatching.status !== "dispatching") return receiptOf(dispatching, false);
  try {
    await deliverQueued(ctx, dispatching, session, kind);
    return receiptOf(ctx.current(command), false);
  } catch (error) {
    const message = describeError(error);
    await ctx.transition(ctx.current(command), "failed", {}, { errorCode: "DELIVERY_FAILED", errorMessage: message });
    throw new CommandError("DELIVERY_FAILED", `投递失败：${message}`, { cause: error });
  }
}

/** 把转向或跟进交给会话排队。没被消费就被丢弃时，召回成一条等空闲的下一轮命令。 */
async function deliverQueued(ctx: AdmissionContext, command: CommandRecord, session: AgentSessionLike, kind: QueueKind): Promise<void> {
  let recall: Promise<void> | undefined;
  const recalled = (): Promise<void> => (recall ??= recallQueued(ctx, command));
  const deliver = kind === "steer"
    ? (input: SessionQueueInput) => session.steer(input)
    : (input: SessionQueueInput) => session.followUp(input);
  try {
    const result = await deliver({
      content: command.content,
      expectedRunId: command.attachedRunId ?? "",
      onConsumed: async () => {
        ctx.inbox.remove(command.sessionId, command.commandId);
        await ctx.transition(command, "completed");
      },
      // 会话可以不等这个回调：这里接住错误，由下面 await recall 时重新抛出。
      onCancelled: () => recalled().catch(() => undefined),
    });
    if (recall) await recall;
    else if (ctx.current(command).status === "dispatching") {
      await ctx.transition(command, result === "handled" ? "completed" : "delivered");
    }
  } catch (error) {
    const message = describeError(error);
    // 会话正在停止：这不是失败，按召回处理。
    if (recall || /cancelled|canceled|stopping|abort/i.test(message)) {
      await recalled();
      return;
    }
    throw error;
  }
}

async function recallQueued(ctx: AdmissionContext, command: CommandRecord): Promise<void> {
  // 所附着的运行已被中止：没有可以回去的对话，按取消处理。
  if (!command.attachedRunId || !ctx.runs.isCurrent(command.attachedRunId)) {
    await ctx.transition(command, "cancelled", {}, cancelledNote("所附着的运行已被中止"));
    return;
  }
  const queued = await ctx.transition(command, "queued", { delivery: "next_turn", queuedAt: ctx.now() });
  if (queued.status !== "queued") return;
  ctx.inbox.unshift(queued);
  void ctx.drain(command.sessionId).catch(() => undefined);
}
