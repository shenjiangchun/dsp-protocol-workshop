// 每个会话一个先进先出的收件箱。只放等空闲的 next_turn 命令；转向与跟进不进这里。
import { CommandError, type CommandRecord } from "../command/types.ts";

export interface InboxLimits {
  maxItems: number;
  maxBytes: number;
  /** 单条命令正文的上限。 */
  maxTextBytes: number;
}

export const DEFAULT_INBOX_LIMITS: InboxLimits = {
  maxItems: 100,
  maxBytes: 160 * 1024 * 1024,
  maxTextBytes: 256 * 1024,
};

interface Inbox {
  queue: CommandRecord[];
  bytes: number;
}

export class SessionInboxRegistry {
  private readonly inboxes = new Map<string, Inbox>();
  readonly limits: InboxLimits;

  constructor(limits: Partial<InboxLimits> = {}) {
    this.limits = { ...DEFAULT_INBOX_LIMITS, ...limits };
  }

  /**
   * 入队并返回位置（从 1 开始）。同一命令重复入队不产生副本。
   * 超过条数或字节上限时抛 SESSION_QUEUE_FULL，队列保持原样。
   */
  enqueue(command: CommandRecord): number {
    const inbox = this.inboxOf(command.sessionId);
    const existing = inbox.queue.findIndex((item) => item.commandId === command.commandId);
    if (existing >= 0) return existing + 1;
    const bytes = byteSize(command.content);
    if (bytes > this.limits.maxTextBytes) {
      throw new CommandError("INVALID_INPUT", "命令正文超过收件箱的单条上限");
    }
    if (inbox.queue.length >= this.limits.maxItems || inbox.bytes + bytes > this.limits.maxBytes) {
      throw new CommandError("SESSION_QUEUE_FULL", "会话的收件箱已满");
    }
    inbox.queue.push(command);
    inbox.bytes += bytes;
    return inbox.queue.length;
  }

  /** 取出队首命令；队列为空时返回 undefined。 */
  dequeue(sessionId: string): CommandRecord | undefined {
    const command = this.peek(sessionId);
    if (command) this.remove(sessionId, command.commandId);
    return command;
  }

  peek(sessionId: string): CommandRecord | undefined {
    return this.inboxes.get(sessionId)?.queue[0];
  }

  /** 从收件箱最前面取出（中断后恢复队首用）。 */
  unshift(command: CommandRecord): void {
    const inbox = this.inboxOf(command.sessionId);
    if (inbox.queue.some((item) => item.commandId === command.commandId)) return;
    inbox.queue.unshift(command);
    inbox.bytes += byteSize(command.content);
  }

  remove(sessionId: string, commandId: string): CommandRecord | undefined {
    const inbox = this.inboxes.get(sessionId);
    if (!inbox) return undefined;
    const index = inbox.queue.findIndex((item) => item.commandId === commandId);
    if (index < 0) return undefined;
    const [removed] = inbox.queue.splice(index, 1);
    inbox.bytes -= byteSize(removed!.content);
    return removed;
  }

  has(sessionId: string, commandId: string): boolean {
    return this.inboxes.get(sessionId)?.queue.some((item) => item.commandId === commandId) ?? false;
  }

  positionOf(sessionId: string, commandId: string): number {
    const index = this.inboxes.get(sessionId)?.queue.findIndex((item) => item.commandId === commandId) ?? -1;
    return index + 1;
  }

  size(sessionId: string): number {
    return this.inboxes.get(sessionId)?.queue.length ?? 0;
  }

  list(sessionId: string): readonly CommandRecord[] {
    return [...(this.inboxes.get(sessionId)?.queue ?? [])];
  }

  /** 清空并返回全部命令，保持原有顺序。 */
  clear(sessionId: string): CommandRecord[] {
    const inbox = this.inboxes.get(sessionId);
    if (!inbox) return [];
    const removed = inbox.queue;
    this.inboxes.delete(sessionId);
    return removed;
  }

  /** 测试与诊断用：正在被跟踪的会话数。 */
  sessionCount(): number {
    return this.inboxes.size;
  }

  private inboxOf(sessionId: string): Inbox {
    let inbox = this.inboxes.get(sessionId);
    if (!inbox) {
      inbox = { queue: [], bytes: 0 };
      this.inboxes.set(sessionId, inbox);
    }
    return inbox;
  }
}

export function byteSize(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
