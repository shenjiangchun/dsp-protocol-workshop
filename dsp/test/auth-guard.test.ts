// 鉴权拦截器（决策 D179）：通用能力的所有接口先过拦截器；按 Cookie 调 CookieAuthProvider 认人；
// 演示登录开关打开时整段跳过；公开路径（登录入口、页面与静态资源、演示外部接口）不拦截。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { authGuard, isPublicPath } from "../src/adapters/console/auth-guard.ts";
import type { ConsoleState } from "../src/adapters/console/state.ts";
import type { Caller } from "../src/core/types.ts";
import type { GatewayRequest } from "../src/gateway/types.ts";
import type { CookieAuthProvider } from "../src/platform/auth.ts";

const caller: Caller = { id: "u-1", roles: [], isAdmin: true, credentials: {} };

const request = (path: string, cookies: Record<string, string> = {}): GatewayRequest => ({ method: "GET", path, query: {}, headers: {}, cookies });

const stateWith = (cookieAuth?: CookieAuthProvider, demoLogin?: boolean): ConsoleState =>
  ({ cookieAuth, ...(demoLogin === true ? { demoLogin: true } : {}) }) as unknown as ConsoleState;

describe("鉴权拦截器（决策 D179）", () => {
  test("公开路径：登录入口、页面、静态资源、演示外部接口不拦截", () => {
    for (const path of ["/", "/console", "/console/", "/console/static/src/main.ts", "/console/api/session", "/console/api/sso/login", "/console/api/sso/callback", "/console/api/sso/logout", "/console/api/login", "/console/api/logout", "/demo-api/exchange-rate"]) {
      assert.equal(isPublicPath(path), true, path);
    }
    for (const path of ["/console/api/services", "/console/api/calls", "/v1/sales/region-summary", "/dsp/files/abc", "/mcp", "/dsp/jobs/1", "/dsp/events/topic"]) {
      assert.equal(isPublicPath(path), false, path);
    }
  });

  test("按 Cookie 调 CookieAuthProvider 认人：认出来放行并带回调用者", async () => {
    const seen: Record<string, string>[] = [];
    const provider: CookieAuthProvider = {
      name: "test",
      async authenticate(input) {
        seen.push(input.cookies);
        return input.cookies["sso_ticket"] === "ok" ? caller : null;
      },
    };
    const out = await authGuard(stateWith(provider), request("/console/api/services", { sso_ticket: "ok" }));
    assert.equal(out.deny, undefined);
    assert.deepEqual(out.caller, caller);
    assert.deepEqual(seen, [{ sso_ticket: "ok" }]);
  });

  test("认不出（null）、没接提供方、提供方抛错：一律 401（fail-closed）", async () => {
    const deny = async (cookieAuth?: CookieAuthProvider): Promise<void> => {
      const out = await authGuard(stateWith(cookieAuth), request("/console/api/services", { sso_ticket: "bad" }));
      assert.equal(out.caller, undefined);
      assert.equal(out.deny?.status, 401);
      const body = JSON.parse(String(out.deny?.body)) as { error: { code: string; message: string } };
      assert.equal(body.error.code, "AUTH");
      assert.match(body.error.message, /还没有登录/);
    };
    await deny({ name: "null", authenticate: async () => null });
    await deny(undefined);
    await deny({ name: "boom", authenticate: async () => { throw new Error("核对服务不可用"); } });
  });

  test("演示登录开关打开：整段跳过（不调用提供方、不带 Cookie 也放行）", async () => {
    let called = 0;
    const provider: CookieAuthProvider = { name: "test", authenticate: async () => { called += 1; return null; } };
    const out = await authGuard(stateWith(provider, true), request("/console/api/services"));
    assert.equal(out.deny, undefined);
    assert.equal(out.caller, undefined);
    assert.equal(called, 0);
  });

  test("公开路径不调用提供方；MCP 由 handleMcp 在 Host/Origin 与版本检查之后认人", async () => {
    let called = 0;
    const provider: CookieAuthProvider = { name: "test", authenticate: async () => { called += 1; return null; } };
    for (const path of ["/console/api/session", "/console/static/src/main.js", "/demo-api/x", "/mcp"]) {
      const out = await authGuard(stateWith(provider), request(path));
      assert.equal(out.deny, undefined, path);
    }
    assert.equal(called, 0);
  });
});
