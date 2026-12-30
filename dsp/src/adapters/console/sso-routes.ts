/**
 * 单点登录的页面框架（决策 D165）：三个入口全部由 SsoProvider 驱动。
 * DSP 核心不写华为域名与 W3 参数；内网注入真实实现后即为真实 SSO。
 * 返回形状与 api.ts 的 Raw 一致（{ raw: GatewayResponse }），由 api.ts 挂路由。
 */
import { randomUUID } from "node:crypto";
import { DspError } from "../../core/errors.ts";
import type { DspErrorCode } from "../../core/errors.ts";
import { errorResponse } from "../../gateway/types.ts";
import type { GatewayRequest, GatewayResponse } from "../../gateway/types.ts";
import { loginCookie, logoutCookie, secureCookie } from "./session.ts";
import type { ConsoleState } from "./state.ts";

/** 三个入口要的最小上下文（api.ts 的 Ctx 结构兼容）。 */
export interface SsoRouteCtx {
  state: ConsoleState;
  req: GatewayRequest;
  query: Record<string, string | string[]>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const fail = (code: DspErrorCode, message: string, hint?: string): { raw: GatewayResponse } => ({
  raw: errorResponse(new DspError({ code, message, ...(hint === undefined ? {} : { hint }) })),
});

const redirect = (location: string, setCookie?: string): { raw: GatewayResponse } => ({
  raw: { status: 302, headers: { Location: location, "Cache-Control": "no-store", ...(setCookie === undefined ? {} : { "Set-Cookie": setCookie }) }, body: "" },
});

/**
 * 回跳地址归一化：页面里只给 hash（#/services）时补成带宿主前缀的控制台路径（/console/#/services）。
 * 相对 hash 直接做 Location 会被浏览器解析到回调地址自身，state 已消费，再请求就是 400。
 */
export function normalizeBack(raw: string | undefined, basePath: string): string {
  const fallback = `${basePath}/console/`;
  if (raw === undefined || raw === "") return fallback;
  if (raw.startsWith("#")) return `${basePath}/console/${raw}`;
  return raw;
}

/** 发起登录：生成 state（防 CSRF、记回跳地址）→ 302 到提供方的 authorize 地址。 */
export async function ssoLogin(ctx: SsoRouteCtx): Promise<{ raw: GatewayResponse }> {
  const sso = ctx.state.sso;
  if (sso === undefined || !sso.isConfigured()) return fail("INPUT", "单点登录未配置", "配置 DSP_SSO_AUTHORIZE_URL 后重试");
  const state = randomUUID();
  const back = normalizeBack(str(ctx.query.back), ctx.state.basePath);
  ctx.state.ssoStates.set(state, back);
  if (ctx.state.ssoStates.size > 1000) {
    const first = ctx.state.ssoStates.keys().next().value;
    if (first !== undefined) ctx.state.ssoStates.delete(first);
  }
  const url = sso.buildAuthorizeUrl({ returnTo: `${ctx.state.basePath}/console/api/sso/callback`, state });
  if (url === null) return fail("INPUT", "单点登录入口没有配好", "检查 DSP_SSO_AUTHORIZE_URL 指向的地址");
  return redirect(url);
}

/** 回调：校验 state → 提供方换票 → 下发会话 Cookie → 跳回原来的页面。 */
export async function ssoCallback(ctx: SsoRouteCtx): Promise<{ raw: GatewayResponse }> {
  const state = str(ctx.query.state) ?? "";
  const back = ctx.state.ssoStates.get(state);
  if (state === "" || back === undefined) return fail("INPUT", "单点登录回调的状态串无效或已过期", "重新从登录页发起登录");
  ctx.state.ssoStates.delete(state);
  const sso = ctx.state.sso;
  if (sso === undefined) return fail("INPUT", "单点登录未配置", "配置 DSP_SSO_AUTHORIZE_URL 后重试");
  const result = await sso.callback?.({ headers: ctx.req.headers, cookies: ctx.req.cookies, query: ctx.req.query });
  if (result === null || result === undefined) return fail("AUTH", "单点登录换票失败", "票据无效或已过期，重新登录");
  const secure = secureCookie(ctx.req, ctx.state.trustedProxies);
  return redirect(back, loginCookie(result.token, ctx.state.cookieName, ctx.state.basePath, secure));
}

/** 登出：提供方的登出地址（回跳回控制台）→ 302，同时清掉本地的会话 Cookie。 */
export async function ssoLogout(ctx: SsoRouteCtx): Promise<{ raw: GatewayResponse }> {
  const returnTo = `${ctx.state.basePath}/console/`;
  const url = ctx.state.sso?.buildLogoutUrl({ returnTo });
  await ctx.state.session.logout?.({ scheme: "sso", headers: ctx.req.headers, cookies: ctx.req.cookies });
  const secure = secureCookie(ctx.req, ctx.state.trustedProxies);
  return redirect(url ?? returnTo, logoutCookie(ctx.state.cookieName, ctx.state.basePath, secure));
}
