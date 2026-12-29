/**
 * 内网对接 · 单点登录提供方（SsoProvider）。对接进度：未对接（契约就绪，实现由外部 overlay 提供）。
 *
 * 这是 DSP 核心与平台单点登录之间的全部接缝：DSP 不写华为域名、不写 W3 参数，也不依赖任何 SSO SDK。
 * 外部 overlay 实现真实的 HuaweiW3SsoProvider（登录跳转、回调换票、Cookie 校验、登出、续期），
 * 由平台装配入口注入；本机联调可以用 devLogin（仅本地，生产必须不提供，见 ssoDevLoginEnabled）。
 *
 * 生产启动要求（决策 D159）：
 *   · 配置 DSP_SSO_AUTHORIZE_URL / DSP_SSO_LOGOUT_URL（SSO_ENV，进统一配置的白名单）；
 *   · 关闭 DSP_SSO_DEV_LOGIN；
 *   · 回调地址登记为 https://<dsp-host><DSP_BASE_PATH>/console/api/sso/callback。
 * 必须确认的平台事实：hwsso_login / token_login 的 Domain、Path、Secure、SameSite；用户信息接口；
 * roleType 到 roles / isAdmin 的映射；登出是否同时清两个 Cookie。
 */
import type { Caller } from "../../core/types.ts";
import type { AuthenticatorInput } from "../ports.ts";
import type { SessionUser } from "../session.ts";
import { SSO_ENV } from "../config.ts";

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
}

/** DSP_SSO_DEV_LOGIN 开没开：仅本机联调用；生产必须关掉。 */
export function ssoDevLoginEnabled(env: NodeJS.ProcessEnv): boolean {
  return ["1", "true", "yes"].includes((env[SSO_ENV.devLogin] ?? "").trim().toLowerCase());
}

/**
 * 没接上时的单点登录提供方：一律没配好、一律不认人。宁可页面降级、接口 401，也不放行。
 * 外部 overlay 接好后把它换成真实的实现（华为 W3 的域名与参数只在 overlay 里）。
 */
export function createIntranetSsoProvider(): SsoProvider {
  return {
    name: "unconnected",
    isConfigured() {
      return false;
    },
    buildAuthorizeUrl() {
      return null;
    },
    buildLogoutUrl() {
      return null;
    },
    async authenticate() {
      return null;
    },
  };
}
