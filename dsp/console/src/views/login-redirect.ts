/**
 * 登录跳转页（决策 D179）：没有 Cookie（或登录已过期）时先把用户带到这里，
 * 再跳转到配置的登录页链接（DSP_LOGIN_URL，内网的 SSO 认证页面）。
 * 登录页链接可带 {back} 占位符（换成登录后回来的完整地址）；没配置登录页链接时回落到本机登录页 #/login。
 */
import { loginRedirectUrl } from "../redirect.ts";
import { go, loadSession, state, user } from "../state.ts";
import { h } from "../ui.ts";

export async function renderLoginRedirect(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const session = state.session ?? (await loadSession());
  const back = params.get("back") ?? "#/services";
  const loginUrl = session.sso?.loginUrl;
  // 已经登录了：直接回去
  if (user() !== null) {
    go(back);
    return;
  }
  // 没配登录页链接：回落到本机登录页（演示账号 / devLogin）
  if (loginUrl === undefined || loginUrl === "") {
    go(`#/login?back=${encodeURIComponent(back)}`);
    return;
  }
  const backUrl = `${window.location.origin}${window.location.pathname}${back}`;
  const target = loginRedirectUrl(loginUrl, backUrl);
  main.replaceChildren(h("div", { class: "login-layout" },
    h("section", { class: "panel login-card" },
      h("div", { class: "stack" },
        h("h1", null, "正在跳转到登录页…"),
        h("p", { class: "muted" }, "还没有登录或登录已过期，正在带你去统一登录。"),
        h("a", { class: "btn", href: target }, "如果没有自动跳转，点这里")))));
  window.location.replace(target);
}
