// 运行租约：多个进程共用一个账本时，一个会话的命令同一时刻只由持有租约的节点执行。
// 拿到租约才执行；执行中按间隔续租；续不上就停手。租约到期之前别的节点拿不到，只能隔一会儿再试；
// 到期之后（上一个节点崩溃了）才能接管，接手的节点先把运行中的命令按恢复规则标成中断，再执行后面的。
// 不给 leases 就是单节点：命令只在本进程里串行执行，这里的一切都是空操作。
import { isWaiting } from "../command/record.ts";
import { storeFailure, type RunLease } from "../command/store.ts";
import { isCommandError } from "../command/types.ts";
import type { ExecutorContext } from "./context.ts";

export interface LeaseOptions {
  /** 本节点的标识，写进租约。共用一个账本的节点必须各不相同：同一个标识被两个进程用着，互斥就不成立了。 */
  holder: string;
  /** 租约时长，毫秒。节点崩溃之后别的节点最多等这么久才能接手。缺省 30 秒。 */
  ttlMs?: number;
  /** 续租间隔，毫秒。缺省是时长的三分之一。 */
  renewMs?: number;
  /** 租约在别的节点手里时，隔多久再试一次排空，毫秒。缺省 1 秒。 */
  retryMs?: number;
}

/** 排空循环手里的一份租约。 */
export interface HeldLease {
  /** 续租失败之后为 false：本节点丢了租约，不能再执行这个会话的命令。 */
  readonly held: boolean;
  /** 交还租约并停止续租。运行落定之后调用；已经不是持有者时是空操作。 */
  release(): Promise<void>;
}

export const DEFAULT_LEASE_TTL_MS = 30_000;
export const DEFAULT_LEASE_RETRY_MS = 1_000;

export interface ResolvedLeaseOptions {
  holder: string;
  ttlMs: number;
  renewMs: number;
  retryMs: number;
}

/** 把缺省补齐。时长至少 1 毫秒，续租与重试的间隔至少 1 毫秒。 */
export function resolveLeaseOptions(options: LeaseOptions): ResolvedLeaseOptions {
  if (!options.holder) throw new Error("运行租约需要节点标识（leases.holder）");
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_LEASE_TTL_MS);
  return {
    holder: options.holder,
    ttlMs,
    renewMs: Math.max(1, options.renewMs ?? Math.floor(ttlMs / 3)),
    retryMs: Math.max(1, options.retryMs ?? DEFAULT_LEASE_RETRY_MS),
  };
}

/** 单节点：没有别的进程会来抢，不用占租约。 */
export const NO_LEASE: HeldLease = { held: true, async release() {} };

/** 多节点时给出补齐之后的租约选项；单节点返回 undefined。 */
export function leaseOptionsOf(ctx: ExecutorContext): ResolvedLeaseOptions | undefined {
  return ctx.leases ? resolveLeaseOptions(ctx.leases) : undefined;
}

/**
 * 拿一个会话的运行租约，拿到就开始续租。拿不到（别的节点持有且没到期）时安排一次重试并返回 undefined：
 * 命令留在收件箱里，留给持有它的节点。
 */
export async function acquireLease(ctx: ExecutorContext, sessionId: string, commandId: string): Promise<HeldLease | undefined> {
  const options = leaseOptionsOf(ctx);
  if (!options) return NO_LEASE;
  let lease: RunLease | undefined;
  try {
    lease = await ctx.deps.store.acquireRun(sessionId, commandId, options.holder, options.ttlMs);
  } catch (error) {
    const failure = isCommandError(error) ? error : storeFailure("获取运行租约", error);
    ctx.lastError.set(sessionId, failure.code);
    throw failure;
  }
  if (!lease) {
    ctx.retryLater(sessionId);
    return undefined;
  }
  return renewing(ctx, sessionId, commandId, options, lease.expiresAt);
}

/** 收件箱空了：回账本看一眼有没有别的节点排进来的等待命令。只读，不改动账本。 */
export async function pickUpRemote(ctx: ExecutorContext, sessionId: string): Promise<void> {
  for (const record of await ctx.deps.store.loadActiveCommands(sessionId)) {
    ctx.remember(record);
    if (!isWaiting(record)) continue;
    try {
      ctx.inbox.enqueue(record);
    } catch (error) {
      // 收件箱已满：命令留在账本里，下一次还会被看到。
      if (!isCommandError(error) || error.code !== "SESSION_QUEUE_FULL") throw error;
    }
  }
}

/** 拿到租约之后开始续租，直到释放或者丢了为止。 */
function renewing(ctx: ExecutorContext, sessionId: string, commandId: string, options: ResolvedLeaseOptions, expiresAt: number): HeldLease {
  const state = { held: true, expiresAt, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  const lost = async (): Promise<void> => {
    state.held = false;
    clearTimeout(state.timer);
    await ctx.leaseLost(sessionId, commandId).catch(() => undefined);
  };
  const tick = async (): Promise<void> => {
    try {
      const renewed = await ctx.deps.store.renewRun(sessionId, commandId, options.holder, options.ttlMs);
      if (!renewed) {
        await lost();
        return;
      }
      state.expiresAt = ctx.now() + options.ttlMs;
    } catch (error) {
      // 存储出错：下个间隔再试。按本节点的时钟已经过了到期时刻还续不上，就只能当丢了。
      ctx.lastError.set(sessionId, storeFailure("续租运行租约", error).code);
      if (state.expiresAt <= ctx.now()) {
        await lost();
        return;
      }
    }
    if (state.held) schedule(tick, options.renewMs);
  };
  function schedule(task: () => Promise<void>, delayMs: number): void {
    state.timer = setTimeout(() => void task(), delayMs);
    // 续租不该拖住进程退出。
    state.timer.unref();
  }
  schedule(tick, options.renewMs);
  return {
    get held() {
      return state.held;
    },
    async release() {
      clearTimeout(state.timer);
      // 已经丢了：不是持有者，没什么可交还的。
      if (!state.held) return;
      try {
        await ctx.deps.store.releaseRun(sessionId, commandId, options.holder);
      } catch (error) {
        // 没交还成：租约到期之后自然会失效，只是别的节点要多等一会儿。
        ctx.lastError.set(sessionId, storeFailure("交还运行租约", error).code);
      }
    },
  };
}
