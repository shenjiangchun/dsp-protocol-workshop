/**
 * 定时触发。注册表在激活与启用时把每个 schedule 暴露交过来，这里把它接成调度任务；
 * 到点时以服务负责人的身份运行，写一条触发方式为 schedule 的调用记录。
 * 第一版只运行与记录，不推送结果（expose 里的 deliver 等接上出站端口与凭据端口之后再加）。
 */
import type { DspErrorCode } from "../core/errors.ts";
import type { Product, StepMeta } from "../core/types.ts";
import { validateInputs } from "../gateway/inputs.ts";
import type { ValidateOptions } from "../gateway/inputs.ts";
import { isErrorCode, toDspError } from "../gateway/types.ts";
import type { ScheduledJob } from "../platform/ports.ts";
import type { Plan } from "../protocol/plan.ts";
import type { Registry } from "../registry/registry.ts";
import type { ScheduleExpose, ScheduledJobInfo } from "../registry/types.ts";
import type { CallRecord, ExecutionTrace, Executor } from "../runtime-contract.ts";

export interface ScheduleOptions {
  /** 取服务的当前生效版本：服务被禁用抛 CONFLICT，没有生效版本抛 NOT_FOUND。 */
  resolveActive: Registry["resolveActive"];
  /** 取运行号。 */
  newRunId(): string;
  /** 写一条调用记录。 */
  note(record: CallRecord): void;
  executor: Executor;
  /** 触发前校验负责人是否仍然有效；不给就一律有效。 */
  isOwnerValid?: (ownerId: string) => Promise<boolean>;
  /** 入参校验的选项：枚举候选值、时钟。 */
  inputs?: Omit<ValidateOptions, "timeZone">;
  now: () => Date;
}

/**
 * 一次定时触发的结果。
 * skipped：什么都没跑，也不写调用记录——登记任务时的版本已经不是生效版本（换过版本、服务被禁用），或者那个 schedule 暴露不存在。
 */
export interface ScheduledRun {
  runId: string;
  serviceId: string;
  version: number;
  status: "ok" | "error" | "skipped";
  errorCode?: DspErrorCode;
  /** 没有成功时的说明。 */
  message?: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, Product>;
  trace?: ExecutionTrace;
}

export interface Scheduler {
  /** 交给注册表的 buildJob：任务号由注册表填。 */
  buildJob(info: ScheduledJobInfo): ScheduledJob;
  /** 立刻触发一个服务当前生效版本的某个 schedule 暴露（按声明顺序的第 index 个，默认 0）。调度器到点时调的也是它。 */
  run(serviceId: string, index?: number): Promise<ScheduledRun>;
}

/** 计划里的 schedule 暴露，按声明顺序。 */
export function scheduleExposes(plan: Plan): ScheduleExpose[] {
  return plan.expose.filter((expose): expose is ScheduleExpose => expose.kind === "schedule");
}

const NO_FACTS = { steps: {}, dbCalls: 0, httpCalls: 0 } as const;

export function createScheduler(options: ScheduleOptions): Scheduler {
  /** expectedVersion：调度任务登记时的版本号；给出且与当前生效版本不同，说明是旧任务，直接跳过。 */
  async function fire(serviceId: string, index: number, expectedVersion: number | undefined): Promise<ScheduledRun> {
    const started = options.now();
    const runId = options.newRunId();
    const outcome: ScheduledRun = { runId, serviceId, version: 0, status: "skipped", inputs: {}, outputs: {} };
    let ownerId = "";
    const note = (status: "ok" | "error", errorCode: DspErrorCode | undefined, facts: { steps: Record<string, StepMeta>; dbCalls: number; httpCalls: number }): void => {
      const ended = options.now();
      const record: CallRecord = {
        runId,
        serviceId,
        version: outcome.version,
        trigger: "schedule",
        callerId: ownerId,
        status,
        startedAt: started.toISOString(),
        endedAt: ended.toISOString(),
        elapsedMs: Math.max(0, ended.getTime() - started.getTime()),
        steps: facts.steps,
        dbCalls: facts.dbCalls,
        httpCalls: facts.httpCalls,
      };
      if (errorCode !== undefined) record.errorCode = errorCode;
      options.note(record);
    };
    const fail = (code: DspErrorCode, message: string): ScheduledRun => {
      note("error", code, NO_FACTS);
      outcome.status = "error";
      outcome.errorCode = code;
      outcome.message = message;
      return outcome;
    };

    try {
      const active = await options.resolveActive(serviceId);
      outcome.version = active.version.version;
      if (expectedVersion !== undefined && expectedVersion !== outcome.version) return outcome;
      const expose = scheduleExposes(active.plan)[index];
      if (expose === undefined) return fail("NOT_FOUND", `服务「${serviceId}」没有第 ${index + 1} 个 schedule 暴露`);
      ownerId = active.service.ownerId;
      if (options.isOwnerValid !== undefined && !(await options.isOwnerValid(ownerId))) {
        return fail("FORBIDDEN", `负责人「${ownerId}」已失效，定时任务不再触发`);
      }
      try {
        outcome.inputs = Object.fromEntries(expose.args.map(({ name, value }) => [name, value({})]));
      } catch (err) {
        return fail("SEMANTIC", `定时入参求值失败：${err instanceof Error ? err.message : String(err)}`);
      }
      const validation = await validateInputs(active.plan.inputs, outcome.inputs, { ...options.inputs, timeZone: active.plan.policies.tz });
      if (!validation.ok) return fail("INPUT", `入参校验失败：${validation.issues.map((issue) => issue.message).join("；")}`);
      outcome.inputs = validation.values;
      const result = await options.executor({
        plan: active.plan,
        inputs: validation.values,
        principal: { kind: "owner", ownerId },
        trigger: "schedule",
        runId,
      });
      outcome.trace = result.trace;
      if (result.trace.status !== "ok") {
        const code = result.trace.error?.code;
        return fail(isErrorCode(code) ? code : "INTERNAL", result.trace.error?.message ?? `运行没有成功结束（${result.trace.status}）`);
      }
      outcome.outputs = result.outputs;
      outcome.status = "ok";
      note("ok", undefined, { steps: result.stepMeta, dbCalls: result.trace.dbCalls, httpCalls: result.trace.httpCalls });
      return outcome;
    } catch (err) {
      const dsp = toDspError(err);
      // 服务被禁用或已不存在：旧任务，什么都不记。
      if (dsp.code === "CONFLICT" || dsp.code === "NOT_FOUND") {
        outcome.message = dsp.message;
        return outcome;
      }
      return fail(dsp.code, dsp.message);
    }
  }

  return {
    buildJob(info) {
      const index = scheduleExposes(info.plan).indexOf(info.expose);
      return {
        id: "",
        cron: info.expose.cron,
        tz: info.expose.tz,
        fire: () => {
          void fire(info.serviceId, index, info.version);
        },
      };
    },
    run: (serviceId, index = 0) => fire(serviceId, index, undefined),
  };
}
