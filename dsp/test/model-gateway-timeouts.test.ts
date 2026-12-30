// 模型网关的超时配置（决策 D180）：总时限、等响应头（连接）的时限、流式读取的空闲时限。
// 网关是 127.0.0.1 上的假货；超时用毫秒级的小值，测试很快结束。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createMessagesClient } from "../src/platform/model-gateway/client.ts";
import type { MessagesClientOptions } from "../src/platform/model-gateway/client.ts";
import { fail, FakeGateway, hang, KEY, streamEvents } from "./model-gateway-helpers.ts";
import type { Answer } from "./model-gateway-helpers.ts";

const ASK = { messages: [{ role: "user" as const, content: "你好" }] };

/** 写了一段 message_start 之后就不再有数据：触发流空闲时限。 */
const stallAfterFirstChunk: Answer = (res) => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  res.write(`data: ${JSON.stringify(streamEvents("/v1/messages", { model: "opus" })[0])}\n\n`);
};

/** 把一段成功的应答按事件逐个慢慢写：每个事件之间隔 gapMs。 */
const drip = (gapMs: number): Answer => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  const events = streamEvents("/v1/messages", { model: "opus", text: "好的" });
  let index = 0;
  const timer = setInterval(() => {
    if (index >= events.length) {
      clearInterval(timer);
      res.end();
      return;
    }
    const item = events[index++] as unknown;
    res.write(typeof item === "string" ? `data: ${item}\n\n` : `data: ${JSON.stringify(item)}\n\n`);
  }, gapMs);
};

let gateway: FakeGateway;
let origin: string;
before(async () => {
  gateway = new FakeGateway();
  origin = await gateway.start();
});
after(async () => {
  await gateway.close();
});

const client = (extra: Partial<MessagesClientOptions> = {}) => createMessagesClient({ baseUrl: origin, apiKey: KEY, model: "opus", ...extra });

describe("模型网关超时（决策 D180）", () => {
  it("等响应头超过 connectTimeoutMs：按 timeout 失败，远早于总时限", async () => {
    gateway.script = () => hang;
    const started = Date.now();
    const error = await fail(client({ connectTimeoutMs: 150, timeoutMs: 5_000 }).complete(ASK));
    assert.equal(error.kind, "timeout");
    assert.ok(Date.now() - started < 2_000, "连接时限生效，不是等总时限");
  });

  it("流里长时间没有新数据：按空闲时限失败", async () => {
    gateway.script = () => stallAfterFirstChunk;
    const started = Date.now();
    const error = await fail(client({ idleTimeoutMs: 150, timeoutMs: 5_000 }).complete(ASK));
    assert.equal(error.kind, "timeout");
    assert.ok(Date.now() - started < 2_000, "空闲时限生效");
  });

  it("总时限仍然生效：没配连接/空闲时限时，卡住的请求按 timeoutMs 失败", async () => {
    gateway.script = () => hang;
    const started = Date.now();
    const error = await fail(client({ timeoutMs: 150 }).complete(ASK));
    assert.equal(error.kind, "timeout");
    assert.ok(Date.now() - started < 2_000);
  });

  it("每来一块数据就把空闲表重拨：慢慢分段送、总时长超过空闲时限也能收完", async () => {
    gateway.script = () => drip(60);
    const result = await client({ idleTimeoutMs: 200, timeoutMs: 5_000 }).complete(ASK);
    assert.equal(result.text, "好的");
    assert.equal(result.stopReason, "end_turn");
  });

  it("正常完成：三个时限都配了也不影响", async () => {
    gateway.script = (call) => {
      // 恢复默认应答
      return (res) => {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        for (const item of streamEvents(call.url, { model: "opus", text: "好" })) {
          res.write(typeof item === "string" ? `data: ${item}\n\n` : `data: ${JSON.stringify(item)}\n\n`);
        }
        res.end();
      };
    };
    const result = await client({ timeoutMs: 5_000, connectTimeoutMs: 1_000, idleTimeoutMs: 1_000 }).complete(ASK);
    assert.equal(result.text, "好");
  });
});
