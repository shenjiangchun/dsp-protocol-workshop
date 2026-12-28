// 执行单元：排空收件箱、启动运行、结算、取消、关闭。
// 多节点时每一步都在会话的运行租约之下进行（见 leases.ts）：拿到租约才执行，执行中续租，丢了租约就停手。
import {
  CommandError,
  TERMINAL_STATUSES,
  isCommandError,
  type BudgetVerdict,
  type CancelReceipt,
  type CommandRecord,
  type CommandStatus,
} from "../command/types.ts";
import { cancelledNote, commandEvent, describeError, interruptedNote } from "../command/record.ts";
import type { RunHandle } from "../run/registry.ts";
import { runWithScope } from "../run/scope.ts";
import { BUDGET_ERROR_CODES, BudgetGuard, budgetMessage, resolveBudget } from "../run/budget.ts";
import type { AgentSessionLike, RunOutcome } from "../session/session-like.ts";
import type { ExecutorContext } from "./context.ts";
import { NO_LEASE, acquireLease, pickUpRemote, type HeldLease } from "./leases.ts";
import { restoreSession } from "./recovery.ts";

const OUTCOME_STATUS: Readonly<Record<RunOutcome["kind"], CommandStatus>> = {
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted",
  budget_exhausted: "failed",
};

// ── 排空收件箱 ───────────────────────────────────────────────

/** 同一会话的排空单飞：已有排空在进行就复用它。 */
export function drain(ctx: ExecutorContext, sessionId: string): Promise<void> {
  const inFlight = ctx.draining.get(sessionId);
  if (inFlight) return inFlight;
  const operation = drainLoop(ctx, sessionId).finally(() => {
    if (ctx.draining.get(sessionId) === operation) ctx.draining.delete(sessionId);
  });
  ctx.draining.set(sessionId, operation);
  return operation;
}

/**
 * 逐条取出队首命令执行。会话有活动运行时停下，等运行结算时再被触发。
 * 多节点时每一条命令都在会话的租约之下执行：拿不到租约就留给持有它的节点，隔一会儿再试。
 */
export async function drainLoop(ctx: ExecutorContext, sessionId: string): Promise<void> {
  for (;;) {
    if (ctx.isClosing()) return;
    // 多节点时收件箱可能漏掉别的节点排进来的命令：空了就回账本看一眼。
    if (!ctx.inbox.peek(sessionId) && ctx.leases) await pickUpRemote(ctx, sessionId);
    const next = ctx.inbox.peek(sessionId);
    // 会话有活动运行时停下：当前运行落定之后，启动它的那个循环会接着排空。
    if (!next || ctx.runs.activeOf(sessionId)) return;
    const lease = await acquireLease(ctx, sessionId, next.commandId);
    if (!lease) return;
    try {
      // 持有租约：先把账本对齐。接手了一份到期的租约时，运行中的命令在这里被标成中断，不重放；
      // 别的节点排进来的命令也在这里收下。单节点没有别人改账本，不用对齐。
      if (ctx.leases) await restoreSession(ctx, sessionId, "takeover");
      const head = ctx.inbox.peek(sessionId);
      if (!head) return;
      if (await runHead(ctx, sessionId, head, lease)) continue;
      return;
    } finally {
      await lease.release();
    }
  }
}

/** 处理队首的一条命令。返回 true 表示接着看下一条，false 表示这次排空到此为止。 */
async function runHead(ctx: ExecutorContext, sessionId: string, next: CommandRecord, lease: HeldLease): Promise<boolean> {
  const command = ctx.current(next);
  if (TERMINAL_STATUSES.has(command.status)) {
    ctx.inbox.remove(sessionId, command.commandId);
    return true;
  }
  if (await recoverStranded(ctx, command)) return true;
  if (isExpired(command, ctx.now())) {
    ctx.inbox.remove(sessionId, command.commandId);
    await ctx.transition(command, "expired", {}, { errorCode: "EXPIRED", errorMessage: "命令在执行之前已过期" });
    return true;
  }
  let session: AgentSessionLike;
  try {
    session = await ctx.resolveSession(sessionId);
  } catch (error) {
    // 会话确定不存在：命令永远无法执行，标记失败。
    // 其它原因（例如读会话时存储暂时不可用）：命令留在队首，下次排空时再试。
    if (!isCommandError(error) || error.code !== "SESSION_NOT_FOUND") {
      ctx.lastError.set(sessionId, isCommandError(error) ? error.code : "SESSION_UNAVAILABLE");
      throw error;
    }
    ctx.inbox.remove(sessionId, command.commandId);
    await ctx.transition(command, "failed", {}, { errorCode: "SESSION_UNAVAILABLE", errorMessage: describeError(error) });
    return true;
  }
  if (session.isRunning()) return false;
  ctx.inbox.remove(sessionId, command.commandId);
  await executeRun(ctx, command, session, lease);
  return true;
}

/**
 * 队首命令在账本里已是分发中或运行中，本进程却没有存活的运行持有它。
 * 这是启动阶段出错留下的（例如写入成功但应答丢失），按恢复规则处理。
 */
async function recoverStranded(ctx: ExecutorContext, command: CommandRecord): Promise<boolean> {
  if (!command.runId || ctx.runs.isCurrent(command.runId)) return false;
  if (command.status === "dispatching") {
    await ctx.transition(command, "queued", { runId: undefined, queuedAt: ctx.now() });
    return true;
  }
  if (command.status === "running") {
    ctx.inbox.remove(command.sessionId, command.commandId);
    await ctx.transition(command, "interrupted", {}, interruptedNote("运行在启动阶段中断，没有被执行"));
    return true;
  }
  return false;
}

// ── 运行 ─────────────────────────────────────────────────────

/** 启动一次运行并等它真正落定。整轮结束以会话的 prompt 落定为准，不看第一个结束事件。 */
export async function executeRun(ctx: ExecutorContext, command: CommandRecord, session: AgentSessionLike, lease: HeldLease = NO_LEASE): Promise<void> {
  const runId = ctx.newId();
  const controller = new AbortController();
  try {
    ctx.runs.begin({ runId, sessionId: command.sessionId, commandId: command.commandId, subject: command.subject, now: ctx.now() });
  } catch (error) {
    if (isCommandError(error) && error.code === "SESSION_BUSY") {
      // 判定空闲与登记之间有运行插进来：放回队首，由那个运行的循环接着处理。
      ctx.inbox.unshift(command);
      return;
    }
    throw error;
  }
  // 取消可以发生在启动之前的任何一步：先登记中止器，再写状态。
  ctx.aborters.set(runId, controller);
  try {
    await runCommand(ctx, command, session, runId, controller, lease);
  } finally {
    ctx.aborters.delete(runId);
    // runCommand 正常返回时运行已经结算；这里只兜住它在结算之前抛出异常的情形。
    if (ctx.runs.isCurrent(runId)) ctx.runs.finish(runId);
  }
}

async function runCommand(ctx: ExecutorContext, command: CommandRecord, session: AgentSessionLike, runId: string, controller: AbortController, lease: HeldLease): Promise<void> {
  let running: CommandRecord;
  try {
    const dispatched = await ctx.transition(command, "dispatching", { runId });
    if (dispatched.status !== "dispatching" || dispatched.runId !== runId) {
      // 被并发改写（例如刚被取消）：保持它已写入的终态。
      // 已写成分发中、却不是这次运行持有的（写入成功但应答丢失）：放回队首，由排空循环按规则处理。
      if (dispatched.status === "dispatching") ctx.inbox.unshift(dispatched);
      return;
    }
    running = await ctx.transition(dispatched, "running");
    // 登记运行与写下 running 之间命令可能被取消：取消之后不再启动。
    if (running.status !== "running" || running.runId !== runId) return;
    // 续租在启动之前就失败了：不再启动。命令已经记成运行中，按租约丢失了结。
    if (!lease.held) {
      await ctx.leaseLost(command.sessionId, command.commandId);
      return;
    }
    await ctx.events().publish(commandEvent("run_started", running, ctx.now(), { runId }));
  } catch (error) {
    // 运行还没有真正开始，没有任何副作用：放回队首，下次排空时重来。
    ctx.inbox.unshift(command);
    throw error;
  }
  await runWithinBudget(ctx, running, session, runId, controller);
}

/** 在预算之内跑完这次运行并落账。预算用完的那一次，不管会话最后报的是什么，都记成预算耗尽。 */
async function runWithinBudget(ctx: ExecutorContext, running: CommandRecord, session: AgentSessionLike, runId: string, controller: AbortController): Promise<void> {
  // 三处来源取最严：会话缺省、命令上的覆盖、平台硬上限。
  const guard = new BudgetGuard(resolveBudget(ctx.deps.sessionBudget?.(running.sessionId), running.budget, ctx.deps.budgetLimits), () => ctx.now());
  const stop = (): void => stopForBudget(ctx, running.sessionId, runId);
  // 时长由定时器看守：模型调用卡住、工具不返回时不会再有轮次报告，只能靠它。
  // 时钟可能比定时器粗（Windows 上一格十几毫秒）：到点时按时钟还没过上限——刚好等于上限不算超——就再等到真正过了为止。
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (guard.budget.maxDurationMs !== undefined) {
    const arm = (): void => {
      timer = setTimeout(() => (guard.checkTime() ? stop() : arm()), guard.remainingMs()! + 1);
      // 定时器不该拖住进程退出。
      timer.unref();
    };
    arm();
  }
  let outcome: RunOutcome;
  try {
    // 工具执行时从运行作用域取主体与截止时间：SDK 的工具 execute 不带调用上下文。
    outcome = await runWithScope(
      {
        runId,
        commandId: running.commandId,
        sessionId: running.sessionId,
        subject: running.subject,
        tenantId: running.subject.tenantId,
        traceId: running.traceId,
        // 凭据在运行开始时才解析，只进运行作用域。
        ...(ctx.deps.delegation ? { delegation: ctx.deps.delegation(running) } : {}),
        ...(guard.deadline() === undefined ? {} : { deadline: guard.deadline() }),
        mode: ctx.deps.mode ?? "normal",
      },
      () =>
        session.prompt({
          content: running.content,
          commandId: running.commandId,
          runId,
          subject: running.subject,
          source: running.source,
          traceId: running.traceId,
          signal: controller.signal,
          // 每次模型调用前后检查预算；超了就中止这次运行。
          onTurn: (turn) => {
            if (guard.report(turn)) stop();
          },
        }),
    );
  } catch (error) {
    outcome = { kind: "failed", errorCode: "RUN_ERROR", errorMessage: describeError(error) };
  } finally {
    clearTimeout(timer);
  }
  if (guard.verdict) outcome = { kind: "budget_exhausted", errorCode: BUDGET_ERROR_CODES[guard.verdict.kind], errorMessage: budgetMessage(guard.verdict) };
  await finishRun(ctx, running, runId, outcome, guard.verdict);
}

/** 预算用完：中止这次运行。与取消不同，终态由这次运行落定时统一写入，不另起一处写账本。 */
function stopForBudget(ctx: ExecutorContext, sessionId: string, runId: string): void {
  ctx.aborters.get(runId)?.abort();
  void ctx.resolveSession(sessionId).then((session) => session.abort("budget")).catch(() => undefined);
}

async function finishRun(ctx: ExecutorContext, running: CommandRecord, runId: string, outcome: RunOutcome, verdict?: BudgetVerdict): Promise<void> {
  // 已被取消或取代：迟到的落定一律忽略，终态以先写入的为准。
  if (!ctx.runs.isCurrent(runId)) return;
  ctx.runs.finish(runId);
  if (verdict) {
    // 先落下“为什么停”，再写终态：读模型据此说明这次运行是被哪一项预算停下的。
    await ctx.events().publish({
      ...commandEvent("run_budget_exhausted", running, ctx.now(), { runId, errorCode: BUDGET_ERROR_CODES[verdict.kind], errorMessage: budgetMessage(verdict) }),
      budget: verdict,
    });
  }
  const errorCode = outcome.errorCode ?? (outcome.kind === "budget_exhausted" ? "BUDGET_EXHAUSTED" : undefined);
  const record = await ctx.transition(running, OUTCOME_STATUS[outcome.kind], {}, { errorCode, errorMessage: outcome.errorMessage });
  await ctx.events().publish(
    commandEvent("run_finished", record, ctx.now(), { runId, errorCode: record.errorCode ?? errorCode, errorMessage: record.errorMessage }),
  );
}

/**
 * 续租失败：本节点丢了租约，不能再替这个会话写账本。停掉它的运行；
 * 命令还没有落定就标成中断。接手的节点也会这么写，条件写入保证只有一份算数；已经落定的以账本为准。
 */
export async function loseLease(ctx: ExecutorContext, sessionId: string, commandId: string): Promise<void> {
  const active = ctx.runs.activeOf(sessionId);
  if (active && active.commandId === commandId) {
    await abortRun(ctx, active, "interrupted", "运行租约丢失：本节点不再持有这个会话，运行被中止；不会自动重放");
  }
  const latest = await ctx.deps.store.readCommand(commandId);
  if (latest) ctx.remember(latest);
}

// ── 取消与关闭 ───────────────────────────────────────────────

/** 给出 commandId 时只取消那一条；否则清空收件箱并中止当前运行。 */
export async function cancel(ctx: ExecutorContext, sessionId: string, commandId?: string): Promise<CancelReceipt> {
  await ctx.ensureLoaded(sessionId);
  if (commandId !== undefined) return cancelCommand(ctx, sessionId, commandId);

  const queued = ctx.inbox.clear(sessionId);
  for (const command of queued) await ctx.transition(command, "cancelled", {}, cancelledNote("命令被取消"));
  const active = ctx.runs.activeOf(sessionId);
  if (!active) return { accepted: true, sessionId, status: "idle", cancelledQueued: queued.length };
  const status = await abortRun(ctx, active, "cancelled", "运行被取消");
  return { accepted: true, sessionId, status, commandId: active.commandId, runId: active.runId, cancelledQueued: queued.length };
}

async function cancelCommand(ctx: ExecutorContext, sessionId: string, commandId: string): Promise<CancelReceipt> {
  const command = ctx.known.get(commandId);
  if (!command) throw new CommandError("NOT_FOUND", `命令 ${commandId} 不存在`);
  if (TERMINAL_STATUSES.has(command.status)) return { accepted: true, sessionId, status: "idle", commandId, cancelledQueued: 0 };
  if (ctx.inbox.remove(sessionId, commandId)) {
    await ctx.transition(command, "cancelled", {}, cancelledNote("命令被取消"));
    return { accepted: true, sessionId, status: "cancelled", commandId, cancelledQueued: 1 };
  }
  const active = ctx.runs.activeOf(sessionId);
  if (command.runId && active?.runId === command.runId) {
    const status = await abortRun(ctx, active, "cancelled", "运行被取消");
    return { accepted: true, sessionId, status, commandId, runId: active.runId, cancelledQueued: 0 };
  }
  // 已交给会话排队、还没被消费的转向或跟进：账本先记为取消。
  // 会话队列里的那一份撤不回来时，消费时的回写会被终态挡住。
  await ctx.transition(command, "cancelled", {}, cancelledNote("转向被取消"));
  return { accepted: true, sessionId, status: "cancelled", commandId, cancelledQueued: 0 };
}

/**
 * 推进中止代数、写下终态、通知会话中止。返回最终写入的状态；
 * 命令已先到了别的终态时返回 idle。
 */
export async function abortRun(
  ctx: ExecutorContext,
  handle: RunHandle,
  status: "cancelled" | "interrupted",
  message: string,
): Promise<"cancelled" | "interrupted" | "idle"> {
  const command = ctx.known.get(handle.commandId);
  const active = ctx.runs.activeOf(handle.sessionId);
  if (active?.runId !== handle.runId) return "idle";
  // 先推进代数：此后这个运行迟到的落定都会被 isCurrent 拒绝。
  ctx.runs.abortGeneration(handle.sessionId);
  const note = status === "cancelled" ? cancelledNote(message) : interruptedNote(message);
  const record = command ? await ctx.transition(command, status, {}, note) : undefined;
  if (command) {
    await ctx.events().publish(commandEvent("run_finished", record ?? command, ctx.now(), { runId: handle.runId, errorCode: note.errorCode, errorMessage: message }));
  }
  // 附着在这个运行上、还没被消费的转向与跟进一并了结：它们没有可以回去的对话。
  for (const attached of ctx.known.values()) {
    if (attached.attachedRunId === handle.runId && !TERMINAL_STATUSES.has(attached.status)) {
      await ctx.transition(attached, "cancelled", {}, cancelledNote("所附着的运行已被中止"));
    }
  }
  await abortSession(ctx, handle.sessionId, handle.runId);
  if (!record || record.status !== status) return "idle";
  return status;
}

export async function abortSession(ctx: ExecutorContext, sessionId: string, runId: string): Promise<void> {
  ctx.aborters.get(runId)?.abort();
  try {
    await (await ctx.resolveSession(sessionId)).abort("cancelled");
  } catch (error) {
    // 命令的终态已经写入：会话起不来时不再往上抛，运行拿到已触发的中止信号后自行落定。
    if (!isCommandError(error) || (error.code !== "SESSION_NOT_FOUND" && error.code !== "SESSION_UNAVAILABLE")) throw error;
  }
}

/**
 * 应用关闭时调用：中止全部活动运行并把它们的命令标记为中断，之后不再接新命令。返回被中断的运行数。
 * 收件箱里等待的命令保持原状，重启后由恢复规则重新入队。
 * 中断的运行不会被自动重放，是否重新发起由调用方决定。
 */
export async function releaseAll(ctx: ExecutorContext): Promise<number> {
  ctx.close();
  let count = 0;
  for (const handle of ctx.runs.releaseAll()) {
    const command = ctx.known.get(handle.commandId);
    if (command && !TERMINAL_STATUSES.has(command.status)) {
      const record = await ctx.transition(command, "interrupted", {}, interruptedNote("应用关闭，运行被中止"));
      await ctx.events().publish(commandEvent("run_finished", record, ctx.now(), { runId: handle.runId, errorCode: "RUN_INTERRUPTED" }));
    }
    await abortSession(ctx, handle.sessionId, handle.runId).catch(() => undefined);
    count += 1;
  }
  for (const draining of [...ctx.draining.values()]) await draining.catch(() => undefined);
  return count;
}

function isExpired(command: CommandRecord, now: number): boolean {
  return command.expiresAt !== undefined && command.expiresAt <= now;
}
