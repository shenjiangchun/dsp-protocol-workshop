/**
 * 单点登录契约（决策 D165）：DSP 核心的页面框架只认这个接口，与 ports.ts 同级的契约文件。
 * 核心不写华为域名、不写 W3 参数；内网（或外部 overlay）实现真实的 HuaweiW3SsoProvider 并注入。
 * 未对接的实现见 platform/intranet/sso.ts（一律没配好、不认人）。
 */
import type { Caller } from "../core/types.ts";
import type { AuthenticatorInput } from "./ports.ts";
import type { SessionUser } from "./session.ts";

/** 平台回跳（回调）的入参：查询串里带 code / token_login 这类票据，具体看平台协议。 */
export interface SessionCallbackInput {
  headers: Record<string, string>;
  cookies: Record<string, string>;
  query: Record<string, string | string[]>;
}

/** 登录成功的结果：用户与会话令牌（令牌怎么下发、怎么校验由提供方与宿主决定）。 */
export interface SsoLoginResult {
  user: SessionUser;
  token: string;
}

export interface SsoProvider {
  /** 提供方的标识，例如 huawei-w3、semantic-platform。 */
  readonly name: string;
  /** 配了 SSO 入口才返回 true；false 时页面按本地联调降级。 */
  isConfigured(): boolean;
  /** 登录跳转地址（华为 W3 authorize）；没配好返回 null。 */
  buildAuthorizeUrl(input: { returnTo: string; state?: string }): string | null;
  /** 登出跳转地址；没配好返回 null。 */
  buildLogoutUrl(input: { returnTo: string }): string | null;
  /** 入站 Cookie（hwsso_login / token_login）→ 调用者；核对不了返回 null，不要抛错。 */
  authenticate(input: AuthenticatorInput): Promise<Caller | null>;
  /** 平台回跳带 code/票据 → 换会话。 */
  callback?(input: SessionCallbackInput): Promise<SsoLoginResult | null>;
  /** 仅本地联调：按账号换令牌。生产实现必须不提供（dev login 关闭后接口返回 400）。 */
  devLogin?(account: string): Promise<SsoLoginResult | null>;
  /** 仅本地联调：可用账号标识清单（页面提示与错误文案列出，避免用户猜账号）。生产实现不提供。 */
  devAccounts?(): readonly string[];
}
