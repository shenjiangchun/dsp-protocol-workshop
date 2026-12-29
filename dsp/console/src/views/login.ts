/**
 * 登录页：选一个演示账号。演示环境没有密码。
 */
import type { SessionView } from "../../../src/adapters/console/types.ts";
import { api } from "../api.ts";
import { go, loadSession, state, user } from "../state.ts";
import { button, h, tag, toast } from "../ui.ts";

export async function renderLogin(main: HTMLElement, params: URLSearchParams): Promise<void> {
  const back = params.get("back") ?? "#/services";
  const session: SessionView = state.session ?? (await loadSession());
  const current = user();

  const cards = session.accounts.map((account) => {
    const roles = h("div", { class: "chips" });
    if (account.isAdmin) roles.appendChild(tag("管理员", "tag-info"));
    for (const role of account.roles) roles.appendChild(tag(role, "tag-second"));
    return h("button", { class: `account ${current?.id === account.id ? "is-current" : ""}`, type: "button", onClick: async (event: MouseEvent) => {
      const el = event.currentTarget as HTMLButtonElement;
      el.disabled = true;
      try {
        await api.login(account.id);
        await loadSession();
        toast(`欢迎，${account.name}`);
        go(back);
      } catch (err) {
        el.disabled = false;
        toast(err instanceof Error ? err.message : String(err), "danger");
      }
    } },
      h("span", { class: "avatar avatar-lg", "aria-hidden": "true" }, account.name.slice(0, 1)),
      h("b", null, account.name), h("span", { class: "muted small" }, `${account.title} · 账号 ${account.id}`), roles);
  });

  main.replaceChildren(h("div", { class: "login-layout" },
    h("section", { class: "panel login-card" },
      h("div", { class: "stack" },
        h("h1", null, "登录协议工坊"),
        h("p", { class: "muted" }, "这是本机演示环境：数据与调用历史是编造的，账号没有密码，点一下就以这个人的身份登录。登录身份决定激活资格、试调用与 MCP 调用的鉴权结果。"),
        session.notice === "" ? "" : h("div", { class: "warn-box" }, h("div", null, h("b", null, "说明"), h("p", null, session.notice)))),
      // 单点登录（决策 D165）：配置了提供方就显示 SSO 入口，跳到统一认证、回来自动登录
      session.sso?.configured === true && session.sso.login !== undefined
        ? h("div", { class: "stack" },
            h("button", { class: "account", type: "button", onClick: () => { window.location.href = `${session.sso?.login}?back=${encodeURIComponent(back)}`; } },
              h("span", { class: "avatar avatar-lg", "aria-hidden": "true" }, "S"),
              h("b", null, "平台单点登录"),
              h("span", { class: "muted small" }, "跳转到统一认证（华为 W3），认证回来后自动登录并回到刚才的页面")),
            cards.length === 0 ? "" : h("p", { class: "muted small" }, "或选择一个演示账号："))
        : "",
      h("div", { class: "accounts" }, ...cards),
      current === null ? "" : h("div", { class: "row" }, h("span", { class: "muted small" }, `当前登录：${current.name}`), button(`继续以 ${current.name} 的身份使用`, { kind: "primary", iconName: "arrow", onClick: () => go(back) })))));
}
