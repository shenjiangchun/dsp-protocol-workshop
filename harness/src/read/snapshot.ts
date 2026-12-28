// 只读路径：界面与运维看的状态从事件存储里投影出来，不经过路由、不启动会话、不占用运行。
// 这里给出的是投影规则本身；用数据库时可以把它做成物化视图，规则不变。
// 投影只反映账本：运行是否真的还活着由运行时通过订阅补充，不在这里猜。

import type { CommandStore } from "../command/store.ts";
import type { BudgetVerdict, CommandSource, CommandStatus, DeliveryMode } from "../command/types.ts";

export interface CommandView {
  commandId: string;
  status: CommandStatus;
  delivery: DeliveryMode;
  source?: CommandSource;
  preview?: string;
  acceptedAt?: number;
  runId?: string;
  attachedRunId?: string;
  errorCode?: string;
  errorMessage?: string;
  updatedAt: number;
  /** 这次运行是被哪一项预算停下的；没有超预算的命令没有这一项。 */
  budget?: BudgetVerdict;
}

export interface SessionProjection {
  sessionId: string;
  /** 投影到的事件游标。之后的事件还没有反映进来。 */
  cursor: number;
  commands: CommandView[];
  /** 账本里还在等空闲的下一轮命令数。 */
  queueLength: number;
  /** 账本里处于运行中的命令；没有就是 undefined。 */
  activeCommandId?: string;
  lastErrorCode?: string;
}

export async function projectSession(store: CommandStore, sessionId: string): Promise<SessionProjection> {
  const events = await store.readEvents(sessionId);
  const commands = new Map<string, CommandView>();
  let cursor = 0;
  let lastErrorCode: string | undefined;
  for (const event of events) {
    cursor = Math.max(cursor, event.cursor);
    if (!event.commandId) continue;
    const view = commands.get(event.commandId) ?? { commandId: event.commandId, status: "accepted", delivery: "next_turn", updatedAt: event.timestamp };
    if (event.delivery) view.delivery = event.delivery;
    if (event.source) view.source = event.source;
    if (event.type === "command_accepted") {
      view.preview = event.preview;
      view.acceptedAt = event.acceptedAt;
    }
    if (event.runId && event.status !== "queued") view.runId = event.runId;
    if (event.attachedRunId) view.attachedRunId = event.attachedRunId;
    if (event.errorCode) view.errorCode = event.errorCode;
    if (event.status) {
      view.status = event.status;
      view.updatedAt = event.timestamp;
    }
    if (event.errorMessage) view.errorMessage = event.errorMessage;
    if (event.budget) view.budget = event.budget;
    if (event.type === "command_failed" || event.type === "command_interrupted" || event.type === "command_cancelled" || event.type === "command_expired") {
      lastErrorCode = event.errorCode;
    }
    commands.set(event.commandId, view);
  }
  const waiting = (status: CommandStatus): boolean => status === "accepted" || status === "queued";
  const list = [...commands.values()];
  return {
    sessionId,
    cursor,
    commands: list,
    queueLength: list.filter((view) => view.delivery === "next_turn" && waiting(view.status)).length,
    ...(list.some((view) => view.status === "running") ? { activeCommandId: list.find((view) => view.status === "running")?.commandId } : {}),
    ...(lastErrorCode ? { lastErrorCode } : {}),
  };
}
