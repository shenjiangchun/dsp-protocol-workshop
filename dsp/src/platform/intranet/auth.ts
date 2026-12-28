/**
 * 内网对接 · 入站鉴权（Authenticator）。对接进度：未对接（现在谁都不认，接口一律 401）。
 *
 * 平台事实（资料 C）：没有租户；主体是 userId + roles + isAdmin；服务之间以最终用户身份调用，靠单点登录 Cookie 透传。
 * 控制台页面、接口调用与 MCP 调用走的是同一个 authenticate：scheme 固定是 "sso"，拿到的是请求头与 Cookie。
 *
 * 要做的事：
 *   1. 从 input.cookies 里取平台的单点登录 Cookie（或 Authorization: Bearer 里的服务令牌），向平台的会话服务核对；
 *   2. 核对通过后装成 Caller 返回：id 是 userId，roles 与 isAdmin 来自平台；核对不了返回 null，不要抛错；
 *   3. 把出示过的凭据原样放进 credentials（键用 Cookie 名），下游的凭据端口靠它以最终用户身份调平台；它绝不进日志与轨迹。
 * 控制台自己的登录页（选演示账号）是本机演示的；内网上页面从平台的单点登录进来，见本目录 README。
 */
import type { Authenticator } from "../ports.ts";
import type { SessionPort } from "../session.ts";
import { notConnectedError } from "./not-connected.ts";

export const AUTH_SPEC = { port: "入站鉴权（Authenticator）", file: "auth.ts", todo: "按单点登录 Cookie 核对会话，装成 Caller" } as const;

/** 没接上时的鉴权：一律不认。宁可谁都进不来，也不放行。 */
export function createIntranetAuthenticator(): Authenticator {
  return {
    async authenticate() {
      return null;
    },
  };
}

/**
 * 控制台会话（SessionPort）的内网实现：认人完全交给 Authenticator（平台单点登录 Cookie），
 * 不发登录 Cookie（登录在平台的单点登录里完成），登出也不做（平台清会话）。
 */
export function createIntranetSession(authenticator: Authenticator): SessionPort {
  return {
    async currentUser(input) {
      const caller = await authenticator.authenticate(input);
      return caller === null ? null : { id: caller.id, roles: caller.roles, isAdmin: caller.isAdmin };
    },
  };
}

/** 接好之后把 createIntranetAuthenticator 换成真的实现；想先显式报“未对接”时抛它。 */
export const authNotConnected = (): never => {
  throw notConnectedError(AUTH_SPEC, "authenticate");
};
