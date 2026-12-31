/**
 * 外框：面包屑与右上角的登录人。
 */
import { state, user, go } from "./state.ts";
import { api } from "./api.ts";
import { button, h, icon } from "./ui.ts";

const NAV: Readonly<Record<string, string>> = { services: "数据服务", create: "新建服务", monitor: "调用监控", login: "登录" };

export function drawChrome(nav: string | undefined, title: string): void {
  for (const link of document.querySelectorAll<HTMLElement>("#nav a")) {
    if (link.dataset.nav === nav) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  setCrumbs([{ label: NAV[nav ?? ""] ?? title, href: nav === undefined ? undefined : `#/${nav}` }, ...(title !== (NAV[nav ?? ""] ?? title) ? [{ label: title }] : [])]);
  drawUser();
}

export function setCrumbs(items: ReadonlyArray<{ label: string; href?: string }>): void {
  const crumbs = document.getElementById("crumbs");
  if (crumbs === null) return;
  crumbs.replaceChildren();
  items.forEach((item, index) => {
    if (index > 0) crumbs.appendChild(h("span", { class: "sep", "aria-hidden": "true" }, "/"));
    crumbs.appendChild(item.href === undefined ? h("span", null, item.label) : h("a", { href: item.href }, item.label));
  });
}

export function drawUser(): void {
  const me = document.getElementById("me");
  if (me === null) return;
  const current = user();
  if (current === null || state.session === null) {
    me.replaceChildren(h("span", null, "未登录"), button("登录", { size: "sm", onClick: () => go("#/login") }));
    return;
  }
  const local = state.session.mode !== "intranet";
  const notice = h("span", { class: "muted" }, local ? `演示账号 ${current.id}` : `账号 ${current.id}`);
  const switcher = button("切换账号", { size: "sm", iconName: "refresh", title: local ? "演示环境：换个账号登录" : "换一个账号登录", onClick: () => go("#/login") });
  const logout = button("登出", {
    size: "sm", iconName: "x", onClick: async () => {
      try {
        await api.logout();
        state.session = await api.session();
        go("#/login");
      } catch (err) {
        window.alert(err instanceof Error ? err.message : String(err));
      }
    },
  });
  me.replaceChildren(
    h("span", { class: "user-box" }, h("span", { class: "avatar", "aria-hidden": "true" }, current.name.slice(0, 1)), h("span", null, h("b", null, current.name), ` · ${current.title}`)),
    notice, local ? switcher : "", logout);
}

/** 当前登录人的头像加名字。 */
export function meBadge(): HTMLElement {
  const current = user();
  return h("span", { class: "user-box" }, icon("info"), current === null ? "未登录" : `以 ${current.name}（${current.title}）的身份操作`);
}
