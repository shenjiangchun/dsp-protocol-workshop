/**
 * 事件触发的入站入口（决策 D138）：POST /dsp/events/<topic>，载荷是 JSON 对象。
 * 平台的消息总线把业务事件投递到这里（生产上也可以由内网适配器直接把事件交给 executor，不经过 HTTP）；
 * 网关按 topic 找到所有已生效服务的 event 暴露，逐个执行：入参 = 事件载荷 + <arg> 的固定值。
 */
import { DspError } from "../core/errors.ts";
import type { Caller, Trigger } from "../core/types.ts";
import type { CallRecord } from "../runtime-contract.ts";
import type { RunFacts, RunOutcome, RunSpec } from "./types.ts";
import type { GatewayOptions, GatewayRequest, GatewayResponse } from "./types.ts";

export interface EventsGateway {
  readonly options: GatewayOptions;
  now(): Date;
  newRunId(): string;
  run(spec: RunSpec): Promise<RunOutcome>;
  note(record: CallRecord): void;
}

const NO_FACTS: RunFacts = { steps: {}, dbCalls: 0, httpCalls: 0 };

/** 事件载荷必须是 JSON 对象；其余方法取 JSON 请求体。 */
function payloadOf(req: GatewayRequest): Record<string, unknown> {
  if (req.body === undefined || req.body === null) return {};
  if (typeof req.body === "object" && !Array.isArray(req.body)) return req.body as Record<string, unknown>;
  throw new DspError({ code: "INPUT", message: "事件载荷必须是 JSON 对象", hint: "把事件的字段放在 JSON 对象里，键与订阅协议的入参名对应" });
}

export async function handleEvent(gateway: EventsGateway, req: GatewayRequest, topic: string): Promise<GatewayResponse> {
  // 事件入口与接口同一个鉴权口径：生产上由平台网关在投递前验签（决策 D139 的 HMAC 签名），这里再认一次身份。
  const caller = req.authCaller ?? (await gateway.options.auth.authenticate({ scheme: "sso", headers: req.headers, cookies: req.cookies }));
  if (caller === null) {
    throw new DspError({ code: "AUTH", message: "未登录或登录已失效", hint: "事件投递方也要带登录信息（平台网关注入）" });
  }
  const payload = payloadOf(req);
  const services = await gateway.options.registry.listServices();
  let fired = 0;
  for (const service of services) {
    if (!service.enabled || service.activeVersion === undefined) continue;
    const record = await gateway.options.registry.getVersion(service.id, service.activeVersion).catch(() => undefined);
    if (record?.plan == null) continue;
    const trigger = record.plan.expose.find((item) => item.kind === "event" && item.topic === topic);
    if (trigger === undefined || trigger.kind !== "event") continue;
    fired += 1;
    const runId = gateway.newRunId();
    const started = gateway.now();
    // 固定入参在触发时求值（作用域里只有 ctx），事件载荷按入参名并入，重名时固定入参优先。
    const fixed = Object.fromEntries(trigger.args.map((arg) => [arg.name, arg.value({})]));
    const rawInputs = { ...payload, ...fixed };
    const spec: RunSpec = {
      serviceId: service.id, version: record.version, plan: record.plan, caller,
      rawInputs, trigger: "event", runId, signal: req.signal,
    };
    void (async () => {
      let status: "ok" | "error" = "ok";
      let facts: RunFacts & { errorCode?: CallRecord["errorCode"] } = NO_FACTS;
      try {
        const outcome = await gateway.run(spec);
        facts = { steps: outcome.stepMeta, dbCalls: outcome.trace.dbCalls, httpCalls: outcome.trace.httpCalls };
      } catch (err) {
        status = "error";
        const dsp = err instanceof DspError ? err : new DspError({ code: "INTERNAL", message: String(err) });
        facts = { ...NO_FACTS, errorCode: dsp.code };
      }
      const ended = gateway.now();
      const rec: CallRecord = {
        runId, serviceId: service.id, version: record.version, trigger: "event", callerId: caller.id, status,
        startedAt: started.toISOString(), endedAt: ended.toISOString(), elapsedMs: ended.getTime() - started.getTime(),
        steps: facts.steps, dbCalls: facts.dbCalls, httpCalls: facts.httpCalls,
      };
      if (facts.errorCode !== undefined) rec.errorCode = facts.errorCode;
      gateway.note(rec);
    })();
  }
  return {
    status: 202,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic, fired, message: fired === 0 ? "没有生效的服务订阅这个主题" : `已触发 ${fired} 个服务` }),
  };
}

// 给 handler.ts 用的类型再导出
export type { Trigger };
