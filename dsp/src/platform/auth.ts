/**
 * 鉴权契约（决策 D179）：通用能力的全部接口（控制台接口、数据服务接口 /v1、MCP、文件与任务入口）
 * 统一经鉴权拦截器（adapters/console/auth-guard.ts）按请求带来的 Cookie 认人；拦截器只认这里的 CookieAuthProvider。
 *
 * 内网接入：在 platform/intranet/ 里实现 CookieAuthProvider（拿 Cookie 调平台的单点登录会话校验），
 * 未对接时一律不认（fail-closed）；本机用演示令牌的实现。没有 provider 的实现时也可以立刻接上：
 * 登录页链接由配置 DSP_LOGIN_URL 指定（前端登录跳转页跳过去），非内网演示登录开关见 DSP_DEMO_LOGIN。
 */
import type { Caller } from "../core/types.ts";
import type { Authenticator } from "./ports.ts";

/** 鉴权拦截器交给提供方的入参：请求头与 Cookie。 */
export interface AuthCheckInput {
  headers: Record<string, string>;
  cookies: Record<string, string>;
}

/**
 * Cookie 校验提供方：鉴权拦截器的具体鉴权逻辑留在这里。
 * 内网实现这一个接口（或实现平台的 Authenticator 端口后用 cookieAuthFromAuthenticator 包一层）即可接入内网鉴权体系。
 */
export interface CookieAuthProvider {
  /** 提供方标识（如 intranet-sso、demo）。 */
  readonly name: string;
  /** 按请求带来的 Cookie 认人；未登录或凭据无效返回 null，不抛错。 */
  authenticate(input: AuthCheckInput): Promise<Caller | null>;
}

/** 把入站鉴权端口（Authenticator，按 Cookie 认人）包成鉴权拦截器用的 CookieAuthProvider；本机与内网的 Authenticator 实现直接可用。 */
export function cookieAuthFromAuthenticator(authenticator: Authenticator, name: string): CookieAuthProvider {
  return {
    name,
    authenticate: (input) => authenticator.authenticate({ scheme: "sso", headers: input.headers, cookies: input.cookies }),
  };
}
