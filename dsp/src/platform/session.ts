/**
 * 控制台会话（宿主契约）：登录、当前用户、登出。与 ports.ts 一样是协议平台的实现可以直接引用的契约文件。
 *
 * 控制台页面只认这个端口，演示账号与平台单点登录是同一种东西的两个实现：
 *   · 本机（platform/local/memory-ports.ts）：演示账号——按令牌认人、按账号名登录；
 *   · 内网（platform/intranet/auth.ts）：平台单点登录——只认 Cookie，不发 Cookie，登录与登出在平台的单点登录里完成。
 */
import type { AuthenticatorInput } from "./ports.ts";

export interface SessionUser {
  id: string;
  name?: string;
  roles: readonly string[];
  isAdmin: boolean;
}

/** 控制台登录的入参：演示账号要一个 account 标识；单点登录实现用不上。 */
export interface SessionLoginInput {
  headers: Record<string, string>;
  cookies: Record<string, string>;
  account?: string;
}

export interface SessionPort {
  /** 从请求认出当前用户；认不出返回 null。 */
  currentUser(input: AuthenticatorInput): Promise<SessionUser | null>;
  /** 登录：返回用户与要下发的会话令牌。单点登录实现可以没有（平台自己发 Cookie）。 */
  login?(input: SessionLoginInput): Promise<{ user: SessionUser; token: string } | null>;
  /** 登出。单点登录实现可以没有（平台清会话）。 */
  logout?(input: AuthenticatorInput): Promise<void>;
}
