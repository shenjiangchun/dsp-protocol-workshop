/**
 * 真的会到点触发的调度器：按 cron 表达式与时区算出下一次触发的时刻，用定时器等着，到点调用任务的 fire。
 *
 * 多节点：每个节点各自计时，到点先拿这一次触发的租约（ScheduleLease），拿到的节点才执行，
 * 所以同一个任务的同一次触发全集群至多执行一次。节点之间不互相通知：隔一段时间对一次账（reconcile），
 * 别的节点激活、禁用、换版本之后，本节点据此增删任务。
 *
 * - 停机期间错过的触发不补；到点时已经晚了很久（默认 5 分钟）的那一次也跳过。
 * - 租约至多一次：拿到租约的节点在执行前崩溃，这一次不再补。
 * - 定时器不阻止进程退出；停掉之后登记还在，到点不再触发。
 */
import { randomBytes } from "node:crypto";
import { CronError, nextFire, parseCron } from "../protocol/cron.ts";
import type { CronSpec } from "../protocol/cron.ts";
import type { ScheduleLease, ScheduledJob, SchedulerPort } from "../platform/ports.ts";

/** 定时器：默认是 Node 的 setTimeout（不阻止进程退出）；测试时换成假的。 */
export interface SchedulerTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** 到点的结果，给监控与验证用。 */
export interface FireResult {
  jobId: string;
  /** 计划触发的时刻（毫秒时间戳）。 */
  at: number;
  /** fired：本节点触发了；taken：别的节点拿走了这一次；late：到点时已经太晚，跳过；failed：租约拿不到或任务抛错。 */
  outcome: "fired" | "taken" | "late" | "failed";
  /** 实际触发的时刻；没触发时没有。 */
  firedAt?: number;
  error?: string;
}

export interface CronSchedulerOptions {
  /** 多节点时给：到点先拿租约。不给就是单节点，到点直接触发。 */
  lease?: ScheduleLease;
  /** 写进租约的节点名，默认 node-进程号-随机数。 */
  holder?: string;
  now?: () => number;
  timers?: SchedulerTimers;
  /** 每隔多久对一次账（毫秒），默认 10 秒；给了 reconcile 才对账。 */
  pollMs?: number;
  /** 对账：重新读注册表，按现在的生效版本登记或取消任务（返回值不用，抛错记为失败）。 */
  reconcile?: () => unknown;
  /** 每次到点都回调一次。 */
  onFire?: (result: FireResult) => void;
  /** 到点时晚了多久就算太晚、跳过这一次；默认 5 分钟。 */
  maxLateMs?: number;
}

export interface CronScheduler extends SchedulerPort {
  /** 开始计时：先对一次账，再给每个任务上定时器。 */
  start(): Promise<void>;
  /** 停止计时：任务登记还在，到点不再触发。 */
  stop(): void;
  /** 是否在计时。 */
  isRunning(): boolean;
  /** 登记着的任务号。 */
  list(): string[];
  /** 下一次触发的时刻（毫秒时间戳）：没在计时、没有下一次或表达式有误的任务不在表里。 */
  nextFires(): Map<string, number>;
  /** 表达式或时区有误、没法计时的任务：任务号 → 原因。 */
  invalid(): Map<string, string>;
  /** 对一次账。 */
  sync(): Promise<void>;
}

/** Node 的定时器最长 2^31-1 毫秒（约 24.8 天），再长就先等一段再续。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const nodeTimers: SchedulerTimers = {
  set(callback, ms) {
    const timer = setTimeout(callback, ms);
    // 不阻止进程退出：服务停了，进程该退就退
    timer.unref();
    return timer;
  },
  clear(handle) {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

interface Entry {
  job: ScheduledJob;
  spec?: CronSpec;
  /** 没法计时的原因。 */
  invalid?: string;
  /** 下一次触发的时刻。 */
  next?: number;
  /** 从哪个时刻之后找下一次：触发过之后是触发时刻与现在里较晚的那个，错过的不补。 */
  after: number;
  timer?: unknown;
}

/**
 * 装一个调度器。用法：const scheduler = createCronScheduler({ lease, reconcile: () => runtime.syncSchedule() });
 * 把它交给运行期的 ports.scheduler，再 await scheduler.start()。
 */
export function createCronScheduler(options: CronSchedulerOptions = {}): CronScheduler {
  const now = options.now ?? ((): number => Date.now());
  const timers = options.timers ?? nodeTimers;
  const lease = options.lease;
  const holder = options.holder ?? `node-${process.pid}-${randomBytes(4).toString("hex")}`;
  const pollMs = options.pollMs ?? 10_000;
  const maxLateMs = options.maxLateMs ?? 300_000;
  const entries = new Map<string, Entry>();
  let running = false;
  let pollTimer: unknown;

  const clear = (entry: Entry): void => {
    if (entry.timer !== undefined) timers.clear(entry.timer);
    entry.timer = undefined;
  };

  /** 给任务上下一次触发的定时器。 */
  const arm = (entry: Entry): void => {
    clear(entry);
    entry.next = undefined;
    if (!running || entry.spec === undefined) return;
    let next: number | undefined;
    try {
      next = nextFire(entry.spec, entry.after, entry.job.tz);
    } catch (err) {
      entry.invalid = err instanceof CronError ? err.message : String(err);
      return;
    }
    if (next === undefined) {
      entry.invalid = "往后五年都没有触发的时刻";
      return;
    }
    entry.next = next;
    const wait = next - now();
    entry.timer = timers.set(() => void due(entry, next), Math.min(Math.max(0, wait), MAX_TIMER_MS));
  };

  const fireNow = async (entry: Entry, at: number): Promise<void> => {
    let result: FireResult = { jobId: entry.job.id, at, outcome: "fired" };
    try {
      if (lease !== undefined) {
        const token = `${holder}#${randomBytes(6).toString("hex")}`;
        const mine = await lease.acquire(`${entry.job.id}@${at}`, token, 7 * 86_400_000);
        if (!mine) result = { ...result, outcome: "taken" };
      }
      if (result.outcome === "fired") {
        result = { ...result, firedAt: now() };
        entry.job.fire();
      }
    } catch (err) {
      result = { ...result, outcome: "failed", error: err instanceof Error ? err.message : String(err) };
    }
    options.onFire?.(result);
  };

  /** 定时器到点：早到了（只是续等）就再等；到点就触发，再排下一次。 */
  const due = async (entry: Entry, at: number): Promise<void> => {
    if (!running || entry.next !== at) return;
    const current = now();
    if (at > current) {
      entry.timer = timers.set(() => void due(entry, at), Math.min(at - current, MAX_TIMER_MS));
      return;
    }
    // 等待期间被替换或取消：不再触发
    if (entries.get(entry.job.id) !== entry) return;
    entry.timer = undefined;
    if (current - at > maxLateMs) options.onFire?.({ jobId: entry.job.id, at, outcome: "late" });
    else await fireNow(entry, at);
    if (entries.get(entry.job.id) === entry && running) {
      entry.after = Math.max(at, now());
      arm(entry);
    }
  };

  const scheduler: CronScheduler = {
    schedule(job) {
      const entry: Entry = { job, after: now() };
      try {
        entry.spec = parseCron(job.cron);
        // 时区写得不对在这里就报出来
        nextFire(entry.spec, entry.after, job.tz);
      } catch (err) {
        entry.invalid = err instanceof CronError ? err.message : String(err);
      }
      const previous = entries.get(job.id);
      if (previous !== undefined) clear(previous);
      entries.set(job.id, entry);
      arm(entry);
    },
    cancel(id) {
      const entry = entries.get(id);
      if (entry === undefined) return;
      clear(entry);
      entries.delete(id);
    },
    list: () => [...entries.keys()],
    async start() {
      if (running) return;
      running = true;
      await sync();
      // 对账期间被停掉了：不再上定时器
      if (!running) return;
      for (const entry of entries.values()) {
        entry.after = now();
        arm(entry);
      }
      // 没有对账来源（reconcile）就没有必要轮询
      if (options.reconcile === undefined) return;
      pollTimer = timers.set(function poll(): void {
        void sync().finally(() => {
          if (running) pollTimer = timers.set(poll, pollMs);
        });
      }, pollMs);
    },
    stop() {
      running = false;
      if (pollTimer !== undefined) timers.clear(pollTimer);
      pollTimer = undefined;
      for (const entry of entries.values()) clear(entry);
    },
    isRunning: () => running,
    nextFires() {
      const out = new Map<string, number>();
      if (running) for (const [id, entry] of entries) if (entry.next !== undefined) out.set(id, entry.next);
      return out;
    },
    invalid() {
      const out = new Map<string, string>();
      for (const [id, entry] of entries) if (entry.invalid !== undefined) out.set(id, entry.invalid);
      return out;
    },
    sync,
  };
  return scheduler;

  /** 对账：失败（例如库暂时连不上）不影响已经在计时的任务，下一轮再试。 */
  async function sync(): Promise<void> {
    try {
      await options.reconcile?.();
    } catch (err) {
      options.onFire?.({ jobId: "", at: now(), outcome: "failed", error: `对账失败：${err instanceof Error ? err.message : String(err)}` });
    }
  }
}
