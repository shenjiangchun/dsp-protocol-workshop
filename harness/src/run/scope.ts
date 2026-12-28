// 运行作用域：工具执行时从这里取主体、截止时间与执行模式。
// SDK 的工具 execute 不带调用上下文，所以用 AsyncLocalStorage 随异步调用链传递。
import { AsyncLocalStorage } from "node:async_hooks";
import type { Subject } from "../command/types.ts";

/** normal 正常执行；dry_run 试跑态，不产生真实副作用；adhoc 即席，未经评审。 */
export type RunMode = "normal" | "dry_run" | "adhoc";

/**
 * 以最终用户身份调用下游服务时出示的凭据。
 * 只在内存里随运行传递：不进账本，不进事件，不写日志。
 */
export interface RunDelegation {
  /** 浏览器的原始 Cookie，供下游网关做单点登录透传。 */
  cookie?: string;
}

export interface RunScope {
  runId: string;
  commandId: string;
  sessionId: string;
  subject: Subject;
  tenantId?: string;
  traceId?: string;
  delegation?: RunDelegation;
  /** 毫秒时间戳；超过之后平台调用应当拒绝。 */
  deadline?: number;
  mode: RunMode;
}

const storage = new AsyncLocalStorage<RunScope>();

export function runWithScope<T>(scope: RunScope, fn: () => Promise<T>): Promise<T> {
  return storage.run(scope, fn);
}

export function currentRunScope(): RunScope | undefined {
  return storage.getStore();
}

/** 工具里取作用域：不在任何运行之内时抛错，防止有人绕过账本直接调工具。 */
export function requireRunScope(): RunScope {
  const scope = storage.getStore();
  if (!scope) throw new Error("当前不在任何运行之内；工具只能通过命令账本启动的运行来调用");
  return scope;
}
