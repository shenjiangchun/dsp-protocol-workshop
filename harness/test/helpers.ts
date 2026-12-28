// 测试共用的搭台工具：一个路由、一个内存存储、若干假会话。
import { MemoryCommandStore } from "../src/command/memory-store.ts";
import type { CommandStore } from "../src/command/store.ts";
import type { RunBudget } from "../src/command/types.ts";
import { CommandError, isCommandError, type CommandErrorCode, type CommandInput, type CommandRecord } from "../src/command/types.ts";import { EventHub, type EventHubOptions } from "../src/events/hub.ts";
import { CommandRouter } from "../src/router.ts";
import type { RouterDependencies } from "../src/router/context.ts";
import type { LeaseOptions } from "../src/router/leases.ts";
import type { InboxLimits } from "../src/session/inbox.ts";
import { FakeSession } from "./fake-session.ts";

export const subject = { subjectId: "u1", tenantId: "t1", roles: ["analyst"] };

export function cmd(sessionId: string, idempotencyKey: string, extra: Partial<CommandInput> = {}): CommandInput {
  return { sessionId, idempotencyKey, content: `正文 ${idempotencyKey}`, subject, ...extra };
}

/** 让出一个事件循环。路由里的写入都是内存 promise，一轮之后全部落定。 */
export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await tick();
  }
}

export interface SetupOptions {
  limits?: Partial<InboxLimits>;
  store?: CommandStore;
  /** 会话标识到假会话的映射；缺省只有一个会话 s。 */
  sessions?: Record<string, FakeSession>;
  /** 包住会话查找，用来模拟会话被删除或暂时起不来。 */
  aroundResolve?: (sessionId: string, next: () => Promise<FakeSession>) => Promise<FakeSession>;
  isRunLive?: (runId: string) => Promise<boolean>;
  /** 运行开始时解析委托凭据。 */
  delegation?: RouterDependencies["delegation"];
  /** 多节点：给出节点标识就启用运行租约。 */
  leases?: LeaseOptions;
  /** 平台的预算硬上限。 */
  budgetLimits?: RunBudget;
  /** 会话级的缺省预算。 */
  sessionBudget?: (sessionId: string) => RunBudget | undefined;
  now?: () => number;
  events?: EventHubOptions;
}

export interface Harness {
  router: CommandRouter;
  store: CommandStore;
  /** 缺省会话 s。 */
  session: FakeSession;
  sessions: Record<string, FakeSession>;
}

export function setup(options: SetupOptions = {}): Harness {
  const sessions = options.sessions ?? { s: new FakeSession() };
  const store = options.store ?? new MemoryCommandStore();
  const find = async (sessionId: string): Promise<FakeSession> => {
    const session = sessions[sessionId];
    if (!session) throw new CommandError("SESSION_NOT_FOUND", `会话 ${sessionId} 不存在`);
    return session;
  };
  const router = new CommandRouter({
    store,
    events: new EventHub(store, options.events),
    resolveSession: (sessionId) => (options.aroundResolve ? options.aroundResolve(sessionId, () => find(sessionId)) : find(sessionId)),
    limits: options.limits,
    isRunLive: options.isRunLive,
    leases: options.leases,
    budgetLimits: options.budgetLimits,
    sessionBudget: options.sessionBudget,
    delegation: options.delegation,
    now: options.now,
  });
  return { router, store, session: sessions.s!, sessions };
}

/** 读一条命令；不存在时测试直接失败。 */
export async function read(router: CommandRouter, commandId: string): Promise<CommandRecord> {
  const record = await router.readCommand(commandId);
  if (!record) throw new Error(`命令 ${commandId} 不存在`);
  return record;
}

export function hasCode(code: CommandErrorCode): (error: unknown) => boolean {
  return (error) => isCommandError(error) && error.code === code;
}

/** 一个会话里已经落下的事件类型，按游标顺序；给出命令标识时只取那一条命令的事件。 */
export async function eventTypes(router: CommandRouter, sessionId: string, commandId?: string): Promise<string[]> {
  const events = await router.readEvents(sessionId);
  return events.filter((event) => commandId === undefined || event.commandId === commandId).map((event) => event.type);
}
