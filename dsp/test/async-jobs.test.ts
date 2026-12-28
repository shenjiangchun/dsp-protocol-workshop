// 异步调用（决策 D132）：Prefer: respond-async → 202 加任务号，后台执行；任务状态可查；重启对账重跑纯读任务、写任务标中断。
import assert from "node:assert/strict";
import test from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import { createMemoryJobStore } from "../src/platform/index.ts";

const COOKIE = { Cookie: "dsp_session=alice-token" };

interface JobView {
  jobId: string;
  url: string;
  serviceId: string;
  status: string;
  hasWrite: boolean;
  error?: { code: string; message: string };
  result?: { runId: string; elapsedMs: number };
}

test("异步调用：202 加任务号，后台执行完成，任务状态变成 ok", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/sales/region-summary?months=3`, { headers: { ...COOKIE, Prefer: "respond-async" } });
    assert.equal(res.status, 202);
    const view = (await res.json()) as JobView;
    assert.equal(view.status, "running");
    assert.equal(view.serviceId, "sales.region.summary");
    assert.ok(view.jobId.length > 0);
    assert.ok(view.url.startsWith("/dsp/jobs/"));

    // 轮询任务状态到 ok
    let job: JobView | undefined;
    for (let i = 0; i < 40; i += 1) {
      const status = await fetch(`${handle.url}${view.url}`, { headers: COOKIE });
      assert.equal(status.status, 200);
      job = (await status.json()) as JobView;
      if (job.status !== "running") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(job !== undefined);
    assert.equal(job.status, "ok");
    assert.ok((job.result?.elapsedMs ?? 0) >= 0);
  } finally {
    await handle.close();
  }
});

test("异步调用：调用记录按 trigger=async 记账", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/sales/region-summary?months=3`, { headers: { ...COOKIE, Prefer: "respond-async" } });
    assert.equal(res.status, 202);
    const view = (await res.json()) as JobView;
    for (let i = 0; i < 40; i += 1) {
      const status = await fetch(`${handle.url}${view.url}`, { headers: COOKIE });
      if (((await status.json()) as JobView).status === "ok") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const calls = await handle.state.runtime.calls();
    assert.ok(calls.some((record) => record.trigger === "async" && record.runId === view.jobId), "异步执行的调用记录带 trigger=async");
  } finally {
    await handle.close();
  }
});

test("异步任务状态：只有发起者与管理员能看，别的用户 403", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const res = await fetch(`${handle.url}/v1/sales/region-summary?months=3`, { headers: { ...COOKIE, Prefer: "respond-async" } });
    const view = (await res.json()) as JobView;
    const bob = await fetch(`${handle.url}${view.url}`, { headers: { Cookie: "dsp_session=bob-token" } });
    assert.equal(bob.status, 403);
    const alice = await fetch(`${handle.url}${view.url}`, { headers: COOKIE });
    assert.equal(alice.status, 200);
    const anonymous = await fetch(`${handle.url}${view.url}`);
    assert.equal(anonymous.status, 401);
  } finally {
    await handle.close();
  }
});

test("重启对账：纯读任务重跑，含写任务的标 interrupted", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const store = handle.state.platform.ports.jobStore;
    const now = new Date().toISOString();
    await store.put({ jobId: "job-read", serviceId: "sales.region.summary", version: 1, callerId: "alice", status: "running", hasWrite: false, inputs: { months: 3 }, createdAt: now, startedAt: now });
    await store.put({ jobId: "job-write", serviceId: "sales.region.summary", version: 1, callerId: "alice", status: "running", hasWrite: true, inputs: { months: 3 }, createdAt: now, startedAt: now });
    const recovered = await handle.state.runtime.gateway.recoverJobs();
    assert.equal(recovered, 2);
    assert.equal((await store.get("job-write"))?.status, "interrupted", "含写操作的任务不自动重跑");
    // 纯读任务被重跑：等它跑完
    for (let i = 0; i < 40; i += 1) {
      const job = await store.get("job-read");
      if (job?.status === "ok") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal((await store.get("job-read"))?.status, "ok");
  } finally {
    await handle.close();
  }
});

test("任务存储：内存实现的基本读写与 running 列表", async () => {
  const store = createMemoryJobStore();
  await store.put({ jobId: "j1", serviceId: "s", version: 1, callerId: "a", status: "running", hasWrite: false, inputs: {}, createdAt: new Date().toISOString() });
  assert.equal((await store.get("j1"))?.status, "running");
  await store.update("j1", { status: "ok", result: { runId: "r", elapsedMs: 3, truncated: false } });
  assert.equal((await store.get("j1"))?.status, "ok");
  assert.equal((await store.listRunning()).length, 0);
  await store.put({ jobId: "j2", serviceId: "s", version: 1, callerId: "a", status: "running", hasWrite: true, inputs: {}, createdAt: new Date().toISOString() });
  assert.deepEqual((await store.listRunning()).map((job) => job.jobId), ["j2"]);
});
