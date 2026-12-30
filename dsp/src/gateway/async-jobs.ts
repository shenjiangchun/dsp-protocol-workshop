/**
 * 异步调用（Prefer: respond-async，决策 D132）：发起方拿 202 加任务号，执行在后台进行，结局写回任务存储；
 * 重启对账时纯读任务重跑、含写操作的标 interrupted。方法与网关主体（handler.ts）共用同一份状态，这里只多要一个窄接口。
 */
import { DspError } from "../core/errors.ts";
import type { Caller, Trigger } from "../core/types.ts";
import type { CallRecord } from "../runtime-contract.ts";
import type { RouteMatch } from "./router.ts";
import { ANONYMOUS_ID, DEFAULT_ANONYMOUS_RATE, GatewayError, toDspError } from "./types.ts";
import type { GatewayOptions, GatewayRequest, GatewayResponse, RunFacts, RunOutcome, RunSpec } from "./types.ts";

export interface AsyncJobsGateway {
  readonly options: GatewayOptions;
  now(): Date;
  newRunId(): string;
  run(spec: RunSpec): Promise<RunOutcome>;
  note(record: CallRecord): void;
}

const NO_FACTS: RunFacts = { steps: {}, dbCalls: 0, httpCalls: 0 };

type JobNote = (status: "ok" | "error", facts: RunFacts & { errorCode?: CallRecord["errorCode"]; cached?: boolean }) => void;
type RequestNote = (runId: string, trigger: Trigger, status: "ok" | "error", facts: RunFacts & { errorCode?: CallRecord["errorCode"]; cached?: boolean }) => void;

/** 异步调用：校验过身份后先记任务，再在后台执行；发起方马上拿到 202 与任务号。 */
export async function enqueueJob(gateway: AsyncJobsGateway, matched: RouteMatch, rawInputs: Record<string, unknown>, caller: Caller, headers: Record<string, string>, note: RequestNote): Promise<GatewayResponse> {
  const { route } = matched;
  const store = gateway.options.jobStore;
  if (store === undefined) throw new DspError({ code: "INTERNAL", message: "异步任务存储没有接上" });
  const jobId = gateway.newRunId();
  const at = gateway.now().toISOString();
  await store.put({
    jobId, serviceId: route.serviceId, version: route.version, callerId: caller.id,
    status: "running", hasWrite: route.plan.facts.hasWrite, inputs: rawInputs,
    createdAt: at, startedAt: at,
  });
  const spec: RunSpec = {
    serviceId: route.serviceId,
    version: route.version,
    plan: route.plan,
    caller,
    rawInputs,
    trigger: "async",
    runId: jobId,
    signal: undefined,
    rate: route.expose.rate ?? (caller.id === ANONYMOUS_ID ? (gateway.options.policy.anonymousRate ?? DEFAULT_ANONYMOUS_RATE) : undefined),
    headers,
  };
  void completeJob(gateway, jobId, spec, (status, facts) => note(jobId, "async", status, facts));
  return {
    status: 202,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobId, url: `/dsp/jobs/${jobId}`, serviceId: route.serviceId, version: route.version, status: "running" }),
  };
}

/** 后台跑一个异步任务，把结局写回任务存储；调用记录照记（trigger=async）。 */
export async function completeJob(gateway: AsyncJobsGateway, jobId: string, spec: RunSpec, note: JobNote): Promise<void> {
  const store = gateway.options.jobStore;
  if (store === undefined) return;
  try {
    const outcome = await gateway.run(spec);
    await store.update(jobId, { status: "ok", endedAt: gateway.now().toISOString(), result: { runId: outcome.runId, elapsedMs: outcome.elapsedMs, truncated: outcome.truncated } });
    note("ok", { steps: outcome.stepMeta, dbCalls: outcome.trace.dbCalls, httpCalls: outcome.trace.httpCalls });
  } catch (err) {
    const dsp = toDspError(err);
    await store.update(jobId, { status: "error", endedAt: gateway.now().toISOString(), error: { code: dsp.code, message: dsp.message } });
    note("error", { ...(dsp instanceof GatewayError ? (dsp.facts ?? NO_FACTS) : NO_FACTS), errorCode: dsp.code });
  }
}

/** 任务状态：发起者与管理员可见。 */
export async function jobStatusOf(gateway: AsyncJobsGateway, req: GatewayRequest, jobId: string): Promise<GatewayResponse> {
  const store = gateway.options.jobStore;
  if (store === undefined) {
    throw new DspError({ code: "NOT_FOUND", message: `任务不存在：${jobId}`, hint: "平台没有接异步任务存储" });
  }
  const job = await store.get(jobId);
  if (job === undefined) {
    throw new DspError({ code: "NOT_FOUND", message: `任务不存在：${jobId}`, hint: "检查任务号，或重新发起调用" });
  }
  const caller = req.authCaller ?? (await gateway.options.auth.authenticate({ scheme: "sso", headers: req.headers, cookies: req.cookies }));
  if (caller === null) {
    throw new DspError({ code: "AUTH", message: "未登录或登录已失效", hint: "先完成单点登录，再带上登录 Cookie 或 Authorization: Bearer 令牌" });
  }
  if (!caller.isAdmin && caller.id !== job.callerId) {
    throw new DspError({ code: "FORBIDDEN", message: "只有任务发起者或管理员能看任务状态", hint: "用发起任务的身份登录后再查" });
  }
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobId: job.jobId, serviceId: job.serviceId, version: job.version, status: job.status, hasWrite: job.hasWrite, createdAt: job.createdAt, startedAt: job.startedAt, endedAt: job.endedAt, error: job.error, result: job.result }),
  };
}

/**
 * 重启对账（决策 D132）：上次没跑完的 running 任务——纯读的重跑，含写操作的标 interrupted 等人工处理。
 * 装配层在种子服务部署完之后调用。返回处理的任务数。
 */
export async function recoverJobs(gateway: AsyncJobsGateway): Promise<number> {
  const store = gateway.options.jobStore;
  if (store === undefined) return 0;
  const running = await store.listRunning();
  for (const job of running) {
    if (job.hasWrite) {
      await store.update(job.jobId, { status: "interrupted", endedAt: gateway.now().toISOString() });
      continue;
    }
    const record = await gateway.options.registry.getVersion(job.serviceId, job.version).catch(() => undefined);
    if (record?.plan == null) {
      await store.update(job.jobId, { status: "error", endedAt: gateway.now().toISOString(), error: { code: "CONFLICT", message: `服务 ${job.serviceId} 的 v${job.version} 已经不在了，任务作废` } });
      continue;
    }
    const caller: Caller = { id: job.callerId, roles: [], isAdmin: false, credentials: {} };
    const spec: RunSpec = {
      serviceId: job.serviceId, version: job.version, plan: record.plan, caller,
      rawInputs: job.inputs, trigger: "async", runId: job.jobId, signal: undefined,
    };
    const started = job.startedAt === undefined ? gateway.now() : new Date(job.startedAt);
    const note: JobNote = (status, facts) => {
      const ended = gateway.now();
      const rec: CallRecord = {
        runId: job.jobId, serviceId: job.serviceId, version: job.version, trigger: "async", callerId: job.callerId, status,
        startedAt: started.toISOString(), endedAt: ended.toISOString(), elapsedMs: ended.getTime() - started.getTime(),
        steps: facts.steps, dbCalls: facts.dbCalls, httpCalls: facts.httpCalls,
      };
      if (facts.errorCode !== undefined) rec.errorCode = facts.errorCode;
      if (facts.cached === true) rec.cached = true;
      gateway.note(rec);
    };
    void completeJob(gateway, job.jobId, spec, note);
  }
  return running.length;
}
