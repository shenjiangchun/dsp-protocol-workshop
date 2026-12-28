import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import type { GatewayRequest, GatewayResponse } from "../src/gateway/types.ts";
import { HEADERS, JSON_MEDIA } from "../src/gateway/types.ts";
import {
  DEMO_HOST,
  MAX_BODY_BYTES,
  closeServer,
  createHttpServer,
  normalizeHeaders,
  parseCookies,
  parseQuery,
  readBody,
  startDemoServer,
} from "../src/adapters/http-server.ts";
import type { GatewayLike } from "../src/adapters/http-server.ts";
import { createGatewayHarness, salesPlan } from "./runtime-helpers.ts";

/** 收到的网关请求逐条记下；响应由 responder 给出，默认是一个空的 JSON。 */
function fakeGateway(responder?: (req: GatewayRequest) => GatewayResponse | Promise<GatewayResponse>): GatewayLike & { calls: GatewayRequest[] } {
  const calls: GatewayRequest[] = [];
  return {
    calls,
    async handle(req) {
      calls.push(req);
      return responder === undefined ? { status: 200, headers: { "Content-Type": JSON_MEDIA }, body: "{}" } : responder(req);
    },
  };
}

/** 起一个随机端口的演示服务，跑完就关。 */
async function withServer<T>(gateway: GatewayLike, run: (url: string) => Promise<T>): Promise<T> {
  const server = await startDemoServer(gateway);
  try {
    return await run(server.url);
  } finally {
    await server.close();
  }
}

/** 把一段字节包成请求体流。 */
function fakeRequest(chunks: (string | Buffer)[], headers: Record<string, string> = {}): IncomingMessage {
  const stream = Readable.from(chunks.map((chunk) => (typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)));
  return Object.assign(stream, { headers }) as unknown as IncomingMessage;
}

const JSON_TYPE = { "content-type": "application/json" };

/** 一个可以稍后再兑现的 promise。 */
function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolveFn: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

describe("HTTP 适配器：解析", () => {
  test("Cookie：分号切开，等号后面原样保留，空的与没有名字的丢掉", () => {
    assert.deepEqual(parseCookies("a=1; b=2;; =x; c=3=4"), { a: "1", b: "2", c: "3=4" });
    assert.deepEqual(parseCookies(undefined), {});
  });

  test("查询串：解码，同名多次出现是数组", () => {
    assert.deepEqual(parseQuery("?a=1&b=2&b=3&k=%E4%B8%AD"), { a: "1", b: ["2", "3"], k: "中" });
    assert.deepEqual(parseQuery(""), {});
  });

  test("请求头：名字一律小写，多个值合并成一个，没有值的丢掉", () => {
    const headers = normalizeHeaders({ "Content-Type": ["application/json", "text/plain"], Host: "x", Empty: undefined });
    assert.deepEqual(headers, { "content-type": "application/json, text/plain", host: "x" });
  });
});

describe("HTTP 适配器：读请求体", () => {
  test("JSON 解析成对象；表单编码解析成入参；空请求体是 undefined", async () => {
    const json = await readBody(fakeRequest(['{"months": 12, ', '"region": "east"}']), JSON_TYPE);
    assert.deepEqual(json, { ok: true, body: { months: 12, region: "east" } });

    const form = await readBody(fakeRequest(["months=12&region=east&region=west"]), { "content-type": "application/x-www-form-urlencoded" });
    assert.deepEqual(form, { ok: true, body: { months: "12", region: ["east", "west"] } });

    const empty = await readBody(fakeRequest(["  \n"]), JSON_TYPE);
    assert.deepEqual(empty, { ok: true });
  });

  test("不是合法的 JSON：400 INPUT", async () => {
    const bad = await readBody(fakeRequest(["{\"months\": "]), JSON_TYPE);
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    assert.equal(bad.response.status, 400);
    const body = JSON.parse(bad.response.body as string) as { error: { code: string; message: string } };
    assert.deepEqual([body.error.code, body.error.message], ["INPUT", "请求体不是合法的 JSON"]);
  });

  test("声明长度超过上限：不读就回 413 LIMIT，请求体读掉丢弃", async () => {
    const req = fakeRequest(["{}"], { ...JSON_TYPE, "content-length": "100" });
    const outcome = await readBody(req, { "content-length": "100" }, 99);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.response.status, 413);
    assert.equal((JSON.parse(outcome.response.body as string) as { error: { code: string } }).error.code, "LIMIT");
    if (!req.readableEnded) await once(req, "end");
    assert.equal(req.readableEnded, true);
  });

  test("分块传输、没有声明长度：攒到超过上限时回 413，余下的数据不再攒", async () => {
    const outcome = await readBody(fakeRequest(["aaaa", "bbbb", "cccc"], JSON_TYPE), JSON_TYPE, 8);
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.response.status, 413);
  });

  test("multipart：不收表单上传，400 INPUT 并指明上传接口的用法", async () => {
    const outcome = await readBody(fakeRequest(["--x\r\n"]), { "content-type": "multipart/form-data; boundary=x" });
    assert.equal(outcome.ok, false);
    if (outcome.ok) return;
    assert.equal(outcome.response.status, 400);
    assert.match(outcome.response.body as string, /POST \/dsp\/files/);
  });
});

describe("HTTP 适配器：请求与响应", () => {
  test("GET：方法、路径、查询串、请求头、Cookie 转成网关请求，取消信号没中止", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, (url) =>
      fetch(`${url}/v1/sales?region=east&months=12&months=6&k=%E4%B8%AD`, {
        headers: { Cookie: "dsp_session=alice-token; theme=dark", "X-Trace-Id": "t-1", "User-Agent": "demo" },
      }),
    );
    const req = gateway.calls[0];
    assert.ok(req);
    assert.equal(req.method, "GET");
    assert.equal(req.path, "/v1/sales");
    assert.deepEqual(req.query, { region: "east", months: ["12", "6"], k: "中" });
    assert.deepEqual(req.cookies, { dsp_session: "alice-token", theme: "dark" });
    assert.equal(req.headers["x-trace-id"], "t-1");
    assert.equal(req.headers["user-agent"], "demo");
    assert.equal(req.body, undefined);
    assert.equal(req.signal?.aborted, false);
  });

  test("POST：JSON 请求体解析成对象；表单编码也解析；空请求体是 undefined", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, async (url) => {
      const json = await fetch(`${url}/v1/sales`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"months": 6, "region": "east"}' });
      assert.equal(json.status, 200);
      await fetch(`${url}/v1/sales`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "months=6&region=east" });
      await fetch(`${url}/v1/sales`, { method: "POST" });
    });
    const bodies = gateway.calls.map((call) => call.body);
    assert.deepEqual(bodies, [{ months: 6, region: "east" }, { months: "6", region: "east" }, undefined]);
    assert.deepEqual(gateway.calls.map((call) => call.method), ["POST", "POST", "POST"]);
  });

  test("POST：不是合法的 JSON 时网关看不到请求，直接回 400 INPUT", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, async (url) => {
      const res = await fetch(`${url}/v1/sales`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"months": ' });
      assert.equal(res.status, 400);
      const body = (await res.json()) as { error: { code: string; message: string } };
      assert.deepEqual([body.error.code, body.error.message], ["INPUT", "请求体不是合法的 JSON"]);
      assert.equal(res.headers.get("content-type"), JSON_MEDIA);
    });
    assert.equal(gateway.calls.length, 0);
  });

  test("POST：multipart 回 400，并说明文件入参在第二版", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, async (url) => {
      const res = await fetch(`${url}/v1/upload`, { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=x" }, body: "--x--\r\n" });
      assert.equal(res.status, 400);
      assert.match(((await res.json()) as { error: { message: string } }).error.message, /表单上传未启用/);
    });
    assert.equal(gateway.calls.length, 0);
  });

  test("POST：请求体超过 10MB 回 413 LIMIT，网关看不到请求", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, async (url) => {
      const res = await fetch(`${url}/v1/upload`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "x".repeat(MAX_BODY_BYTES + 1) });
      assert.equal(res.status, 413);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, "LIMIT");
    });
    assert.equal(gateway.calls.length, 0);
  });

  test("HEAD：网关按 GET 处理；响应没有正文，Content-Length 与 GET 的一致", async () => {
    const gateway = fakeGateway(() => ({ status: 200, headers: { "Content-Type": "text/plain" }, body: "你好，世界" }));
    await withServer(gateway, async (url) => {
      const get = await fetch(url, { method: "GET" });
      const head = await fetch(url, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("content-length"), String(Buffer.byteLength("你好，世界")));
      assert.equal(head.headers.get("content-length"), get.headers.get("content-length"));
    });
    assert.deepEqual(gateway.calls.map((call) => call.method), ["GET", "GET"]);
  });

  test("响应：字节正文原样写出，字符串按 UTF-8 编码，网关的响应头都带上", async () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const gateway = fakeGateway((req): GatewayResponse =>
      req.path === "/bin"
        ? { status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="a.bin"' }, body: bytes }
        : { status: 201, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Dsp-Cache": "hit" }, body: "中文 ok" },
    );
    await withServer(gateway, async (url) => {
      const bin = await fetch(`${url}/bin`);
      assert.equal(bin.headers.get("content-disposition"), 'attachment; filename="a.bin"');
      assert.deepEqual(new Uint8Array(await bin.arrayBuffer()), bytes);
      assert.equal(bin.headers.get("x-content-type-options"), "nosniff");

      const text = await fetch(`${url}/text`);
      assert.equal(text.status, 201);
      assert.equal(text.headers.get("x-dsp-cache"), "hit");
      assert.equal(text.headers.get("content-length"), String(Buffer.byteLength("中文 ok")));
      assert.equal(await text.text(), "中文 ok");
    });
  });

  test("网关抛错：500 INTERNAL，错误体是统一的形状", async () => {
    const gateway = fakeGateway(() => {
      throw new Error("数据库连接断了");
    });
    await withServer(gateway, async (url) => {
      const res = await fetch(`${url}/v1/sales`);
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, "INTERNAL");
      assert.equal(res.headers.get("cache-control"), "no-store");
    });
  });

  test("客户端中途断开：取消信号中止，网关据此收尾", async () => {
    const arrived = deferred();
    const aborted = deferred();
    const gateway = fakeGateway(
      (req) =>
        new Promise<GatewayResponse>((resolve) => {
          req.signal?.addEventListener("abort", () => {
            aborted.resolve();
            resolve({ status: 499, headers: {}, body: "" });
          });
          arrived.resolve();
        }),
    );
    await withServer(gateway, async (url) => {
      const client = new AbortController();
      const pending = fetch(url, { signal: client.signal }).catch((err: Error) => err);
      await arrived.promise;
      client.abort();
      await aborted.promise;
      assert.ok((await pending) instanceof Error);
    });
    assert.equal(gateway.calls[0]?.signal?.aborted, true);
  });

  test("请求结束后才断开：取消信号不中止", async () => {
    const gateway = fakeGateway();
    await withServer(gateway, async (url) => {
      await (await fetch(url)).text();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.equal(gateway.calls[0]?.signal?.aborted, false);
  });
});

describe("HTTP 适配器：起停", () => {
  test("只监听 127.0.0.1 的随机端口，url 可用；关闭后连接被拒，重复关闭没问题", async () => {
    const server = await startDemoServer(fakeGateway());
    try {
      assert.equal(server.server.listening, true);
      const address = server.server.address();
      assert.ok(typeof address === "object" && address !== null);
      assert.deepEqual([address.address, address.family], [DEMO_HOST, "IPv4"]);
      assert.ok(server.port > 0);
      assert.equal(server.url, `http://${DEMO_HOST}:${server.port}`);
      assert.equal((await fetch(server.url)).status, 200);
    } finally {
      await Promise.all([server.close(), server.close()]);
    }
    assert.equal(server.server.listening, false);
    await assert.rejects(fetch(server.url, { signal: AbortSignal.timeout(3000) }));
  });

  test("端口被占用：起服务失败并报错", async () => {
    const first = await startDemoServer(fakeGateway());
    try {
      await assert.rejects(startDemoServer(fakeGateway(), first.port), /EADDRINUSE/);
    } finally {
      await first.close();
    }
  });

  test("createHttpServer 自己监听：closeServer 关掉它", async () => {
    const server = createHttpServer(fakeGateway());
    await new Promise<void>((resolve) => server.listen(0, DEMO_HOST, resolve));
    assert.equal(server.listening, true);
    await closeServer(server);
    assert.equal(server.listening, false);
  });
});

describe("HTTP 适配器：接上网关", () => {
  test("带 Cookie 的请求 → 网关认证、执行、交付，响应头带运行号", async () => {
    const h = createGatewayHarness();
    await h.deploy(salesPlan());
    await withServer(h.gateway, async (url) => {
      const res = await fetch(`${url}/v1/sales?region=east`, { headers: { Cookie: "dsp_session=alice-token" } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), JSON_MEDIA);
      assert.equal(typeof res.headers.get(HEADERS.runId.toLowerCase()), "string");
      assert.deepEqual(Object.keys((await res.json()) as Record<string, unknown>), ["items"]);

      // 没登录：401；路径没登记：404
      assert.equal((await fetch(`${url}/v1/sales`)).status, 401);
      assert.equal((await fetch(`${url}/v1/none`, { headers: { Cookie: "dsp_session=alice-token" } })).status, 404);
    });
    assert.equal(h.executor.calls.length, 1);
    assert.equal(h.executor.calls[0]?.principal?.kind === "caller" ? h.executor.calls[0].principal.caller.id : undefined, "alice");
  });
});
