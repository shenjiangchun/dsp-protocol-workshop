// 登录跳转页的地址（决策 D179）：DSP_LOGIN_URL 可带 {back} 占位符，换成 URL 编码的回来地址；不带则原样跳转。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { loginRedirectUrl } from "../console/src/redirect.ts";

describe("登录跳转页地址（决策 D179）", () => {
  test("带 {back} 占位符：换成 URL 编码的回来地址", () => {
    const back = "http://127.0.0.1:8788/console/#/services";
    assert.equal(loginRedirectUrl("https://sso.example/login?back={back}", back), `https://sso.example/login?back=${encodeURIComponent(back)}`);
    assert.equal(loginRedirectUrl("https://sso.example/login?back={back}", back).includes(back), false, "回来地址做过 URL 编码");
  });

  test("不带占位符：原样跳转", () => {
    assert.equal(loginRedirectUrl("https://sso.example/login", "http://x/console/"), "https://sso.example/login");
  });
});
