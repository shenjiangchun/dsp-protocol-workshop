// 事件流：状态变化与运行生命周期的事件都先落盘再分发。游标由存储分配，会话内单调递增。
import { storeFailure, type CommandStore } from "../command/store.ts";
import type { CommandEvent } from "../command/types.ts";

export type EventListener = (event: CommandEvent) => Promise<void> | void;

export interface EventHubOptions {
  /** 某个监听方抛错时调用。监听方的错误不影响账本，也不影响其它监听方。 */
  onError?: (error: unknown, event: CommandEvent) => void;
}

export class EventHub {
  private readonly store: CommandStore;
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly options: EventHubOptions;

  constructor(store: CommandStore, options: EventHubOptions = {}) {
    this.store = store;
    this.options = options;
  }

  /** 写入一个不伴随状态变化的事件（运行开始、运行结束、会话状态快照）并分发。 */
  async publish(event: Omit<CommandEvent, "cursor">): Promise<CommandEvent> {
    let stored: CommandEvent;
    try {
      stored = await this.store.appendEvent(event);
    } catch (error) {
      throw storeFailure("写入事件", error);
    }
    await this.deliver(stored);
    return stored;
  }

  /** 分发一个已经落盘的事件。监听方按订阅顺序依次执行并等待。 */
  async deliver(event: CommandEvent): Promise<void> {
    for (const listener of this.listeners.get(event.sessionId) ?? []) {
      try {
        await listener(event);
      } catch (error) {
        this.options.onError?.(error, event);
      }
    }
  }

  subscribe(sessionId: string, listener: EventListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set<EventListener>();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.listeners.delete(sessionId);
    };
  }

  /**
   * 补发 afterCursor 之后的事件。返回补发的条数。
   * 补发期间新产生的事件可能既被补发又被实时推送，监听方应按游标去重。
   */
  async replay(sessionId: string, afterCursor: number, listener: EventListener, limit?: number): Promise<number> {
    const events = await this.store.readEvents(sessionId, afterCursor, limit);
    for (const event of events) await listener(event);
    return events.length;
  }

  listenerCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0;
  }
}
