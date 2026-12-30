/**
 * 控制台会话的 Cookie 帮手。会话本身（SessionPort）在平台层：本机是演示账号（platform/local/memory-ports.ts），
 * 内网是平台单点登录（platform/intranet/auth.ts）；页面与接口只认端口，这里只剩发 Cookie 与把用户对上显示名。
 */
import { SESSION_COOKIE } from "../../platform/ports.ts";
import { isSecureRequest } from "../../platform/session.ts";
import type { SessionUser } from "../../platform/session.ts";
import type { GatewayRequest } from "../../gateway/types.ts";
import type { ConsoleState } from "./state.ts";
import type { ConsoleUser } from "./types.ts";

export { SESSION_COOKIE };

/** 把会话端口认出的用户对上演示账号的显示名与头衔（内网上没有演示账号，名字用 id 或端口带的名字）。 */
export function consoleUserOf(users: ConsoleUser[], user: SessionUser): ConsoleUser {
  const account = users.find((entry) => entry.id === user.id);
  return { id: user.id, name: account?.name ?? user.name ?? user.id, title: account?.title ?? user.title ?? "", isAdmin: user.isAdmin, roles: [...user.roles] };
}

/** 账号标识对应的显示名：先看平台用户目录，再看演示账号表，都没有就用标识本身。 */
export function displayNameOf(state: Pick<ConsoleState, "users" | "userNames">, id: string): string {
  return state.userNames?.get(id) ?? state.users.find((user) => user.id === id)?.name ?? id;
}

/** 会话 Cookie：Path 跟宿主前缀走（默认 /），HTTPS（含可信反代声明的）带 Secure。 */
const cookie = (name: string, value: string, maxAge: number | undefined, path: string, secure: boolean): string =>
  `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`;

export function loginCookie(token: string, name: string = SESSION_COOKIE, basePath = "", secure = false): string {
  return cookie(name, token, undefined, basePath === "" ? "/" : basePath, secure);
}

export function logoutCookie(name: string = SESSION_COOKIE, basePath = "", secure = false): string {
  return cookie(name, "", 0, basePath === "" ? "/" : basePath, secure);
}

/** 会话 Cookie 要不要带 Secure：直接 https 或可信反代声明 X-Forwarded-Proto=https。 */
export function secureCookie(req: GatewayRequest, trustedProxies: readonly string[]): boolean {
  return isSecureRequest(req, req.remoteAddress, trustedProxies);
}

/** 跨站请求防护：非 GET/HEAD 且带 Origin 的请求，Origin 的主机必须与 Host 一致，否则拒绝。 */
export function denyCrossSite(req: GatewayRequest): boolean {
  const method = req.method.trim().toUpperCase();
  if (method === "GET" || method === "HEAD") return false;
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  let host = "";
  try {
    host = new URL(origin).host;
  } catch {
    return true;
  }
  return host !== (req.headers.host ?? "");
}
