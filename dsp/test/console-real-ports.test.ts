/**
 * 控制台装配了真实端口之后：http 步骤经真实客户端访问本机的演示接口（出站白名单管着），llm 步骤经大模型端口。
 */
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { exchangeRates, holidaysOf } from "../src/adapters/console/demo-api.ts";
import { createGatewayLlmPort } from "../src/platform/model-gateway/llm-port.ts";
import type { MessagesClient } from "../src/platform/model-gateway/types.ts";

const PORT = 18797;
const ORIGIN = `http://127.0.0.1:${PORT}`;

const protocol = (flow: string, outputs: string): string =>
  `<protocol xmlns="urn:dsp:protocol:2" id="demo.ports"><meta name="端口演示"/><inputs><param name="date" type="date" label="日期" required="true"/><param name="note" type="string" label="备注" default="华东区回升"/></inputs><flow>${flow}</flow><outputs>${outputs}</outputs></protocol>`;

const HTTP_STEP = `<step id="rate" tool="http" timeout="5s"><request method="GET" url="${ORIGIN}/demo-api/exchange-rate"><param name="date">{{ inputs.date }}</param></request><out name="out" type="json" fields="date:string,base:string,rates:object"/></step>`;
const LLM_STEP = `<step id="insight" tool="llm" timeout="10s"><prompt maxTokens="200"><![CDATA[用一句话说明：{{ inputs.note }}]]></prompt><out name="out" type="text" media="text/markdown"/></step>`;

describe("控制台：真实的出站与大模型端口", () => {
  let handle: ConsoleHandle | undefined;
  after(async () => {
    await handle?.close();
  });

  test("http 步骤真的发出网络请求，拿到演示接口的 JSON；白名单外的地址在编译期就被拒", async () => {
    handle = await startConsole({ history: false, port: PORT, outbound: [`${ORIGIN}/demo-api/`] });
    const xml = protocol(HTTP_STEP, `<output name="rate" from="rate.out"/>`);
    const result = await handle.state.runtime.runDebug({ xml, inputs: { date: "2026-12-26" } });
    assert.equal(result.status, "ok", JSON.stringify(result.issues));
    const rate = result.outputs.rate?.value as { date: string; base: string; rates: Record<string, number> };
    assert.equal(rate.date, "2026-12-26");
    assert.equal(rate.base, "USD");
    assert.ok(Math.abs(rate.rates.CNY ?? 0) < 10 && Math.abs(rate.rates.CNY ?? 0) > 5, `CNY=${String(rate.rates.CNY)}`);
    assert.deepEqual(rate.rates, exchangeRates("2026-12-26"));
    // 白名单之外（同一个服务的页面接口）：保存时就是编译错误
    const outside = protocol(HTTP_STEP.replace(`${ORIGIN}/demo-api/exchange-rate`, `${ORIGIN}/console/api/services`), `<output name="rate" from="rate.out"/>`);
    const saved = await handle.state.runtime.save({ xml: outside, actor: { id: "alice", isAdmin: true, roles: [] } });
    assert.ok(saved.issues.some((issue) => issue.detail !== undefined && typeof issue.detail === "object" && (issue.detail as { rule?: string }).rule === "URL_ALLOWED"), JSON.stringify(saved.issues));
    assert.equal(saved.activatable, false);
    // 端口自己也不放行：绕过编译器直接调用端口
    const port = handle.state.runtime.ports.tools?.http;
    assert.ok(port !== undefined);
    await assert.rejects(port.send({ method: "GET", url: `${ORIGIN}/console/api/services`, effect: "read", headers: {}, timeoutMs: 5000, maxBytes: 1_000_000, context: { runId: "x", principal: { kind: "owner", ownerId: "alice" }, signal: new AbortController().signal } }), /出站白名单/);
  });

  test("演示接口：参数不对回 400，协议里这一步按失败处理；接口可以直接访问", async () => {
    assert.ok(handle !== undefined);
    const result = await handle.state.runtime.runDebug({ xml: protocol(HTTP_STEP, `<output name="rate" from="rate.out"/>`), inputs: { date: "2026-12-26" } });
    assert.equal(result.status, "ok");
    const bad = await handle.state.runtime.runDebug({ xml: protocol(HTTP_STEP.replace(`<param name="date">{{ inputs.date }}</param>`, `<param name="date">not-a-date</param>`), `<output name="rate" from="rate.out"/>`), inputs: { date: "2026-12-26" } });
    assert.equal(bad.status, "error");
    assert.equal(bad.issues[0]?.code, "TOOL");
    assert.match(bad.issues[0]?.message ?? "", /400/);
    const direct = await fetch(`${ORIGIN}/demo-api/holidays?month=2026-10`);
    assert.equal(direct.status, 200);
    assert.deepEqual(await direct.json(), { month: "2026-10", days: holidaysOf("2026-10") });
    assert.equal((await fetch(`${ORIGIN}/demo-api/nope`)).status, 404);
    // 不带白名单启动的控制台：http 步骤编译不过
    const plain = await startConsole({ history: false, port: 0 });
    try {
      const compiled = await plain.state.compiler.compile(protocol(HTTP_STEP, `<output name="rate" from="rate.out"/>`));
      assert.ok(compiled.errors.some((issue) => (issue.detail as { rule?: string } | undefined)?.rule === "URL_ALLOWED"));
    } finally {
      await plain.close();
    }
  });

  test("llm 步骤经大模型端口运行；没有端口时编译期就拒绝", async () => {
    const requests: string[] = [];
    const client: MessagesClient = {
      async complete(req) {
        requests.push(req.messages.map((message) => message.content).join("\n"));
        return { text: "华东区在回升。", stopReason: "end_turn", tokensIn: 30, tokensOut: 8, elapsedMs: 2 };
      },
    };
    const withLlm = await startConsole({ history: false, port: 0, llm: createGatewayLlmPort({ default: { client } }) });
    try {
      const result = await withLlm.state.runtime.runDebug({ xml: protocol(LLM_STEP, `<output name="insight" from="insight.out"/>`), inputs: { date: "2026-12-26" } });
      assert.equal(result.status, "ok", JSON.stringify(result.issues));
      assert.deepEqual(result.outputs.insight?.value, "华东区在回升。");
      assert.deepEqual(requests, ["用一句话说明：华东区回升"]);
      assert.equal(withLlm.state.env.llmAvailable, true);
    } finally {
      await withLlm.close();
    }
    const plain = await startConsole({ history: false, port: 0 });
    try {
      const compiled = await plain.state.compiler.compile(protocol(LLM_STEP, `<output name="insight" from="insight.out"/>`));
      assert.ok(compiled.errors.some((issue) => (issue.detail as { rule?: string } | undefined)?.rule === "LLM_AVAILABLE"));
    } finally {
      await plain.close();
    }
  });
});
