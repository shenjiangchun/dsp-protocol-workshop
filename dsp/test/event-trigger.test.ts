// 事件触发（决策 D138）：<event topic> 暴露 + POST /dsp/events/<topic> 入口，按 topic 执行已生效的服务。
import assert from "node:assert/strict";
import test from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import { DEMO_OWNER } from "../src/adapters/demo.ts";

const COOKIE = { Cookie: "dsp_session=alice-token" };

const LISTENER = `<protocol xmlns="urn:dsp:protocol:2" id="verify.event.listener">
  <meta name="事件监听（验证）" description="订阅 verify.order.closed 事件" tags="验证"/>
  <inputs><param name="months" type="integer" default="12" range="1,24"/></inputs>
  <flow>
    <step id="monthly" tool="sql" datasource="dw_sales" maxRows="1000" timeout="30s">
      <sql><![CDATA[
        SELECT region_code, SUM(sales_amt) AS amount
        FROM   dws_sales_region_monthly
        WHERE  month >= add_months(current_date, -{{ inputs.months }})
        GROUP  BY region_code
      ]]></sql>
    </step>
  </flow>
  <outputs><output name="items" from="monthly"/></outputs>
  <expose><event topic="verify.order.closed"/></expose>
  <tests>
    <case name="default-inputs"><expect from="monthly" rowsMin="1" rowsMax="20"/></case>
  </tests>
</protocol>`;

test("事件触发：按 topic 执行已生效的订阅服务，调用记录带 trigger=event", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const saved = await handle.state.runtime.save({ xml: LISTENER, actor: DEMO_OWNER });
    assert.deepEqual(saved.issues, [], saved.issues.map((issue) => issue.message).join("；"));
    await handle.state.runtime.activate("verify.event.listener", saved.version, DEMO_OWNER);

    const res = await fetch(`${handle.url}/dsp/events/verify.order.closed`, {
      method: "POST",
      headers: { ...COOKIE, "Content-Type": "application/json" },
      body: JSON.stringify({ months: 3 }),
    });
    assert.equal(res.status, 202);
    const view = (await res.json()) as { topic: string; fired: number };
    assert.equal(view.topic, "verify.event.listener" === "verify.event.listener" ? "verify.order.closed" : "");
    assert.equal(view.fired, 1);

    // 事件载荷并入入参（months=3 覆盖默认 12），后台执行完记 trigger=event 的调用记录
    let record: { status: string; trigger: string; serviceId: string } | undefined;
    for (let i = 0; i < 40; i += 1) {
      const calls = await handle.state.runtime.calls();
      record = calls.find((item) => item.trigger === "event" && item.serviceId === "verify.event.listener") as typeof record;
      if (record !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(record, "应有 trigger=event 的调用记录");
    assert.equal(record.status, "ok");
  } finally {
    await handle.close();
  }
});

test("事件触发：没人订阅的 topic 照常 202，fired=0 并说明", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/dsp/events/nobody.subscribes`, {
      method: "POST",
      headers: { ...COOKIE, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 202);
    const view = (await res.json()) as { fired: number; message: string };
    assert.equal(view.fired, 0);
    assert.match(view.message, /没有生效的服务订阅/);
  } finally {
    await handle.close();
  }
});

test("事件入口：未登录 401，载荷不是对象 400", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const anonymous = await fetch(`${handle.url}/dsp/events/x.y`, { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
    assert.equal(anonymous.status, 401);
    const bad = await fetch(`${handle.url}/dsp/events/x.y`, { method: "POST", headers: { ...COOKIE, "Content-Type": "application/json" }, body: "[1,2]" });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: { message: string } }).error.message, /JSON 对象/);
  } finally {
    await handle.close();
  }
});
