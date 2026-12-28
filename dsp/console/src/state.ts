/**
 * 页面共享的会话状态与导航。
 */
import type { ConsoleUser, SessionView } from "../../src/adapters/console/types.ts";
import { api, ApiError } from "./api.ts";

export const state: { session: SessionView | null } = { session: null };

export function user(): ConsoleUser | null {
  return state.session?.user ?? null;
}

export function isAdmin(): boolean {
  return user()?.isAdmin === true;
}

export async function loadSession(): Promise<SessionView> {
  state.session = await api.session();
  return state.session;
}

export function go(hash: string): void {
  if (window.location.hash === hash) window.dispatchEvent(new HashChangeEvent("hashchange"));
  else window.location.hash = hash;
}

/** 接口报 401 时回到登录页，登录后回到原来的位置。 */
export function bailToLogin(): void {
  const back = encodeURIComponent(window.location.hash || "#/services");
  go(`#/login?back=${back}`);
}

export function isUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}
