// 子协议调用（protocol 步骤）：用同一个执行器递归执行被调协议的计划。
//
// 深度上限、运行号规则与“被调服务单独回调”都在这里；取计划的 lookupProtocol 是同步的，由装配层在顶层运行前备好快照。

import { DspError } from "../core/errors.ts";
import type { DspErrorCode } from "../core/errors.ts";
import type { Plan } from "../protocol/plan.ts";
import type { RunState, RuntimeBinding } from "./runtime.ts";
import type { ExecResult } from "./runtime.ts";
import { dspError } from "./trace.ts";
import type { Where } from "./trace.ts";

/** 子协议调用的最大深度。根运行的深度为 0。 */
export const MAX_PROTOCOL_DEPTH = 3;

/** 一次子协议运行：被调的计划、它的运行号（父运行号加序号）、嵌套深度与运行结果。 */
export interface ProtocolRunInfo {
  plan: Plan;
  runId: string;
  parentRunId: string;
  depth: number;
  result: ExecResult;
}

/** 调用另一个协议：用同一个执行器递归执行，主体沿用、触发方式不变、深度加一；返回它的输出值。 */
export async function callProtocol(
  state: RunState,
  binding: RuntimeBinding,
  args: { id: string; version?: number; alias?: string; args: Record<string, unknown> },
): Promise<Record<string, unknown>> {
  const where: Where = { stepId: binding.stepId, path: binding.path };
  const lookup = state.options.lookupProtocol;
  if (lookup === undefined) {
    throw dspError("TOOL", "子协议调用未启用", "运行环境需要提供 lookupProtocol：按 id 与 alias 或 version 取被调协议的编译计划", where);
  }
  if (state.depth + 1 > MAX_PROTOCOL_DEPTH) {
    throw dspError(
      "SEMANTIC",
      `子协议调用深度超过 ${MAX_PROTOCOL_DEPTH}（当前深度 ${state.depth}）`,
      "把公共部分抽成一个协议，让每一层只再调用一层",
      where,
    );
  }
  const plan = lookup({ id: args.id, version: args.version, alias: args.alias });
  if (plan === undefined) {
    const aliasWrong = args.alias !== undefined && args.alias !== "stable" ? `alias="${args.alias}" 不是已登记别名（只有 "stable" 或平台登记的别名）；` : "";
    const target = args.version !== undefined ? `version=${args.version} 对应的版本没有激活` : "没有已激活的版本";
    throw dspError(
      "NOT_FOUND",
      `被调协议 "${args.id}" 没有可用的版本（${target}）`,
      `${aliasWrong}确认它已在环境信息里列出并已激活；跟随生效版本写 <call id="${args.id}" alias="stable"/>，固定版本写 version="1"（纯整数，不带 v；与 alias 只能二选一）`,
      where,
    );
  }
  state.callSeq++;
  const nestedRunId = `${state.runId}/${String(state.callSeq)}`;
  // 子运行沿用本次的工具、表达式编译器、端口、平台策略与时钟；运行号带序号，请求号不变。
  const result = await state.execute({
    plan, tools: state.options.tools, expression: state.options.expression, ports: state.ports,
    inputs: args.args ?? {}, principal: state.principal, trigger: state.trigger,
    runId: nestedRunId, requestId: state.requestId, now: state.now, signal: binding.signal,
    debug: state.debug, platformLimits: state.options.platformLimits, devNoPermissionCheck: state.devNoPermissionCheck,
    depth: state.depth + 1, lookupProtocol: lookup, onProtocolRun: state.options.onProtocolRun,
  });
  // 被调服务的这一次运行单独交出去（调试运行不记）；回调出错不影响运行。
  const onProtocolRun = state.options.onProtocolRun;
  if (onProtocolRun !== undefined && !state.debug) {
    try {
      onProtocolRun({ plan, runId: nestedRunId, parentRunId: state.runId, depth: state.depth + 1, result });
    } catch (err) {
      state.log("error", "子协议运行的回调抛出了错误", binding.stepId, { message: err instanceof Error ? err.message : String(err) });
    }
  }
  // 子协议失败时，把它轨迹里的错误以本步骤的名义抛出；细节里带上子运行的标识。
  const failure = result.trace.error;
  if (result.trace.status !== "ok") {
    throw new DspError({
      code: (failure?.code ?? "INTERNAL") as DspErrorCode,
      message: failure?.message ?? "子协议运行被取消",
      hint: failure?.hint,
      path: binding.path,
      stepId: binding.stepId,
      detail: { protocolId: plan.protocolId, runId: result.trace.runId, stepId: failure?.stepId ?? null },
    });
  }
  return Object.fromEntries(Object.entries(result.outputs).map(([name, product]) => [name, product.value]));
}
