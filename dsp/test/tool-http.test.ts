import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DspError } from "../src/core/errors.ts";
import type { Table } from "../src/core/table.ts";
import type { OutboundResponse } from "../src/platform/ports.ts";
import type { BodyPlan, HttpRendered, PlanStep } from "../src/protocol/plan.ts";
import { HTTP_MAX_RESPONSE_BYTES, httpTool } from "../src/tools/http.ts";
import {
  SECRET_VALUES,
  FakeArtifactStore,
  FakeCredentialPort,
  FakeHttpPort,
  FakeOutboundPolicy,
  assertLocated,
  assertNoCredentialLeak,
  callerPrincipal,
  connectionError,
  errorText,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  ownerPrincipal,
  timeoutError,
  type RuntimeOptions,
} from "./tools-helpers.ts";

type HttpBody = Extract<BodyPlan, { kind: "http" }>;
type ResponseBody = OutboundResponse["body"];

const ADDRESS = "https://api.example.com/v1/tickets";
const DAY = 24 * 60 * 60 * 1000;

/** 一个只读的 GET 请求。 */
function request(overrides: Partial<HttpRendered> = {}): HttpRendered {
  return { method: "GET", url: ADDRESS, headers: {}, effect: "read", ...overrides };
}

function httpStep(body: Partial<HttpBody> = {}, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("http", { kind: "http", render: () => request(), effect: "read", ...body }, extra);
}

/** 四个端口齐全的一套假实现；ports 里写 null 可以去掉某个端口。 */
function setup({ ports, ...rest }: RuntimeOptions = {}) {
  const http = new FakeHttpPort();
  const outbound = new FakeOutboundPolicy();
  const credentials = new FakeCredentialPort();
  const artifacts = new FakeArtifactStore();
  const rt = makeRuntime({ ...rest, ports: { http, outbound, credentials, artifacts, ...ports } });
  return { http, outbound, credentials, artifacts, rt };
}

/** 返回某个状态码与响应体的一套假实现。 */
function respond(status: number, body: ResponseBody = "") {
  const rig = setup();
  rig.http.response = { status, headers: {}, body };
  return rig;
}

/** 取发出去的那个请求（断言只有一个）。 */
function sentRequest(http: FakeHttpPort) {
  assert.equal(http.sent.length, 1, "应发出一个请求");
  const sent = http.sent[0];
  assert.ok(sent !== undefined);
  return sent;
}

describe("http：正常路径", () => {
  test("渲染请求并发出：方法、地址、操作性质、超时、大小上限、上下文", async () => {
    const { http, rt } = setup();
    const step = httpStep({}, { timeoutMs: 8000 });

    await httpTool.run(makeCall(step, { rt }));

    const sent = sentRequest(http);
    assert.equal(sent.method, "GET");
    assert.equal(sent.url, ADDRESS);
    assert.equal(sent.effect, "read");
    assert.equal(sent.timeoutMs, 8000);
    assert.equal(sent.maxBytes, HTTP_MAX_RESPONSE_BYTES);
    assert.deepEqual(sent.headers, {});
    assert.deepEqual(sent.context, { runId: "run-1", principal: callerPrincipal, signal: rt.signal });
    assert.equal(Object.hasOwn(sent, "body"), false);
    assert.equal(rt.httpCalls, 1);
  });

  test("请求里的方法、地址、请求头、请求体来自渲染结果，入参与 ctx 经作用域进入", async () => {
    const { http, rt } = setup();
    const body = { media: "application/json", text: '{"region":"east"}' };
    const step = httpStep({
      render: (scope) => request({ method: "post", url: `${ADDRESS}?region=${String(scope.region)}`, headers: { "X-Request-Id": String(scope.requestId) }, body }),
    });

    await httpTool.run(makeCall(step, { rt, scope: { region: "east", requestId: "r-1" } }));

    const sent = sentRequest(http);
    assert.equal(sent.method, "POST");
    assert.equal(sent.url, `${ADDRESS}?region=east`);
    assert.deepEqual(sent.headers, { "X-Request-Id": "r-1" });
    assert.deepEqual(sent.body, body);
  });

  test("步骤没有声明超时时用本次运行的上限", async () => {
    const { http, rt } = setup({ limits: { timeoutMs: 4000 } });
    await httpTool.run(makeCall(httpStep(), { rt }));
    assert.equal(sentRequest(http).timeoutMs, 4000);
  });

  test("没有声明 out 时默认 out 为 json：把响应体按 JSON 解析", async () => {
    const { http, rt } = setup();
    http.response = { status: 200, headers: { "content-type": "application/json" }, body: '{"data":[1,2],"ok":true}' };
    const result = await httpTool.run(makeCall(httpStep(), { rt }));
    assert.deepEqual(result, { products: { out: { data: [1, 2], ok: true } } });
  });

  test("出站白名单收到的是 URL 对象与操作性质", async () => {
    const { outbound, rt } = setup();
    await httpTool.run(makeCall(httpStep(), { rt }));
    assert.equal(outbound.calls.length, 1);
    const check = outbound.calls[0];
    assert.ok(check !== undefined);
    assert.ok(check.url instanceof URL);
    assert.equal(check.url.host, "api.example.com");
    assert.equal(check.effect, "read");
  });

  test("没有 auth、或 cred 写 none 时，不调用凭据端口", async () => {
    for (const body of [{}, { auth: { cred: "none" } }]) {
      const { credentials, rt } = setup();
      await httpTool.run(makeCall(httpStep(body), { rt }));
      assert.equal(credentials.calls.length, 0);
    }
  });
});

describe("http：凭据", () => {
  test("bearer 凭据放进 Authorization 头，值是凭据端口给的", async () => {
    const { http, credentials, rt } = setup();
    await httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt }));

    assert.equal(sentRequest(http).headers.Authorization, `Bearer ${SECRET_VALUES[0]}`);
    assert.deepEqual(credentials.calls, [{ ref: "secret:TOKEN", context: { runId: "run-1", principal: callerPrincipal, signal: rt.signal } }]);
  });

  test("cookie 凭据放进 Cookie 头，并保留协议里已有的 Cookie", async () => {
    const { http, rt } = setup();
    const step = httpStep({ render: () => request({ headers: { Cookie: "theme=dark" } }), auth: { cred: "caller:cookie" } });
    await httpTool.run(makeCall(step, { rt }));
    assert.equal(sentRequest(http).headers.Cookie, `theme=dark; SSO_SESSION=${SECRET_VALUES[2]}`);
  });

  test("协议里没有 Cookie 头时直接放凭据的 Cookie", async () => {
    const { http, rt } = setup();
    await httpTool.run(makeCall(httpStep({ auth: { cred: "caller:cookie" } }), { rt }));
    assert.equal(sentRequest(http).headers.Cookie, `SSO_SESSION=${SECRET_VALUES[2]}`);
  });

  test("header 凭据：没指定位置时用凭据端口给的头名", async () => {
    const { http, rt } = setup();
    await httpTool.run(makeCall(httpStep({ auth: { cred: "secret:KEY" } }), { rt }));
    assert.equal(sentRequest(http).headers["X-Api-Key"], SECRET_VALUES[1]);
  });

  test("auth 的 header 指定放置位置：header 与 bearer 凭据都把原值放到那里", async () => {
    const header = setup();
    await httpTool.run(makeCall(httpStep({ auth: { cred: "secret:KEY", header: "X-Token" } }), { rt: header.rt }));
    assert.deepEqual(sentRequest(header.http).headers, { "X-Token": SECRET_VALUES[1] });

    const bearer = setup();
    await httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN", header: "X-Auth" } }), { rt: bearer.rt }));
    assert.deepEqual(sentRequest(bearer.http).headers, { "X-Auth": SECRET_VALUES[0] });
  });

  test("凭据覆盖协议里同名（不区分大小写）的请求头，不产生重复", async () => {
    const { http, rt } = setup();
    const step = httpStep({ render: () => request({ headers: { authorization: "old", Accept: "application/json" } }), auth: { cred: "secret:TOKEN" } });
    await httpTool.run(makeCall(step, { rt }));
    assert.deepEqual(sentRequest(http).headers, { authorization: `Bearer ${SECRET_VALUES[0]}`, Accept: "application/json" });
  });
});

describe("http：写操作（决策 D132）", () => {
  test("接口调用口径（allowWrites=true）：effect=write 照常发送，白名单按 write 查", async () => {
    const { http, rt } = setup();
    const step = httpStep({ render: () => request({ method: "POST", effect: "write" }) });

    const result = await httpTool.run(makeCall(step, { rt }));

    assert.equal(http.sent.length, 1);
    assert.equal(http.sent[0]?.effect, "write");
    assert.deepEqual(Object.keys(result.products), ["out"]);
  });

  test("调试口径（allowWrites=false）：写操作未获准，不触碰任何端口", async () => {
    const { http, outbound, credentials, rt } = setup({ allowWrites: false });
    const step = httpStep({ render: () => request({ method: "POST", effect: "write" }) });

    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "FORBIDDEN", (e) => assert.match(e.message, /写操作未获准/));

    assert.equal(http.sent.length, 0);
    assert.equal(outbound.calls.length, 0);
    assert.equal(credentials.calls.length, 0);
    assert.equal(rt.httpCalls, 0);
    assertLocated(error, step);
  });

  test("步骤上声明的 effect=write 同样按开关放行或拒绝", async () => {
    const blocked = setup({ allowWrites: false });
    await expectDsp(() => httpTool.run(makeCall(httpStep({ effect: "write" }), { rt: blocked.rt })), "FORBIDDEN", (e) => assert.match(e.message, /写操作未获准/));
    assert.equal(blocked.http.sent.length, 0);
    const allowed = setup();
    await httpTool.run(makeCall(httpStep({ effect: "write" }), { rt: allowed.rt }));
    assert.equal(allowed.http.sent[0]?.effect, "write");
  });

  test("没有出站策略端口、或没有出站请求端口时，http 能力未启用", async () => {
    const noPolicy = setup({ ports: { outbound: null } });
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt: noPolicy.rt })), "TOOL", (e) => assert.match(e.message, /^http 能力未启用$/));
    assert.equal(noPolicy.http.sent.length, 0);

    const noHttp = setup({ ports: { http: null } });
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt: noHttp.rt })), "TOOL", (e) => assert.match(e.message, /http 能力未启用/));
    assert.equal(noHttp.outbound.calls.length, 0);
  });

  test("地址不在白名单时拒绝，提示需要登记；不发请求", async () => {
    const { http, outbound, rt } = setup();
    outbound.allowed = false;
    outbound.reason = "主机未登记";
    const step = httpStep();

    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "FORBIDDEN", (e) => {
      assert.match(e.message, /不在出站白名单里：主机未登记/);
      assert.equal(e.hint, "地址需要登记在出站白名单里");
      assert.deepEqual(e.detail, { host: "api.example.com", path: "/v1/tickets" });
    });

    assert.equal(http.sent.length, 0);
    assert.equal(rt.httpCalls, 0);
    assertLocated(error, step);
  });

  test("白名单判定返回得不合规时也按拒绝处理", async () => {
    const { outbound, http, rt } = setup();
    outbound.check = () => undefined as never;
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "FORBIDDEN", (e) => assert.match(e.message, /不在出站白名单里/));
    assert.equal(http.sent.length, 0);
  });

  test("caller: 凭据在主体是负责人时被拒，不调用凭据端口也不发请求", async () => {
    const { http, credentials, rt } = setup({ principal: ownerPrincipal });
    const step = httpStep({ auth: { cred: "caller:cookie" } });

    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "FORBIDDEN", (e) => {
      assert.match(e.message, /caller: 凭据只在运行身份是调用者时可用/);
      assert.match(e.hint ?? "", /secret: 或 service:/);
    });

    assert.equal(credentials.calls.length, 0);
    assert.equal(http.sent.length, 0);
    assertLocated(error, step);
  });

  test("非 caller: 凭据在负责人身份下照常可用", async () => {
    const { http, rt } = setup({ principal: ownerPrincipal });
    await httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt }));
    assert.equal(sentRequest(http).headers.Authorization, `Bearer ${SECRET_VALUES[0]}`);
  });

  test("没有凭据端口时解析不了凭据引用，不发请求", async () => {
    const { http, rt } = setup({ ports: { credentials: null } });
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /凭据端口未启用/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("凭据解析不到时报 AUTH，不发请求", async () => {
    const { http, credentials, rt } = setup();
    credentials.credentials["secret:TOKEN"] = null;
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt })), "AUTH", (e) =>
      assert.match(e.message, /凭据引用 secret:TOKEN 解析不到/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("凭据端口抛错时报 AUTH，不带出原始错误信息", async () => {
    const { http, credentials, rt } = setup();
    credentials.failure = new Error(`vault unreachable, token=${SECRET_VALUES[0]}`);
    const step = httpStep({ auth: { cred: "secret:TOKEN" } });

    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "AUTH", (e) => {
      assert.match(e.message, /凭据引用 secret:TOKEN 解析失败/);
      assert.equal(e.cause, undefined);
    });

    assert.equal(http.sent.length, 0);
    assertNoCredentialLeak(errorText(error));
    assertLocated(error, step);
  });

  test("凭据端口抛出的 DspError 原样返回", async () => {
    const { credentials, rt } = setup();
    credentials.failure = new DspError({ code: "AUTH", message: "未登录" });
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "caller:cookie" } }), { rt })), "AUTH", (e) => assert.equal(e.message, "未登录"));
  });

  test("凭据的值里有换行时拒绝发送", async () => {
    const { http, credentials, rt } = setup();
    credentials.credentials["secret:KEY"] = { kind: "header", name: "X-Api-Key", value: `a\r\nX-Injected: ${SECRET_VALUES[1]}` };
    const error = await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:KEY" } }), { rt })), "AUTH", (e) =>
      assert.match(e.message, /凭据的格式不合法/),
    );
    assert.equal(http.sent.length, 0);
    assertNoCredentialLeak(errorText(error));
  });

  test("凭据端口给的类型无法识别时报 AUTH", async () => {
    const { http, credentials, rt } = setup();
    credentials.credentials["secret:TOKEN"] = { kind: "query", value: SECRET_VALUES[0] } as never;
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt })), "AUTH", (e) =>
      assert.match(e.message, /凭据类型无法识别/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("auth 的 cred 是空的时报 AUTH", async () => {
    const { http, rt } = setup();
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "" } }), { rt })), "AUTH", (e) => assert.match(e.message, /凭据引用是空的/));
    assert.equal(http.sent.length, 0);
  });

  test("协议里的请求头含换行、名字不合法或值不是字符串时报 TOOL", async () => {
    const cases: Array<Record<string, unknown>> = [{ "X-Req": "a\r\nb" }, { "X Bad": "1" }, { "X-Num": 5 }];
    for (const headers of cases) {
      const { http, rt } = setup();
      await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => request({ headers: headers as Record<string, string> }) }), { rt })), "TOOL", (e) =>
        assert.match(e.message, /请求头/),
      );
      assert.equal(http.sent.length, 0);
    }
  });

  test("auth 的 header 名字不合法时报 TOOL", async () => {
    const { http, rt } = setup();
    await expectDsp(() => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:KEY", header: "X Token" } }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /header "X Token" 不合法/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("地址的协议不是 http 或 https 时拒绝", async () => {
    const { http, rt } = setup();
    await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => request({ url: "file:///etc/passwd" }) }), { rt })), "FORBIDDEN", (e) =>
      assert.match(e.message, /只支持 http 与 https，实际是 "file:"/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("地址不是合法的 URL、请求方法不支持时报 TOOL", async () => {
    const { http, rt } = setup();
    await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => request({ url: "not a url" }) }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /不是合法的 URL/),
    );
    await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => request({ method: "TRACE" }) }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /不支持的请求方法 "TRACE"/),
    );
    assert.equal(http.sent.length, 0);
  });
});

describe("http：响应", () => {
  test("5xx 报 TOOL，可重试类别是 5xx", async () => {
    const { rt } = respond(503, "busy");
    const step = httpStep();
    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "TOOL", (e) => {
      assert.match(e.message, /对方服务返回 503/);
      assert.deepEqual(e.detail, { status: 503, retryable: ["5xx"] });
      assert.match(e.hint ?? "", /retryOn=5xx/);
    });
    assertLocated(error, step);
  });

  test("4xx 报 TOOL，不带可重试标记，也不回显响应体", async () => {
    const { rt } = respond(404, '{"error":"private detail"}');
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => {
      assert.match(e.message, /对方返回 404/);
      assert.deepEqual(e.detail, { status: 404 });
      assert.ok(!e.message.includes("private detail"), "不应把响应体写进错误信息");
    });
  });

  test("401、403 这类鉴权失败同样不重试", async () => {
    for (const status of [401, 403]) {
      const { rt } = respond(status);
      await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => {
        assert.deepEqual(e.detail, { status });
      });
    }
  });

  test("3xx 是重定向：不跟随，按失败处理", async () => {
    const { rt } = respond(302);
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => {
      assert.match(e.message, /重定向（302）/);
      assert.match(e.hint ?? "", /最终地址/);
    });
  });

  test("2xx 都算成功", async () => {
    const noContent = respond(204);
    const result = await httpTool.run(makeCall(httpStep({}, { outs: [out("out", "text")] }), { rt: noContent.rt }));
    assert.deepEqual(result.products, { out: "" });

    const created = respond(201, '{"id":7}');
    const createdResult = await httpTool.run(makeCall(httpStep(), { rt: created.rt }));
    assert.deepEqual(createdResult.products, { out: { id: 7 } });
  });

  test("连接类错误转成 TOOL，可重试类别是 unavailable", async () => {
    const { http, rt } = setup();
    http.failure = connectionError("ECONNREFUSED");
    const step = httpStep();
    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "TOOL", (e) => {
      assert.match(e.message, /请求发送失败：ECONNREFUSED/);
      assert.deepEqual(e.detail, { retryable: ["unavailable"] });
    });
    assertLocated(error, step);
  });

  test("超时转成 TIMEOUT，可重试类别是 timeout", async () => {
    const { http, rt } = setup();
    http.failure = timeoutError();
    await expectDsp(() => httpTool.run(makeCall(httpStep({}, { timeoutMs: 1500 }), { rt })), "TIMEOUT", (e) => {
      assert.deepEqual(e.detail, { retryable: ["timeout"] });
      assert.match(e.message, /上限 1500 毫秒/);
    });
  });

  test("端口抛出的 DspError 原样返回", async () => {
    const { http, rt } = setup();
    const limit = new DspError({ code: "LIMIT", message: "响应过大" });
    http.failure = limit;
    const error = await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "LIMIT");
    assert.equal(error, limit);
  });

  test("响应体的字节数超过 5MB 上限时报 LIMIT（按 UTF-8 字节算，不按字符数）", async () => {
    const cjk = "汉字汉";
    assert.equal(Buffer.byteLength(cjk), 9);
    const exact = cjk + "a".repeat(HTTP_MAX_RESPONSE_BYTES - 9);
    const fits = respond(200, exact);
    const result = await httpTool.run(makeCall(httpStep({}, { outs: [out("out", "text")] }), { rt: fits.rt }));
    assert.equal(result.products.out, exact);

    const over = respond(200, `${exact}汉`);
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt: over.rt })), "LIMIT", (e) =>
      assert.match(e.message, /超过 5242880 字节的上限/),
    );

    const bytes = respond(200, new Uint8Array(HTTP_MAX_RESPONSE_BYTES + 1));
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt: bytes.rt })), "LIMIT");
  });

  test("响应体是字节时按 UTF-8 解码", async () => {
    const { rt } = respond(200, new TextEncoder().encode('{"name":"张三"}'));
    const result = await httpTool.run(makeCall(httpStep(), { rt }));
    assert.deepEqual(result.products, { out: { name: "张三" } });
  });

  test("默认 json 产物解析失败、或响应体为空时报 TOOL", async () => {
    for (const body of ["not json", ""]) {
      const { rt } = respond(200, body);
      await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => {
        assert.match(e.message, /不是合法的 JSON/);
        assert.match(e.hint ?? "", /text 或 file/);
      });
    }
  });

  test("端口返回的状态码不是数字、或没有响应体时报 TOOL", async () => {
    const { http, rt } = setup();
    http.response = { status: "200", headers: {}, body: "{}" } as never;
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => assert.match(e.message, /状态码不是数字/));
    http.response = { status: 200, headers: {}, body: undefined } as never;
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "TOOL", (e) => assert.match(e.message, /没有返回响应体/));
  });
});

describe("http：产物", () => {
  test("按 out 声明给产物：json 是解析结果，text 是字符串，可以同时声明", async () => {
    const { http, rt } = setup();
    http.response = { status: 200, headers: {}, body: '{"a":1}' };
    const result = await httpTool.run(makeCall(httpStep({}, { outs: [out("data", "json"), out("raw", "text")] }), { rt }));
    assert.deepEqual(result.products, { data: { a: 1 }, raw: '{"a":1}' });
  });

  test("声明 table 时把 JSON 数组转成 Table", async () => {
    const { http, rt } = setup();
    http.response = { status: 200, headers: {}, body: '[{"region":"east","amount":1}]' };
    const result = await httpTool.run(makeCall(httpStep({}, { outs: [out("rows", "table")] }), { rt }));
    assert.deepEqual(result.products.rows, {
      columns: [
        { name: "region", type: "string" },
        { name: "amount", type: "number" },
      ],
      rows: [{ region: "east", amount: 1 }],
    });
  });

  test("声明 table 但响应不是对象数组时报 TOOL", async () => {
    const { http, rt } = setup();
    http.response = { status: 200, headers: {}, body: "[1,2]" };
    await expectDsp(() => httpTool.run(makeCall(httpStep({}, { outs: [out("rows", "table")] }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /产物 "rows" 声明的类型是表格/),
    );
  });

  test("声明 file 时把响应体存进产物库，产出 FileRef", async () => {
    const { http, artifacts, rt } = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    http.response = { status: 200, headers: { "content-type": "application/pdf" }, body: bytes };
    const step = httpStep({}, { outs: [out("doc", "file")] });

    const result = await httpTool.run(makeCall(step, { rt }));

    assert.deepEqual(artifacts.puts, [{ name: "httpStep.doc.pdf", media: "application/pdf", content: bytes, ttlMs: 7 * DAY }]);
    assert.deepEqual(result.products.doc, { handle: "handle-1", name: "httpStep.doc.pdf", media: "application/pdf", size: 3 });
  });

  test("file 的媒体类型：out 上声明的优先，其次响应头里的 content-type，都没有用 octet-stream", async () => {
    const declared = setup();
    declared.http.response = { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: "<p>hi</p>" };
    await httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file", "application/xml")] }), { rt: declared.rt }));
    assert.equal(declared.artifacts.puts[0]?.media, "application/xml");

    const fromHeader = setup();
    fromHeader.http.response = { status: 200, headers: { "Content-Type": "image/png" }, body: "png" };
    await httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file")] }), { rt: fromHeader.rt }));
    assert.equal(fromHeader.artifacts.puts[0]?.media, "image/png");
    assert.equal(fromHeader.artifacts.puts[0]?.name, "httpStep.doc.png");

    const unknown = setup();
    unknown.http.response = { status: 200, headers: {}, body: "x" };
    await httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file")] }), { rt: unknown.rt }));
    assert.equal(unknown.artifacts.puts[0]?.media, "application/octet-stream");
    assert.equal(unknown.artifacts.puts[0]?.name, "httpStep.doc.bin");
  });

  test("声明 file 而产物库没接：发请求之前就报 TOOL", async () => {
    const { http, rt } = setup({ ports: { artifacts: null } });
    await expectDsp(() => httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file")] }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /产物库未启用/),
    );
    assert.equal(http.sent.length, 0);
    assert.equal(rt.httpCalls, 0);
  });

  test("产物库返回的不是文件引用时报 TOOL；存放失败转成 TOOL", async () => {
    const bad = setup();
    bad.artifacts.override = "not a ref";
    await expectDsp(() => httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file")] }), { rt: bad.rt })), "TOOL", (e) =>
      assert.match(e.message, /没有返回文件引用/),
    );

    const failing = setup();
    failing.artifacts.failure = new Error("disk full");
    await expectDsp(() => httpTool.run(makeCall(httpStep({}, { outs: [out("doc", "file")] }), { rt: failing.rt })), "TOOL", (e) =>
      assert.match(e.message, /存放响应体失败：disk full/),
    );
  });
});

describe("http：契约", () => {
  test("超过出站调用次数上限时，引擎的 LIMIT 原样抛出，不发请求", async () => {
    const { http, rt } = setup({ limits: { maxHttpCalls: 0 } });
    await expectDsp(() => httpTool.run(makeCall(httpStep(), { rt })), "LIMIT");
    assert.equal(http.sent.length, 0);
  });

  test("步骤正文不是 http 时报 TOOL", async () => {
    const step = makeStep("http", { kind: "expr", expr: () => 1 });
    await expectDsp(() => httpTool.run(makeCall(step)), "TOOL", (e) => {
      assert.match(e.message, /不是 http，而是 expr/);
      assert.equal(e.stepId, "httpStep");
    });
  });

  test("请求渲染结果没有 url、或渲染抛错时报 TOOL", async () => {
    await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => ({ method: "GET" }) as unknown as HttpRendered }))), "TOOL", (e) =>
      assert.match(e.message, /没有 url/),
    );
    const step = httpStep({
      render: () => {
        throw new Error("bad template");
      },
    });
    await expectDsp(() => httpTool.run(makeCall(step)), "TOOL", (e) => assert.match(e.message, /请求渲染失败：bad template/));
  });

  test("请求体不合法时报 TOOL", async () => {
    const { http, rt } = setup();
    await expectDsp(() => httpTool.run(makeCall(httpStep({ render: () => request({ body: { media: "text/plain", text: 5 } as never }) }), { rt })), "TOOL", (e) =>
      assert.match(e.message, /请求体不合法/),
    );
    assert.equal(http.sent.length, 0);
  });

  test("各种失败的错误信息里都不出现凭据的值", async () => {
    const { http, credentials, rt } = setup();
    credentials.failure = new Error(`vault said ${SECRET_VALUES[1]}`);
    http.response = { status: 500, headers: {}, body: "" };
    const runs = [
      () => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:KEY" } }), { rt })),
      () => httpTool.run(makeCall(httpStep({ auth: { cred: "secret:TOKEN" } }), { rt })),
      () => httpTool.run(makeCall(httpStep({ auth: { cred: "caller:cookie" } }), { rt })),
    ];

    const texts = [];
    for (const run of runs) {
      try {
        await run();
        assert.fail("应抛出错误");
      } catch (error) {
        assert.ok(error instanceof DspError);
        assertLocated(error, httpStep());
        texts.push(errorText(error));
      }
    }
    assert.equal(texts.length, runs.length);
    for (const text of texts) {
      for (const secret of SECRET_VALUES) assert.ok(!text.includes(secret), `错误信息里出现了凭据的值`);
    }
    assert.deepEqual(rt.logs, []);
  });
});
