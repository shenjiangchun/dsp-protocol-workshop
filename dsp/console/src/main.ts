/**
 * 页面入口：会话、哈希路由、外框。
 *
 *   #/services                       数据服务列表（可按数据源筛选 ?ds=）
 *   #/service/<id>?tab=…&version=…   服务详情：overview｜steps｜protocol｜versions｜calls｜debug
 *   #/create                         新建服务（对话 → 调试 → 完成）
 *   #/monitor                        调用监控
 *   #/login                          登录
 *   #/login-redirect                 登录跳转页：没有 Cookie 时跳到配置的登录页链接（DSP_LOGIN_URL）
 */
import { drawChrome, drawUser } from "./chrome.ts";
import { bailToLogin, isUnauthorized, loadSession, state, user } from "./state.ts";
import { button, stateBox } from "./ui.ts";
import { renderService } from "./views/detail.ts";
import { renderCreate } from "./views/create.ts";
import { renderLogin } from "./views/login.ts";
import { renderLoginRedirect } from "./views/login-redirect.ts";
import { renderMonitor } from "./views/monitor.ts";
import { renderServices } from "./views/services.ts";

type View = (main: HTMLElement, params: URLSearchParams, segs: readonly string[]) => Promise<void> | void;

interface Route {
  title: string;
  nav?: string;
  /** 不需要登录。 */
  public?: boolean;
  run: View;
}

const ROUTES: Readonly<Record<string, Route>> = {
  services: { title: "数据服务", nav: "services", run: renderServices },
  service: { title: "服务详情", nav: "services", run: renderService },
  create: { title: "新建服务", nav: "create", run: renderCreate },
  monitor: { title: "调用监控", nav: "monitor", run: renderMonitor },
  login: { title: "登录", public: true, run: renderLogin },
  "login-redirect": { title: "登录跳转", public: true, run: renderLoginRedirect },
};

function parseHash(): { segs: string[]; params: URLSearchParams } {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const [path = "", search = ""] = raw.split("?", 2);
  return { segs: path.split("/").filter((part) => part !== "").map((part) => decodeURIComponent(part)), params: new URLSearchParams(search) };
}

/** 每次渲染一个序号；慢请求回来时序号不对就丢弃，避免旧结果盖掉新页面。 */
let ticket = 0;

async function render(): Promise<void> {
  const main = document.getElementById("main");
  if (main === null) return;
  const mine = ++ticket;
  const { segs, params } = parseHash();
  // 换页面就回到顶部，不沿用上一页的滚动位置
  window.scrollTo(0, 0);
  const route = ROUTES[segs[0] ?? "services"] ?? ROUTES.services!;
  drawChrome(route.nav, route.title);
  main.replaceChildren(stateBox("loading", "加载中…"));
  try {
    if (!route.public && state.session === null) await loadSession();
    // 会话是异步取的：取到后把右上角的登录人补上
    drawUser();
    if (!route.public && user() === null) {
      bailToLogin();
      return;
    }
    await route.run(main, params, segs);
  } catch (err) {
    if (mine !== ticket) return;
    if (isUnauthorized(err)) {
      state.session = null;
      bailToLogin();
      return;
    }
    main.replaceChildren(stateBox("error", "页面没有加载出来", err instanceof Error ? err.message : String(err), [
      button("重试", { iconName: "refresh", onClick: () => { void render(); } }),
    ]));
  }
}

window.addEventListener("hashchange", () => { void render(); });
void render();
