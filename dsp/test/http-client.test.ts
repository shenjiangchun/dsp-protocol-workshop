// 真实的出站请求端口（src/platform/local/http-client.ts）对着一台本机 http 服务验证。
// 尽量经真实的 http 工具（工具登记表里的那个）驱动：工具是真的、端口是真的、网络是真的，只有运行时、凭据端口与产物库是替身。
// 服务只监听 127.0.0.1 的随机端口，每个用例结束时关闭；不访问外网。

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, afterEach, describe, test } from "node:test";
import { compileXml } from "../src/adapters/compiler.ts";
import { closeServer } from "../src/adapters/http-server.ts";
import { createNodeHttpPort, createOutboundAllowlist } from "../src/platform/local/http-client.ts";
import { DspError } from "../src/core/errors.ts";
import type { DspErrorCode } from "../src/core/errors.ts";
import type { OutboundPolicy, OutboundRequest } from "../src/platform/ports.ts";
import type { BodyPlan, HttpRendered, PlanStep } from "../src/protocol/plan.ts";
import { HTTP_MAX_RESPONSE_BYTES } from "../src/tools/http.ts";
import { createTools } from "../src/tools/registry.ts";
import { sampleEnv } from "./protocol-fixtures.ts";
import {
  SECRET_VALUES,
  FakeArtifactStore,
  FakeCredentialPort,
  assertNoCredentialLeak,
  callerPrincipal,
  errorText,
  expectDsp,
  makeCall,
  makeRuntime,
  makeStep,
  out,
  type RuntimeOptions,
} from "./tools-helpers.ts";

type HttpBody = Extract<BodyPlan, { kind: "http" }>;

/** 工具登记表里的 http 工具，与装配运行期时用的是同一个。 */
const httpTool = createTools().get("http");
assert.ok(httpTool, "工具登记表里应有 http 工具");

// ───────────── 本机的替身服务 ─────────────

interface Hit {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

type Responder = (req: IncomingMessage, res: ServerResponse) => void;

interface FakeApi {
  /** http://127.0.0.1:端口 */
  url: string;
  port: number;
  /** 收到的请求，按到达顺序。 */
  hits: Hit[];
  close(): Promise<void>;
}

const opened: FakeApi[] = [];

/** 起一台只监听 127.0.0.1 随机端口的服务；每个请求记进 hits，再交给 respond。 */
async function startApi(respond: Responder): Promise<FakeApi> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    // 对方（客户端）中途断开后往响应上写会报错；连接已经不在了，无事可做。
    req.on("error", () => {});
    res.on("error", () => {});
    const hit: Hit = { method: req.method ?? "", url: req.url ?? "", headers: { ...req.headers }, body: "" };
    hits.push(hit);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      hit.body = Buffer.concat(chunks).toString("utf8");
    });
    respond(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object", "服务应在 127.0.0.1 上监听成功");
  let closing: Promise<void> | undefined;
  const api: FakeApi = {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    hits,
    close() {
      closing ??= closeServer(server);
      return closing;
    },
  };
  opened.push(api);
  return api;
}

afterEach(async () => {
  for (const api of opened.splice(0)) await api.close();
});

after(async () => {
  for (const api of opened.splice(0)) await api.close();
});

const respondJson = (payload: unknown, status = 200): Responder => (_req, res) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
};

const respondBytes = (contentType: string, bytes: Uint8Array, status = 200): Responder => (_req, res) => {
  res.writeHead(status, { "content-type": contentType });
  res.end(Buffer.from(bytes));
};

const respondText = (text: string, contentType = "text/plain; charset=utf-8"): Responder => respondBytes(contentType, new TextEncoder().encode(text));

// ───────────── 装配：真实端口 + 真实工具 ─────────────

interface RigOptions {
  /** 端口里的白名单登记的地址前缀；默认只登记本机的 /api。 */
  allow?: string[];
  /** 工具层查的白名单；默认与端口里的是同一个。 */
  toolPolicy?: OutboundPolicy;
  /** 运行上限；调用次数多的用例在这里放宽。 */
  limits?: RuntimeOptions["limits"];
  /** 写操作放行开关；默认放行（接口调用口径）。 */
  allowWrites?: boolean;
}

/** 真实端口接进真实工具；运行时、凭据端口与产物库是测试替身。 */
function rig(api: FakeApi, options: RigOptions = {}) {
  const policy = createOutboundAllowlist(options.allow ?? [`${api.url}/api`]);
  const http = createNodeHttpPort({ policy });
  const credentials = new FakeCredentialPort();
  const artifacts = new FakeArtifactStore();
  const rt = makeRuntime({ limits: options.limits, allowWrites: options.allowWrites, ports: { http, outbound: options.toolPolicy ?? http.policy, credentials, artifacts } });
  return { rt, http, policy, credentials, artifacts };
}

const allowEverything: OutboundPolicy = { check: () => ({ allowed: true }) };

/** 只登记本机 /api 的端口，用来直接调用。 */
const portFor = (api: FakeApi, allow: string[] = [`${api.url}/api`]) => createNodeHttpPort({ policy: createOutboundAllowlist(allow) });

/** 直接调用端口时的一个最小请求。 */
function direct(url: string, overrides: Partial<OutboundRequest> = {}): OutboundRequest {
  return {
    method: "GET",
    url,
    headers: {},
    effect: "read",
    timeoutMs: 2000,
    maxBytes: 64 * 1024,
    context: { runId: "run-1", principal: callerPrincipal, signal: new AbortController().signal },
    ...overrides,
  };
}

const request = (url: string, overrides: Partial<HttpRendered> = {}): HttpRendered => ({ method: "GET", url, headers: {}, effect: "read", ...overrides });

/** 一个 http 步骤：向 url 发 GET。 */
function stepAt(url: string, body: Partial<HttpBody> = {}, extra: Partial<PlanStep> = {}): PlanStep {
  return makeStep("http", { kind: "http", render: () => request(url), effect: "read", ...body }, extra);
}

/** 执行 run，断言它抛出错误，返回这个错误。 */
async function rejectionOf(run: () => unknown | Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  return assert.fail("应抛出错误，但代码正常返回了");
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────── 出站白名单 ─────────────

describe("出站白名单", () => {
  test("按协议、主机、端口、路径前缀匹配：不做通配，路径前缀落到路径段上", () => {
    const policy = createOutboundAllowlist(["https://api.example.com/v1", "http://10.0.0.5:8080", "HTTP://CRM.INTERNAL.EXAMPLE.COM/api/"]);
    const verdict = (raw: string) => policy.check(new URL(raw), "read");
    assert.equal(policy.size(), 3);
    const allowed = [
      "https://api.example.com/v1",
      "https://api.example.com/v1/tickets?region=east",
      "https://api.example.com:443/v1/tickets", // 默认端口与省略端口是同一个
      "http://10.0.0.5:8080", // 登记到根路径：这个主机端口下都放行
      "http://10.0.0.5:8080/any/thing",
      "http://crm.internal.example.com/api", // 登记时写法上的大小写与结尾斜杠无关
      "http://crm.internal.example.com/api/v1/x",
    ];
    for (const url of allowed) assert.deepEqual(verdict(url), { allowed: true }, url);
    const denied = [
      "https://api.example.com/",
      "https://api.example.com/v",
      "https://api.example.com/v10", // /v1 不是 /v10 的路径段前缀
      "http://api.example.com/v1", // 协议不同
      "https://api.example.com:8443/v1", // 端口不同
      "https://api.example.com.evil.com/v1", // 主机要整个相等
      "http://10.0.0.5/any", // 80 不是登记的 8080
      "http://10.0.0.5:8081/",
      "http://crm.internal.example.com/apiv2",
      "https://api.example.com/v1/../../admin", // 点段先合并再核对
      "https://api.example.com/v1/%2e%2e/admin",
    ];
    for (const url of denied) assert.equal(verdict(url).allowed, false, url);
  });

  test("拒绝时说明原因：是主机与端口没登记，还是路径不在登记的前缀里", () => {
    const policy = createOutboundAllowlist(["https://api.example.com/v1", "https://api.example.com/v2/inner"]);
    const host = policy.check(new URL("https://other.example.com/v1"), "read");
    assert.equal(host.allowed, false);
    assert.match(host.reason ?? "", /主机与端口未登记：other\.example\.com/);
    const path = policy.check(new URL("https://api.example.com/v3/x"), "read");
    assert.equal(path.allowed, false);
    assert.match(path.reason ?? "", /路径 \/v3\/x 不在已登记的路径前缀内（已登记：\/v1、\/v2\/inner）/);
  });

  test("条目不合法时在装配时就报错，不悄悄跳过", () => {
    const cases: Array<[string, RegExp]> = [
      ["not a url", /不是合法的地址/],
      ["ftp://api.example.com/x", /只支持 http 与 https/],
      ["https://api.example.com/x?region=east", /不能带查询串或片段/],
      ["https://user:pw@api.example.com/x", /不能带用户名或密码/],
    ];
    for (const [entry, pattern] of cases) assert.throws(() => createOutboundAllowlist([entry]), pattern, entry);
  });
});

// ───────────── 经 http 工具发请求 ─────────────

describe("出站端口：请求与响应", () => {
  test("JSON 响应：方法、路径、声明了的请求头原样送达，响应体解析成 JSON 产物", async () => {
    const api = await startApi(respondJson({ data: [1, 2], ok: true, name: "张三" }));
    const { rt } = rig(api);
    const url = `${api.url}/api/tickets?region=east`;
    const step = stepAt(url, { render: () => request(url, { headers: { "X-Request-Id": "r-1" } }) });

    const result = await httpTool.run(makeCall(step, { rt }));

    assert.deepEqual(result, { products: { out: { data: [1, 2], ok: true, name: "张三" } } });
    const hit = api.hits[0];
    assert.ok(hit);
    assert.equal(api.hits.length, 1);
    assert.equal(hit.method, "GET");
    assert.equal(hit.url, "/api/tickets?region=east");
    assert.equal(hit.headers["x-request-id"], "r-1");
    assert.equal(hit.headers.host, `127.0.0.1:${api.port}`);
    assert.equal(hit.headers["accept-encoding"], "identity", "本端口不解压，只要未压缩的正文");
    assert.equal(hit.headers.cookie, undefined);
    assert.equal(hit.headers.authorization, undefined);
    assert.equal(rt.httpCalls, 1);
    assert.deepEqual(rt.logs, []);
  });

  test("204 没有正文：text 产物是空串", async () => {
    const api = await startApi((_req, res) => res.writeHead(204).end());
    const { rt } = rig(api);
    const result = await httpTool.run(makeCall(stepAt(`${api.url}/api/ping`, {}, { outs: [out("out", "text")] }), { rt }));
    assert.deepEqual(result.products, { out: "" });
  });

  test("POST：请求体按 UTF-8 发出，Content-Type 取 body 的 media，Content-Length 按字节数", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const { rt } = rig(api);
    const url = `${api.url}/api/query`;
    const body = { media: "application/json", text: '{"region":"华东"}' };

    await httpTool.run(makeCall(stepAt(url, { render: () => request(url, { method: "POST", body }) }), { rt }));

    const hit = api.hits[0];
    assert.ok(hit);
    assert.equal(hit.method, "POST");
    assert.equal(hit.headers["content-type"], "application/json");
    assert.equal(hit.headers["content-length"], String(Buffer.byteLength(body.text)));
    assert.equal(hit.body, body.text);
  });

  test("协议里写的 Host、Content-Length、Connection 不发：主机、连接与报文长度以实际请求为准", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const { rt } = rig(api);
    const url = `${api.url}/api/x`;
    const headers = { Host: "evil.example:80", "Content-Length": "1", Connection: "close", "X-Keep": "yes" };
    const step = stepAt(url, { render: () => request(url, { method: "POST", headers, body: { media: "text/plain", text: "汉字" } }) });

    await httpTool.run(makeCall(step, { rt }));

    const hit = api.hits[0];
    assert.ok(hit);
    assert.equal(hit.headers.host, `127.0.0.1:${api.port}`);
    assert.equal(hit.headers["content-length"], "6");
    assert.equal(hit.headers.connection, "keep-alive");
    assert.equal(hit.headers["content-type"], "text/plain");
    assert.equal(hit.headers["x-keep"], "yes");
  });

  test("文本响应：按 content-type 的字符集解码（UTF-8、GBK、XML），out 声明成 text 得到字符串", async () => {
    const utf8 = await startApi(respondText("你好，世界"));
    const gbk = await startApi(respondBytes("text/plain; charset=GBK", new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))); // 中文 的 GBK 编码
    const xml = await startApi(respondText("<note>hi</note>", "application/xml; charset=utf-8"));
    for (const [api, expected] of [
      [utf8, "你好，世界"],
      [gbk, "中文"],
      [xml, "<note>hi</note>"],
    ] as const) {
      const { rt } = rig(api);
      const result = await httpTool.run(makeCall(stepAt(`${api.url}/api/note`, {}, { outs: [out("out", "text")] }), { rt }));
      assert.deepEqual(result.products, { out: expected });
    }
  });

  test("二进制响应：字节原样给出；out 声明成 file 时产物库里是同一串字节，媒体类型取 content-type", async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const api = await startApi(respondBytes("image/png", bytes));
    const { rt, artifacts } = rig(api);

    const result = await httpTool.run(makeCall(stepAt(`${api.url}/api/chart.png`, {}, { outs: [out("doc", "file")] }), { rt }));

    const put = artifacts.puts[0];
    assert.ok(put);
    assert.ok(put.content instanceof Uint8Array);
    assert.deepEqual(put.content, bytes);
    assert.equal(put.media, "image/png");
    assert.equal(put.name, "httpStep.doc.png");
    assert.deepEqual(result.products.doc, { handle: "handle-1", name: "httpStep.doc.png", media: "image/png", size: bytes.byteLength });
  });
});

// ───────────── 拒绝与失败 ─────────────

describe("出站端口：不跟随、上限与失败", () => {
  test("301、302、303、307、308 都不跟随：按失败处理，重定向目标一次也没被请求", async () => {
    let status = 302;
    const api = await startApi((_req, res) => {
      res.writeHead(status, { location: "/api/elsewhere" });
      res.end("moved");
    });
    const { rt } = rig(api);

    for (const redirect of [301, 302, 303, 307, 308]) {
      status = redirect;
      await expectDsp(() => httpTool.run(makeCall(stepAt(`${api.url}/api/here`), { rt })), "TOOL", (e) => {
        assert.match(e.message, new RegExp(`重定向（${redirect}）`));
        assert.match(e.hint ?? "", /最终地址/);
      });
    }

    assert.equal(api.hits.length, 5);
    assert.ok(api.hits.every((hit) => hit.url === "/api/here"), `只应请求原地址，实际：${api.hits.map((hit) => hit.url).join(", ")}`);
  });

  test("4xx、5xx：按状态码报错，不读也不回显响应体；5xx 可重试，4xx 不重试", async () => {
    const api = await startApi((_req, res) => {
      // 错误响应的正文故意声明得比上限还大：端口不读它，所以报的是状态码，不是 LIMIT。
      res.writeHead(503, { "content-type": "text/plain", "content-length": String(HTTP_MAX_RESPONSE_BYTES + 1) });
      res.write("busy: private detail");
    });
    const { rt } = rig(api);
    const step = stepAt(`${api.url}/api/x`);

    const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), "TOOL", (e) => {
      assert.match(e.message, /对方服务返回 503/);
      assert.deepEqual(e.detail, { status: 503, retryable: ["5xx"] });
      assert.match(e.hint ?? "", /retryOn=5xx/);
    });
    assert.equal(error.stepId, step.id);
    assert.doesNotMatch(errorText(error), /private detail/);

    const notFound = await startApi(respondJson({ error: "nope" }, 404));
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${notFound.url}/api/x`), { rt: rig(notFound).rt })), "TOOL", (e) => {
      assert.deepEqual(e.detail, { status: 404 });
    });
  });

  test("响应体超过字节上限：头里写明超限时不读正文；分块发送时读到超限就断开，服务端被掐断", async () => {
    const over = HTTP_MAX_RESPONSE_BYTES + 1;
    const declared = await startApi((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": String(over) });
      res.write("{}"); // 余下的故意不发：端口看一眼 content-length 就该拒绝
    });
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${declared.url}/api/big`), { rt: rig(declared).rt })), "LIMIT", (e) => {
      assert.match(e.message, new RegExp(`响应体超过 ${HTTP_MAX_RESPONSE_BYTES} 字节的上限`));
      assert.match(e.hint ?? "", /分页或精简返回字段/);
    });

    // 没有 content-length、边发边数：发到上限之外的那一刻断开连接。
    const total = 32 * 1024 * 1024;
    const block = Buffer.alloc(64 * 1024, 0x61);
    let sent = 0;
    const chunked = await startApi((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const pump = (): void => {
        while (sent < total) {
          sent += block.length;
          if (!res.write(block)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${chunked.url}/api/stream`, {}, { outs: [out("out", "text")] }), { rt: rig(chunked).rt })), "LIMIT", (e) =>
      assert.match(e.message, /超过 5242880 字节的上限/),
    );
    await pause(100);
    assert.ok(sent < total, `服务端应在发完之前被掐断：已发 ${sent}，总共 ${total}`);

    // 端口直接被调用时上限取请求里的值，报错时说明这个上限。这台服务不带 content-length：边读边数。
    const small = await startApi(respondText("x".repeat(101)));
    const port = portFor(small);
    const error = await expectDsp(() => port.send(direct(`${small.url}/api/note`, { maxBytes: 100 })), "LIMIT", (e) => {
      assert.match(e.message, /响应体超过 100 字节的上限/);
      assert.deepEqual(e.detail, { maxBytes: 100, received: 101 });
    });
    assert.equal((await port.send(direct(`${small.url}/api/note`, { maxBytes: 101 }))).body, "x".repeat(101), "恰好到上限的放行");
    assert.equal((await port.send(direct(`${small.url}/api/note`, { maxBytes: 0 }))).body.length, 101, "上限给得不是正数时用默认的 5MB");

    // 头里写明了长度：不读正文就能拒绝，并带上对方声明的长度。
    const counted = await startApi((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "101" });
      res.end("x".repeat(101));
    });
    const countedError = await expectDsp(() => portFor(counted).send(direct(`${counted.url}/api/note`, { maxBytes: 100 })), "LIMIT");
    assert.deepEqual(countedError.detail, { maxBytes: 100, contentLength: 101 });
  });

  test("超时：对方在时限内没有返回完整响应时报 TIMEOUT 并说明上限，连接随即断开", async () => {
    const closed: string[] = [];
    const api = await startApi((req, res) => {
      res.on("close", () => closed.push(req.url ?? ""));
      if (req.url === "/api/trickle") {
        // 响应头与一半正文先给，剩下的拖着：读正文的过程中也要计时。
        res.writeHead(200, { "content-type": "application/json" });
        res.write("[");
      }
    });
    const { rt } = rig(api);

    for (const path of ["/api/hang", "/api/trickle"]) {
      const started = Date.now();
      await expectDsp(() => httpTool.run(makeCall(stepAt(`${api.url}${path}`, {}, { timeoutMs: 300 }), { rt })), "TIMEOUT", (e) => {
        assert.match(e.message, /对方在 300 毫秒内没有返回完整的响应/);
        assert.deepEqual(e.detail, { retryable: ["timeout"], timeoutMs: 300 });
        assert.match(e.hint ?? "", /retryOn=timeout/);
      });
      assert.ok(Date.now() - started < 10_000, "超时后应很快返回");
    }

    await pause(200);
    assert.deepEqual(closed.sort(), ["/api/hang", "/api/trickle"], "两次超时的连接都应已被端口断开");
  });

  test("对方提前断开、连接被拒：转成可重试的 TOOL（unavailable）", async () => {
    const api = await startApi((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("{");
      // 只发一部分就把连接掐了：响应头说有 100 字节。
      setTimeout(() => res.destroy(), 20);
    });
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${api.url}/api/half`), { rt: rig(api).rt })), "TOOL", (e) => {
      assert.match(e.message, /请求发送失败：ECONNRESET 对方在响应读完之前断开了连接/);
      assert.deepEqual(e.detail, { retryable: ["unavailable"] });
      assert.match(e.hint ?? "", /retryOn=unavailable/);
    });

    // 连接被拒：先起一个服务拿到端口，关掉之后那个端口上就没有人听了。
    const gone = await startApi(respondJson({}));
    const url = `${gone.url}/api/x`;
    await gone.close();
    await expectDsp(() => httpTool.run(makeCall(stepAt(url), { rt: rig(gone).rt })), "TOOL", (e) => {
      assert.match(e.message, /请求发送失败：ECONNREFUSED/);
      assert.deepEqual(e.detail, { retryable: ["unavailable"] });
    });
  });

  test("内容不对时报明确的 TOOL：不是合法 JSON、字符集不认识、按声明的字符集解不出来、正文被压缩", async () => {
    const notJson = await startApi(respondJson("not json at all"));
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${notJson.url}/api/x`), { rt: rig(notJson).rt })), "TOOL", (e) => {
      assert.match(e.message, /不是合法的 JSON/);
      assert.match(e.hint ?? "", /text 或 file/);
    });
    // out 声明成 text 时原样给出，不当 JSON 解析
    const raw = await httpTool.run(makeCall(stepAt(`${notJson.url}/api/x`, {}, { outs: [out("out", "text")] }), { rt: rig(notJson).rt }));
    assert.deepEqual(raw.products, { out: "not json at all" });

    const charset = await startApi(respondText("x", "text/plain; charset=no-such-charset"));
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${charset.url}/api/x`, {}, { outs: [out("out", "text")] }), { rt: rig(charset).rt })), "TOOL", (e) =>
      assert.match(e.message, /字符集无法识别：no-such-charset/),
    );

    const gbk = await startApi(respondBytes("application/json", new Uint8Array([0xd6, 0xd0]))); // 不是 UTF-8 的 JSON
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${gbk.url}/api/x`), { rt: rig(gbk).rt })), "TOOL", (e) => assert.match(e.message, /不是 utf-8 能解码的文本/));

    const zipped = await startApi((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(Buffer.from([0x1f, 0x8b]));
    });
    await expectDsp(() => httpTool.run(makeCall(stepAt(`${zipped.url}/api/x`), { rt: rig(zipped).rt })), "TOOL", (e) => assert.match(e.message, /压缩的正文/));
  });

  test("运行被取消：还没发出时不再发；发出后随之中止，沿用取消的原因", async () => {
    let closed = 0;
    const api = await startApi((_req, res) => {
      res.on("close", () => {
        closed += 1;
      });
    });
    const port = portFor(api);
    const context = (signal: AbortSignal): OutboundRequest["context"] => ({ runId: "run-1", principal: callerPrincipal, signal });

    const before = new AbortController();
    before.abort();
    const first = await rejectionOf(() => port.send(direct(`${api.url}/api/a`, { context: context(before.signal) })));
    assert.ok(first instanceof Error);
    assert.equal(first.name, "AbortError");
    assert.equal(api.hits.length, 0, "已取消的运行不应再发出请求");

    const during = new AbortController();
    const reason = new DspError({ code: "TIMEOUT", message: "步骤超过时限" });
    setTimeout(() => during.abort(reason), 100);
    const second = await rejectionOf(() => port.send(direct(`${api.url}/api/b`, { context: context(during.signal) })));
    assert.equal(second, reason, "沿用取消的原因，端口不另造错误");
    assert.equal(api.hits.length, 1);
    await pause(100);
    assert.equal(closed, 1, "中止后连接应被断开");
  });
});

// ───────────── 白名单与写操作：第二道 ─────────────

describe("出站端口：白名单与写操作的第二道", () => {
  test("白名单：工具层放行了，端口里不放行的地址照样 FORBIDDEN，服务端一次请求都没收到", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const { rt } = rig(api, { allow: [`${api.url}/api/public`], toolPolicy: allowEverything });
    const step = stepAt(`${api.url}/api/private`);

    await expectDsp(() => httpTool.run(makeCall(step, { rt })), "FORBIDDEN", (e) => {
      assert.match(e.message, /不在出站白名单里：路径 \/api\/private 不在已登记的路径前缀内/);
      assert.match(e.hint ?? "", /出站白名单/);
      assert.deepEqual(e.detail, { host: `127.0.0.1:${api.port}`, path: "/api/private" });
    });
    assert.equal(api.hits.length, 0);

    // 端口直接被调用：路径前缀不对、端口不对、协议不对、地址里带用户名密码，都在建立连接之前拒绝。
    const port = portFor(api, [`${api.url}/api/public`]);
    const cases: Array<[string, DspErrorCode, RegExp]> = [
      [`${api.url}/api/publicity`, "FORBIDDEN", /路径 \/api\/publicity 不在/],
      ["http://127.0.0.1:1/api/public", "FORBIDDEN", /主机与端口未登记：127\.0\.0\.1:1/],
      [`https://127.0.0.1:${api.port}/api/public`, "FORBIDDEN", /主机与端口未登记/],
      [`http://user:pw@127.0.0.1:${api.port}/api/public`, "FORBIDDEN", /不能带用户名或密码/],
      [`ftp://127.0.0.1:${api.port}/api/public`, "FORBIDDEN", /只支持 http 与 https/],
      ["not a url", "TOOL", /不是合法的 URL/],
    ];
    for (const [url, code, pattern] of cases) {
      const rejected = await expectDsp(() => port.send(direct(url)), code, (e) => assert.match(e.message, pattern));
      assert.ok(!errorText(rejected).includes("pw"), `拒绝的理由里不应带出地址里的密码：${url}`);
    }
    // 白名单判定抛错、或返回得不合规，也按拒绝处理
    const broken = createNodeHttpPort({ policy: { check: () => {
      throw new Error("directory down");
    } } });
    await expectDsp(() => broken.send(direct(`${api.url}/api/public`)), "FORBIDDEN", (e) => assert.match(e.message, /白名单判定出错/));
    const odd = createNodeHttpPort({ policy: { check: () => undefined as never } });
    await expectDsp(() => odd.send(direct(`${api.url}/api/public`)), "FORBIDDEN", (e) => assert.match(e.message, /不在出站白名单里$/));
    assert.equal(api.hits.length, 0);
  });

  test("写操作按开关走：工具层未获准时拦一次；端口本身放行 write，只拦说不清性质的效果（决策 D132）", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const url = `${api.url}/api/items`;
    // 调试口径：未获准的写操作在工具层就被拦下
    await expectDsp(() => httpTool.run(makeCall(stepAt(url, { render: () => request(url, { method: "POST", effect: "write" }) }), { rt: rig(api, { allowWrites: false }).rt })), "FORBIDDEN", (e) =>
      assert.match(e.message, /写操作未获准/),
    );

    // 端口本身：write 放行（真正发出去），只有说不清性质的 effect 被拒
    const lax = createNodeHttpPort({ policy: allowEverything });
    const sent = await lax.send(direct(url, { method: "POST", effect: "write" }));
    assert.equal(sent.status, 200);
    await expectDsp(() => lax.send(direct(url, { effect: "whatever" as never })), "FORBIDDEN", (e) => assert.match(e.message, /操作性质无法识别/));
    assert.equal(api.hits.length, 1);
  });

  test("端口直接被调用时请求头不合法也不发，错误里不回显值；离谱的时限不会变成立刻超时", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const port = portFor(api);
    const badHeaders: Record<string, unknown>[] = [{ "X-Req": "a\r\nb" }, { "X Bad": "1" }, { "X-Req": 5 }, { "X-Req": "张三" }, { "X-Req": "a\u0001b" }];
    for (const headers of badHeaders) {
      const error = await expectDsp(() => port.send(direct(`${api.url}/api/x`, { headers: headers as Record<string, string> })), "TOOL", (e) =>
        assert.match(e.message, /请求头 ".*" 不合法，已拒绝发送/),
      );
      assert.ok(!errorText(error).includes("a\r\nb"));
      assert.ok(!errorText(error).includes("张三"));
    }
    await expectDsp(() => port.send(direct(`${api.url}/api/x`, { body: { media: "text/plain", text: 5 } as never })), "TOOL", (e) => assert.match(e.message, /请求体不合法/));
    await expectDsp(() => port.send(direct(`${api.url}/api/x`, { method: "TRACE" as never })), "TOOL", (e) => assert.match(e.message, /请求方法不受支持/));
    assert.equal(api.hits.length, 0);

    // 时限超过定时器能表示的范围（约 24.8 天）时不能被压成 1 毫秒：请求照常完成。
    assert.equal((await port.send(direct(`${api.url}/api/x`, { timeoutMs: 1e12 }))).status, 200);
    assert.equal(api.hits.length, 1);
  });
});

// ───────────── 凭据 ─────────────

describe("出站端口：凭据", () => {
  test("凭据按引用附带：bearer、header、cookie 都只带凭据端口给的值；不带凭据的请求一个 Cookie 也没有", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const { rt, credentials } = rig(api);
    credentials.credentials["service:CRM"] = { kind: "header", name: "X-Service-Id", value: "svc-token" };
    credentials.credentials["oauth2:ERP"] = { kind: "bearer", value: "oauth-token" };
    const call = (path: string, body: Partial<HttpBody> = {}) => httpTool.run(makeCall(stepAt(`${api.url}${path}`, body), { rt }));

    await call("/api/bearer", { auth: { cred: "secret:TOKEN" } });
    await call("/api/header", { auth: { cred: "secret:KEY" } });
    await call("/api/service", { auth: { cred: "service:CRM" } });
    await call("/api/oauth", { auth: { cred: "oauth2:ERP" } });
    await call("/api/cookie", { auth: { cred: "caller:cookie" } });
    await call("/api/merged", {
      render: () => request(`${api.url}/api/merged`, { headers: { Cookie: "theme=dark" } }),
      auth: { cred: "caller:cookie" },
    });
    await call("/api/none", { auth: { cred: "none" } });
    await call("/api/noauth");

    assert.equal(api.hits.length, 8);
    const header = (path: string, name: string): string | undefined => {
      const hit = api.hits.find((item) => item.url === path);
      assert.ok(hit, `应收到对 ${path} 的请求`);
      const value = hit.headers[name.toLowerCase()];
      return Array.isArray(value) ? value.join(", ") : value;
    };
    assert.equal(header("/api/bearer", "Authorization"), `Bearer ${SECRET_VALUES[0]}`);
    assert.equal(header("/api/header", "X-Api-Key"), SECRET_VALUES[1]);
    assert.equal(header("/api/service", "X-Service-Id"), "svc-token");
    assert.equal(header("/api/oauth", "Authorization"), "Bearer oauth-token");
    assert.equal(header("/api/cookie", "Cookie"), `SSO_SESSION=${SECRET_VALUES[2]}`);
    assert.equal(header("/api/merged", "Cookie"), `theme=dark; SSO_SESSION=${SECRET_VALUES[2]}`);
    // 端口不记 Cookie、不拼 Cookie：同一个连接池里，不带凭据的请求干干净净。
    for (const path of ["/api/none", "/api/noauth", "/api/bearer", "/api/header", "/api/service", "/api/oauth"]) {
      assert.equal(header(path, "Cookie"), undefined, path);
    }
    assert.equal(header("/api/none", "Authorization"), undefined);
    assert.equal(header("/api/noauth", "Authorization"), undefined);
  });

  test("各种失败的错误信息里都不出现凭据的值，也不写日志", async () => {
    const api = await startApi((req, res) => {
      const path = req.url ?? "";
      if (path.startsWith("/api/500")) {
        res.writeHead(500);
        return res.end("boom");
      }
      if (path.startsWith("/api/302")) {
        res.writeHead(302, { location: "/api/other" });
        return res.end();
      }
      if (path.startsWith("/api/notjson")) return res.end("not json");
      if (path.startsWith("/api/big")) {
        res.writeHead(200, { "content-length": String(HTTP_MAX_RESPONSE_BYTES + 1) });
        return res.write("x");
      }
      if (path.startsWith("/api/half")) {
        res.writeHead(200, { "content-length": "100" });
        res.write("{");
        setTimeout(() => res.destroy(), 20);
        return;
      }
      // /api/hang：不响应，直到超时
    });
    // 6 种失败乘 4 个引用共 24 次调用：放宽替身运行时的出站调用次数上限。
    const { rt, credentials } = rig(api, { limits: { maxHttpCalls: 100 } });
    credentials.credentials["service:CRM"] = { kind: "header", name: "X-Service-Id", value: SECRET_VALUES[1] };
    const refs = ["secret:TOKEN", "secret:KEY", "caller:cookie", "service:CRM"];
    const failures: Array<[string, DspErrorCode]> = [
      ["/api/500", "TOOL"],
      ["/api/302", "TOOL"],
      ["/api/notjson", "TOOL"],
      ["/api/big", "LIMIT"],
      ["/api/hang", "TIMEOUT"],
      ["/api/half", "TOOL"],
    ];
    let checked = 0;
    for (const [path, code] of failures) {
      for (const cred of refs) {
        const step = stepAt(`${api.url}${path}`, { auth: { cred } }, { timeoutMs: 300 });
        const error = await expectDsp(() => httpTool.run(makeCall(step, { rt })), code);
        assertNoCredentialLeak(errorText(error));
        checked += 1;
      }
    }

    // 端口里的白名单拒绝时请求头里已经带着凭据；连接被拒时也是：错误里照样不能出现。
    const denied = rig(api, { allow: ["http://127.0.0.1:1/api"], toolPolicy: allowEverything });
    denied.credentials.credentials["service:CRM"] = { kind: "header", name: "X-Service-Id", value: SECRET_VALUES[1] };
    for (const cred of refs) {
      const error = await expectDsp(() => httpTool.run(makeCall(stepAt(`${api.url}/api/ok`, { auth: { cred } }), { rt: denied.rt })), "FORBIDDEN");
      assertNoCredentialLeak(errorText(error));
      checked += 1;
    }
    const gone = await startApi(respondJson({}));
    const goneUrl = `${gone.url}/api/x`;
    await gone.close();
    const refused = rig(gone);
    refused.credentials.credentials["service:CRM"] = { kind: "header", name: "X-Service-Id", value: SECRET_VALUES[1] };
    for (const cred of refs) {
      const error = await expectDsp(() => httpTool.run(makeCall(stepAt(goneUrl, { auth: { cred } }), { rt: refused.rt })), "TOOL", (e) => assert.match(e.message, /ECONNREFUSED/));
      assertNoCredentialLeak(errorText(error));
      checked += 1;
    }

    assert.equal(checked, failures.length * refs.length + refs.length * 2);
    assert.deepEqual(rt.logs, []);
    assert.deepEqual(denied.rt.logs, []);
    assert.deepEqual(refused.rt.logs, []);
  });
});

// ───────────── URL 编码 ─────────────

describe("出站端口：URL 编码", () => {
  test("param 经编译器追加到查询串并编码；端口按解析后的地址发送；值为空的参数不带", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const { rt, policy } = rig(api);
    const xml = `<protocol xmlns="urn:dsp:protocol:2" id="test.http.client">
  <meta name="出站端口测试" description="经真实编译器与真实出站端口调用本机服务"/>
  <inputs>
    <param name="q" type="string" label="关键词"/>
  </inputs>
  <flow>
    <step id="call" tool="http" timeout="8s">
      <request method="GET" url="${api.url}/api/tickets?fixed=a%20b">
        <param name="q">{{ inputs.q }}</param>
        <param name="region">east</param>
        <header name="X-Request-Id">{{ ctx.requestId }}</header>
      </request>
      <auth cred="secret:TOKEN"/>
      <out name="out" type="json"/>
    </step>
  </flow>
  <outputs>
    <output name="out" from="call"/>
  </outputs>
  <expose>
    <api method="GET" path="/v1/http-client"/>
  </expose>
  <tests>
    <case name="default" label="默认入参">
      <expect from="call"/>
    </case>
  </tests>
</protocol>
`;
    const env = sampleEnv({ credentialSources: new Set(["secret:TOKEN"]), outboundAllow: (url) => policy.check(url, "read").allowed });
    const compiled = await compileXml(xml, env);
    assert.deepEqual(compiled.errors, []);
    const step = compiled.plan?.stepIndex.call;
    assert.ok(step, "编译出的计划里应有步骤 call");

    const q = "华东 & co=?#/中文";
    const result = await httpTool.run(makeCall(step, { rt, scope: { inputs: { q }, ctx: { requestId: "req-9" } } }));
    assert.deepEqual(result.products, { out: { ok: true } });

    const hit = api.hits[0];
    assert.ok(hit);
    const [path, search = ""] = hit.url.split("?");
    assert.equal(path, "/api/tickets");
    assert.ok(/^[\x21-\x7e]+$/.test(hit.url), `请求行里只应有可见 ASCII，实际：${hit.url}`);
    assert.deepEqual([...new URLSearchParams(search).entries()], [
      ["fixed", "a b"],
      ["q", q],
      ["region", "east"],
    ]);
    assert.equal(hit.headers["x-request-id"], "req-9");
    assert.equal(hit.headers.authorization, `Bearer ${SECRET_VALUES[0]}`);

    await httpTool.run(makeCall(step, { rt, scope: { inputs: { q: "" }, ctx: { requestId: "req-9" } } }));
    const again = api.hits[1]?.url.split("?")[1] ?? "";
    assert.deepEqual([...new URLSearchParams(again).entries()], [
      ["fixed", "a b"],
      ["region", "east"],
    ]);
  });

  test("地址里的空格与非 ASCII 字符在发出前转义；点段先合并再核对白名单", async () => {
    const api = await startApi(respondJson({ ok: true }));
    const port = portFor(api);

    await port.send(direct(`${api.url}/api/a b/华东?x=中 文&y=1`));
    assert.equal(api.hits[0]?.url, "/api/a%20b/%E5%8D%8E%E4%B8%9C?x=%E4%B8%AD%20%E6%96%87&y=1");

    // 点段合并后落到了 /api 之外：白名单拒绝，服务端收不到。
    await expectDsp(() => port.send(direct(`${api.url}/api/tickets/../../admin`)), "FORBIDDEN", (e) =>
      assert.deepEqual(e.detail, { host: `127.0.0.1:${api.port}`, path: "/admin" }),
    );
    assert.equal(api.hits.length, 1);
  });
});
