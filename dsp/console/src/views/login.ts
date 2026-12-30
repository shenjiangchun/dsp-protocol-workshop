/**
 * 登录页：单点登录入口、内网账号登录（devLogin，仅本地联调）或选一个演示账号。演示环境没有密码。
 */
import type { SessionView } from "../../../src/adapters/console/types.ts";
import { api, describeError } from "../api.ts";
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
        const described = describeError(err);
        toast(described.hint === undefined ? described.title : `${described.title}（${described.hint}）`, "danger");
      }
    } },
      h("span", { class: "avatar avatar-lg", "aria-hidden": "true" }, account.name.slice(0, 1)),
      h("b", null, account.name), h("span", { class: "muted small" }, `${account.title} · 账号 ${account.id}`), roles);
  });

  // 单点登录（决策 D165）：配置了提供方就显示 SSO 入口，跳到统一认证、回来自动登录
  const ssoLogin = session.sso?.configured === true ? session.sso.login : undefined;
  const ssoButton = ssoLogin === undefined
    ? null
    : h("div", { class: "stack" },
        h("button", { class: "account", type: "button", onClick: () => { window.location.href = `${ssoLogin}?back=${encodeURIComponent(back)}`; } },
          h("span", { class: "avatar avatar-lg", "aria-hidden": "true" }, "S"),
          h("b", null, "平台单点登录"),
          h("span", { class: "muted small" }, "跳转到统一认证（华为 W3），认证回来后自动登录并回到刚才的页面")),
        cards.length === 0 ? "" : h("p", { class: "muted small" }, "或选择一个演示账号："));

  // 内网联调（决策 D178）：平台只开了测试登录、没配 SSO 入口时（configured=false），给一个内网账号输入框
  const devAccounts = session.sso?.devAccounts ?? [];
  const devLogin = session.sso?.devLogin !== true ? null : (() => {
    const account = h("input", { type: "text", placeholder: devAccounts.length > 0 ? `内网账号（如 ${devAccounts[0]}）` : "内网账号（如 s00807290）", "aria-label": "内网账号" });
    account.style.width = "260px";
    const submit = button("账号登录", {
      kind: ssoButton === null ? "primary" : "ghost",
      onClick: async () => {
        const value = account.value.trim();
        if (value === "") return toast("先填内网账号", "danger");
        submit.disabled = true;
        try {
          await api.login(value);
          await loadSession();
          toast(`欢迎，${value}`);
          go(back);
        } catch (err) {
          submit.disabled = false;
          const described = describeError(err);
          toast(described.hint === undefined ? described.title : `${described.title}（${described.hint}）`, "danger");
        }
      },
    });
    return h("div", { class: "stack" },
      h("div", { class: "row" }, account, submit),
      devAccounts.length === 0 ? "" : h("p", { class: "muted small" }, `可用演示账号：${devAccounts.join("、")}（也可以用上面的平台单点登录选账号）`));
  })();

  const description = ssoLogin !== undefined
    ? "从平台单点登录进入；登录成功后回到这里，身份决定激活资格、试调用与 MCP 调用的鉴权结果。"
    : session.sso?.devLogin === true
      ? "内网联调：输入内网账号，用平台测试登录接口换令牌（仅测试环境开放）。身份决定激活资格、试调用与 MCP 调用的鉴权结果。"
      : "这是本机演示环境：数据与调用历史是编造的，账号没有密码，点一下就以这个人的身份登录。登录身份决定激活资格、试调用与 MCP 调用的鉴权结果。";

  // 没有任何登录方式时别留一张空白页：说清楚缺什么（内网只开 devLogin 时曾经空白）
  const none = ssoButton === null && devLogin === null && cards.length === 0
    ? h("div", { class: "warn-box" }, h("div", null, h("b", null, "没有可用的登录方式"), h("p", null, "平台没有配置单点登录，也没有演示账号。请让平台配置 SSO 入口，或在本机用演示模式启动。")))
    : "";

  main.replaceChildren(h("div", { class: "login-layout" },
    h("section", { class: "panel login-card" },
      h("div", { class: "stack" },
        h("h1", null, "登录协议工坊"),
        h("p", { class: "muted" }, description),
        session.notice === "" ? "" : h("div", { class: "warn-box" }, h("div", null, h("b", null, "说明"), h("p", null, session.notice)))),
      ssoButton ?? "",
      none,
      devLogin ?? "",
      h("div", { class: "accounts" }, ...cards),
      current === null ? "" : h("div", { class: "row" }, h("span", { class: "muted small" }, `当前登录：${current.name}`), button(`继续以 ${current.name} 的身份使用`, { kind: "primary", iconName: "arrow", onClick: () => go(back) })))));
}
