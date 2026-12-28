// 恢复单元：进程重启之后如何处理没到终态的命令。
import { isCommandError, type CommandRecord } from "../command/types.ts";
import { interruptedNote } from "../command/record.ts";
import type { RecoveryContext } from "./context.ts";

/** restart：进程重启后第一次读到这个会话。takeover：多节点时本节点拿到了这个会话的租约（通常是接手了一份到期的租约）。 */
export type RestoreMode = "restart" | "takeover";

/**
 * 恢复规则：
 * - running 且本进程仍持有这个运行：保持，不动。启用租约时，别的节点持有它的租约也算存活。
 * - running 但没有存活的持有者：标记中断，不重放。副作用可能已经发生，不能再来一次。
 * - 转向与跟进只要没到终态：标记中断，投递无法被证实。
 * - dispatching 的系统命令（巡检、定时任务）：标记中断，分发没有被证实，重试前要先检查副作用。
 * - dispatching 的其它命令：退回 queued。
 * - accepted 与 queued：按接受顺序重新入队。
 */
export async function restoreSession(ctx: RecoveryContext, sessionId: string, mode: RestoreMode = "restart"): Promise<void> {
  for (const record of await ctx.deps.store.loadActiveCommands(sessionId)) {
    ctx.remember(record);
    if (record.status === "running") {
      if (await ctx.isRunLive(record)) continue;
      await ctx.transition(record, "interrupted", {}, interruptedNote(LOST_RUN_MESSAGES[mode]));
      continue;
    }
    if (record.delivery !== "next_turn") {
      await ctx.transition(record, "interrupted", {}, interruptedNote("转向投递在重启之后无法被证实"));
      continue;
    }
    if (record.status === "dispatching") {
      if (record.source === "system") {
        await ctx.transition(record, "interrupted", {}, interruptedNote("系统命令的分发没有被证实；重试前请先检查它的副作用"));
        continue;
      }
      await ctx.transition(record, "queued", { runId: undefined, queuedAt: ctx.now() });
    }
    const current = ctx.current(record);
    if (current.status === "accepted" || current.status === "queued") {
      try {
        ctx.inbox.enqueue(current);
      } catch (error) {
        // 收件箱已满：命令留在账本里，下一次恢复或提交时会再试。
        if (!isCommandError(error) || error.code !== "SESSION_QUEUE_FULL") throw error;
      }
    }
  }
}

const LOST_RUN_MESSAGES: Readonly<Record<RestoreMode, string>> = {
  restart: "进程在运行被证实完成之前停止；不会自动重放",
  takeover: "持有租约的节点在运行完成之前失联，租约到期后由本节点接手；不会自动重放",
};
