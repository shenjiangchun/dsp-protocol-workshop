/**
 * 控制台会话的 Cookie 帮手。会话本身（SessionPort）在平台层：本机是演示账号（platform/local/memory-ports.ts），
 * 内网是平台单点登录（platform/intranet/auth.ts）；页面与接口只认端口，这里只剩发 Cookie 与把用户对上显示名。
 */
import { SESSION_COOKIE } from "../../platform/ports.ts";
import type { SessionUser } from "../../platform/session.ts";
import type { ConsoleUser } from "./types.ts";

export { SESSION_COOKIE };

/** 把会话端口认出的用户对上演示账号的显示名与头衔（内网上没有演示账号，名字用 id 或端口带的名字）。 */
export function consoleUserOf(users: ConsoleUser[], user: SessionUser): ConsoleUser {
  const account = users.find((entry) => entry.id === user.id);
  return { id: user.id, name: account?.name ?? user.name ?? user.id, title: account?.title ?? "", isAdmin: user.isAdmin, roles: [...user.roles] };
}

const cookie = (name: string, value: string, maxAge?: number): string =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${maxAge === undefined ? "" : `; Max-Age=${maxAge}`}`;

export function loginCookie(token: string, name: string = SESSION_COOKIE): string {
  return cookie(name, token);
}

export function logoutCookie(name: string = SESSION_COOKIE): string {
  return cookie(name, "", 0);
}
