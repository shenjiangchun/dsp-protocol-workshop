// 流式输出（决策 D137）：Accept: text/event-stream 时逐步推 step 事件，最后推 result。
import assert from "node:assert/strict";
import test from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";

const COOKIE = { Cookie: "dsp_session=alice-token" };

test("SSE 流式输出：逐步推 step 事件，最后推 result", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/sales/region-summary?months=3`, {
      headers: { ...COOKIE, Accept: "text/event-stream" },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const reader = res.body?.getReader();
    assert.ok(reader, "应有流式响应体");
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const events = [...text.matchAll(/event: (\w+)\ndata: (.*?)\n\n/gs)].map((match) => [match[1], match[2]] as const);
    assert.ok(events.some(([name]) => name === "step"), `应有 step 事件：${text.slice(0, 120)}`);
    const result = JSON.parse(events.find(([name]) => name === "result")?.[1] ?? "{}") as { status: string };
    assert.equal(result.status, "ok");
    // 步进事件带步骤名与状态
    const step = JSON.parse(events.find(([name]) => name === "step")?.[1] ?? "{}") as { stepId?: string };
    assert.ok(step.stepId);
  } finally {
    await handle.close();
  }
});

test("SSE 流式输出：执行出错时推 error 事件", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/sales/region-summary?months=99`, {
      headers: { ...COOKIE, Accept: "text/event-stream" },
    });
    assert.equal(res.status, 200);
    let text = "";
    const reader = res.body?.getReader();
    assert.ok(reader);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const events = [...text.matchAll(/event: (\w+)\ndata: (.*?)\n\n/gs)].map((match) => [match[1], match[2]] as const);
    const error = JSON.parse(events.find(([name]) => name === "error")?.[1] ?? "{}") as { code: string; message: string };
    assert.equal(error.code, "INPUT", "入参越界应在 error 事件里");
    assert.match(error.message, /超出取值范围/);
  } finally {
    await handle.close();
  }
});
