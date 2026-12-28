/**
 * 记录器：调用记录经有界队列异步写（队列上限默认 1000，满了丢弃并计数，写失败也只计数）；
 * 审计事件同步写，写失败即抛，调用方据此拒绝操作。
 */
import type { CallRecord } from "../runtime-contract.ts";
import type { MonitorStore, Recorder } from "./types.ts";

export interface RecorderOptions {
  store: MonitorStore;
  /** 队列上限，默认 1000。 */
  queueLimit?: number;
  now?: () => Date;
}

export const DEFAULT_QUEUE_LIMIT = 1000;
const BATCH_SIZE = 100;

export function createRecorder(options: RecorderOptions): Recorder {
  const limit = options.queueLimit ?? DEFAULT_QUEUE_LIMIT;
  const clock = options.now ?? (() => new Date());
  const queue: CallRecord[] = [];
  let dropped = 0;
  let failed = 0;
  let scheduled = false;
  let active = false;
  let current: Promise<void> | undefined;

  /** 把队列里的记录分批写完。同一时刻只有一个写入在进行。 */
  function drain(): Promise<void> {
    if (active) return current ?? Promise.resolve();
    active = true;
    current = (async () => {
      try {
        while (queue.length > 0) {
          const batch = queue.splice(0, Math.min(queue.length, BATCH_SIZE));
          const results = await Promise.allSettled(batch.map((rec) => options.store.append(rec)));
          for (const result of results) {
            if (result.status === "rejected") failed++;
          }
        }
      } catch {
        // 写入是尽力而为：任何错误都只计数。
        failed++;
      } finally {
        active = false;
        current = undefined;
      }
    })();
    return current;
  }

  function schedule(): void {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      void drain();
    });
  }

  return {
    record(rec) {
      // 调试运行不写调用记录。
      if (rec.trigger === "debug") return;
      if (queue.length >= limit) {
        dropped++;
        return;
      }
      queue.push(rec);
      schedule();
    },

    async flush() {
      do {
        await drain();
      } while (queue.length > 0);
    },

    dropped() {
      return dropped;
    },

    failed() {
      return failed;
    },

    pending() {
      return queue.length;
    },

    audit(event) {
      return options.store.appendAudit({ ...event, at: event.at ?? clock().toISOString() });
    },  };
}
