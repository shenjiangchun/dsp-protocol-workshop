/**
 * SSE 流式输出（决策 D137）：Accept: text/event-stream 时逐步推 step 事件，最后推 result 或 error。
 * 观测流不缓冲结果：产物的正式交付走普通接口调用。这里与网关主体（handler.ts）共用一份状态，只要一个窄接口。
 */
import { DspError } from "../core/errors.ts";
import type { Caller, Trigger } from "../core/types.ts";
import type { CallRecord } from "../runtime-contract.ts";
import type { RouteMatch } from "./router.ts";
import { ANONYMOUS_ID, DEFAULT_ANONYMOUS_RATE, GatewayError, toDspError } from "./types.ts";
import type { GatewayRequest, RunFacts, RunOutcome, RunSpec, StreamResponse } from "./types.ts";

export interface StreamGateway {
  now(): Date;
  newRunId(): string;
  run(spec: RunSpec): Promise<RunOutcome>;
  anonymousRate(): { count: number; windowMs: number } | undefined;
}

const NO_FACTS: RunFacts = { steps: {}, dbCalls: 0, httpCalls: 0 };

type StreamNote = (runId: string, trigger: Trigger, status: "ok" | "error", facts: RunFacts & { errorCode?: CallRecord["errorCode"]; cached?: boolean }) => void;

export function streamApi(gateway: StreamGateway, matched: RouteMatch, rawInputs: Record<string, unknown>, caller: Caller, headers: Record<string, string>, note: StreamNote): StreamResponse {
  const { route } = matched;
  const runId = gateway.newRunId();
  const spec: RunSpec = {
    serviceId: route.serviceId,
    version: route.version,
    plan: route.plan,
    caller,
    rawInputs,
    trigger: "api",
    runId,
    signal: undefined,
    rate: route.expose.rate ?? (caller.id === ANONYMOUS_ID ? gateway.anonymousRate() : undefined),
    headers,
  };
  return {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
    body: (out) => {
      const send = (event: string, data: unknown): void => {
        out.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      void (async () => {
        try {
          const outcome = await gateway.run({
            ...spec,
            onEvent: (runEvent) => {
              if (runEvent.type === "step.start" || runEvent.type === "step.end" || runEvent.type === "step.error") send("step", runEvent);
            },
          });
          send("result", { runId, status: "ok", elapsedMs: outcome.elapsedMs, truncated: outcome.truncated });
          note(runId, "api", "ok", { steps: outcome.stepMeta, dbCalls: outcome.trace.dbCalls, httpCalls: outcome.trace.httpCalls });
          out.end();
        } catch (err) {
          const dsp = toDspError(err);
          send("error", { code: dsp.code, message: dsp.message, hint: dsp.hint });
          note(runId, "api", "error", { ...(dsp instanceof GatewayError ? (dsp.facts ?? NO_FACTS) : NO_FACTS), errorCode: dsp.code });
          out.end();
        }
      })();
    },
  };
}
