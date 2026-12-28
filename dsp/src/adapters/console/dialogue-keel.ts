/**
 * 把 Keel 内核接到控制台对话上：交出一个 KernelPort（见 dialogue.ts）。
 *
 * dsp 的运行期不静态依赖内核：这里按路径动态加载 harness 包，装一个命令路由（账本 + 事件流 + 会话查找）。
 * 账本默认在内存里；对接层给了库（platform/kernel-store.ts）就用内核的 MySQL 账本：先按内核的建表语句把三张表建好
 * （可重复执行，老版本 MySQL 自动降级），表名跟着部署环境的后缀。于是进程重启之后：运行中的命令被标成中断，排队中的命令重新入队。
 * 找不到内核包时抛错，由调用方决定退回直接对话。
 */
import { DspError } from "../../core/errors.ts";
import type { KernelCommandView, KernelPort, KernelReceipt } from "./dialogue.ts";
import type { KernelCommand } from "./dialogue.ts";
import type { KernelLedger, LedgerConnection } from "../../platform/index.ts";

export interface KeelPortOptions {
  /** 账本的库：不给（或在内存里）就用内核的内存账本。给了库就建表、连库，重启之后账本还在。 */
  ledger?: KernelLedger;
  /** 内核入口（模块路径）；默认是同级目录下的 harness 包。 */
  entry?: string;
  /** 取一个会话的执行接口（形状见 DialogueSession）。找不到时抛 SESSION_NOT_FOUND。 */
  resolveSession(sessionId: string): Promise<unknown>;
  now?: () => number;
}

export interface KeelPort extends KernelPort {
  /** 断开账本的连接。 */
  close(): Promise<void>;
}

interface KeelRouter {
  dispatch(input: KernelCommand): Promise<KernelReceipt>;
  cancel(sessionId: string, commandId?: string): Promise<unknown>;
}
interface KeelStore {
  readCommand(commandId: string): Promise<KernelCommandView | undefined>;
}
interface KeelModule {
  CommandRouter: new (deps: unknown) => KeelRouter;
  EventHub: new (store: unknown) => unknown;
  MemoryCommandStore: new () => KeelStore;
  MySqlCommandStore: new (pool: unknown, tables?: unknown, options?: { now?: () => number }) => KeelStore;
  keelTables(suffix: string): unknown;
  ensureKeelTables(db: unknown, suffix: string): Promise<void>;
}

/** 内核入口的默认位置：本文件在 dsp/src/adapters/console 下，上四级是两个包共同的目录。 */
export const DEFAULT_KEEL_ENTRY = new URL("../../../../harness/src/index.ts", import.meta.url).href;

/** 接上库：打开连接、建表、交给内核的存储。任何一步失败都先把连接断掉再报。 */
async function ledgerStore(keel: KeelModule, ledger: KernelLedger, now: (() => number) | undefined): Promise<{ store: KeelStore; close(): Promise<void> }> {
  let connection: LedgerConnection;
  try {
    connection = await ledger.open();
  } catch (err) {
    throw new DspError({
      code: "INTERNAL",
      message: "对话内核的账本连不上库",
      hint: "确认 DSP_MYSQL_URL 指向的库可用、账号有建表权限；不需要内核账本时用直接对话（dialogue: \"direct\"）",
      detail: { cause: err instanceof Error ? err.message : String(err) },
    });
  }
  try {
    await keel.ensureKeelTables(connection, ledger.suffix);
    return { store: new keel.MySqlCommandStore(connection.pool, keel.keelTables(ledger.suffix), now === undefined ? undefined : { now }), close: () => connection.close() };
  } catch (err) {
    await connection.close().catch(() => undefined);
    throw err;
  }
}

export async function createKeelPort(options: KeelPortOptions): Promise<KeelPort> {
  let keel: KeelModule;
  try {
    keel = (await import(options.entry ?? DEFAULT_KEEL_ENTRY)) as KeelModule;
  } catch (err) {
    throw new DspError({
      code: "INTERNAL",
      message: "加载对话内核（harness 包）失败",
      hint: "确认与 dsp 同级的 harness 目录存在；不需要内核时用直接对话（dialogue: \"direct\"）",
      detail: { cause: err instanceof Error ? err.message : String(err) },
    });
  }
  let store: KeelStore;
  let close = async (): Promise<void> => undefined;
  if (options.ledger !== undefined) {
    const ledger = await ledgerStore(keel, options.ledger, options.now);
    store = ledger.store;
    close = ledger.close;
  } else {
    store = new keel.MemoryCommandStore();
  }
  const router = new keel.CommandRouter({ store, events: new keel.EventHub(store), resolveSession: options.resolveSession, now: options.now });
  return {
    dispatch: (command) => router.dispatch(command),
    cancel: (sessionId, commandId) => router.cancel(sessionId, commandId),
    read: (commandId) => store.readCommand(commandId),
    close,
  };
}
