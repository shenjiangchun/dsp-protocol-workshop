/**
 * 鉴权拦截器（决策 D179）：通用能力的全部接口（控制台接口、数据服务接口 /v1、文件下载与上传、任务与事件入口）
 * 先过这一层：按请求带来的 Cookie 调 CookieAuthProvider 认人，认不出回 401。
 *
 * - 非内网演示登录开关（DSP_DEMO_LOGIN=1）：整段跳过——不跳登录页、也不校验 Cookie，请求按演示管理员处理。
 * - 公开路径不拦截：登录入口（session、sso/login|callback|logout、login、logout）、控制台页面与静态资源、
 *   演示用的外部接口 /demo-api/*（协议里的 http 步骤经出站客户端访问它，没有 Cookie）。
 * - MCP 入口的错误顺序有约定（Host/Origin、协议版本先于鉴权），那边在 handleMcp 内用同一个 CookieAuthProvider 认人。
 */
import type { Caller } from "../../core/types.ts";
import type { GatewayRequest, GatewayResponse } from "../../gateway/types.ts";
import { JSON_MEDIA } from "../../gateway/types.ts";
import type { ConsoleState } from "./state.ts";

const unauthorized = (): GatewayResponse => ({
  status: 401,
  headers: { "Content-Type": JSON_MEDIA, "Cache-Control": "no-store" },
  body: JSON.stringify({ error: { code: "AUTH", message: "还没有登录", hint: "从登录页登录后再操作" } }),
});

/** 不需要鉴权拦截器处理的路径：登录入口、页面与静态资源、演示外部接口。 */
export function isPublicPath(path: string): boolean {
  if (path === "/" || path === "/console" || path === "/console/" || path.startsWith("/console/static/")) return true;
  if (path.startsWith("/demo-api/")) return true;
  return path === "/console/api/session" || path.startsWith("/console/api/sso/") || path === "/console/api/login" || path === "/console/api/logout";
}

export interface GuardOutcome {
  /** 拒绝时的响应（401）；放行时为 undefined。 */
  deny?: GatewayResponse;
  /** 拦截器认出的调用者：放行时交给下游复用（GatewayRequest.authCaller），不再重复调鉴权接口。 */
  caller?: Caller;
}

/** 鉴权拦截器：放行返回认出的调用者（或空），拒绝返回 401。 */
export async function authGuard(state: ConsoleState, req: GatewayRequest): Promise<GuardOutcome> {
  if (state.demoLogin === true) return {};
  if (isPublicPath(req.path)) return {};
  // MCP 的 Host/Origin 与协议版本检查在 handleMcp 里先于鉴权；它在内部用同一个 CookieAuthProvider 认人
  if (req.path === "/mcp") return {};
  const provider = state.cookieAuth;
  if (provider === undefined) return { deny: unauthorized() };
  let caller: Caller | null = null;
  try {
    caller = await provider.authenticate({ headers: req.headers, cookies: req.cookies });
  } catch {
    caller = null;
  }
  if (caller === null) return { deny: unauthorized() };
  return { caller };
}
