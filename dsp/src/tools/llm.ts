// llm 工具：把渲染好的提示词交给大模型端口，产出文本产物。
// 端口不可用时拒绝执行。含大模型的服务不缓存、输出不进确定性步骤，这些在编译期与引擎里保证。
// 策略里给了 llmCallsPerDay / llmTokensPerDay 时按当日配额执行（决策 D33）：计数在本进程内，键是「协议 + 当地日期」；
// 多实例各计各的、重启归零——平台侧的线路限流由网关自己保证，这里是协议的自我保护。

import { DspError } from "../core/errors.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import type { LlmRequest, LlmResult } from "../platform/ports.ts";
import { bodyMismatch, errorText, fail, portContext, portError } from "./expr.ts";

export const llmTool: Tool = { name: "llm", run: runLlm };

interface LlmQuota {
  calls: number;
  tokens: number;
}

/** 当日配额计数（进程内）。 */
const DAILY_QUOTA = new Map<string, LlmQuota>();
/** 最多留这么多天的计数，防止无限增长。 */
const MAX_QUOTA_KEYS = 1000;

/** 配额键：协议按策略时区的当天。没配限额就不执行配额。 */
function quotaKey(call: ToolCall): string | undefined {
  const policies = call.rt.plan?.policies;
  if (policies === undefined || (policies.llmCallsPerDay === undefined && policies.llmTokensPerDay === undefined)) return undefined;
  const day = new Date(call.rt.now()).toLocaleDateString("en-CA", { timeZone: policies.tz });
  return `llm:quota:${call.rt.plan?.protocolId ?? "unknown"}:${day}`;
}

function quotaOf(key: string): LlmQuota {
  const hit = DAILY_QUOTA.get(key);
  if (hit !== undefined) return hit;
  if (DAILY_QUOTA.size >= MAX_QUOTA_KEYS) DAILY_QUOTA.clear();
  const fresh = { calls: 0, tokens: 0 };
  DAILY_QUOTA.set(key, fresh);
  return fresh;
}

function enforceQuota(call: ToolCall): void {
  const key = quotaKey(call);
  if (key === undefined) return;
  const policies = call.rt.plan?.policies;
  const quota = quotaOf(key);
  if (policies?.llmCallsPerDay !== undefined && quota.calls >= policies.llmCallsPerDay) {
    fail(call, { code: "LIMIT", message: `当日大模型调用次数已用完（协议策略上限 ${policies.llmCallsPerDay} 次）`, hint: "在 <policies llmCallsPerDay> 里调高上限，或过了当天再试" });
  }
  if (policies?.llmTokensPerDay !== undefined && quota.tokens >= policies.llmTokensPerDay) {
    fail(call, { code: "LIMIT", message: `当日大模型 token 已用完（协议策略上限 ${policies.llmTokensPerDay}）`, hint: "在 <policies llmTokensPerDay> 里调高上限，或缩短提示词" });
  }
}

/** 调用完成之后记账：次数加一、token 累计。最后一次可能越过 token 上限，之后的一律拒绝。 */
function accountQuota(call: ToolCall, tokensOut: number): void {
  const key = quotaKey(call);
  if (key === undefined) return;
  const quota = quotaOf(key);
  quota.calls += 1;
  quota.tokens += Math.max(0, tokensOut);
}

async function runLlm(call: ToolCall): Promise<ToolResult> {
  const body = call.node.body;
  if (body.kind !== "llm") fail(call, bodyMismatch(body.kind, "llm"));

  const llm = call.rt.ports.llm;
  if (!llm || llm.isAvailable() !== true) {
    fail(call, {
      code: "TOOL",
      message: "大模型能力未启用",
      hint: "部署时需要接入大模型端口（ports.llm）；机密级协议不能使用大模型",
    });
  }

  let rendered: unknown;
  try {
    rendered = body.renderPrompt(call.scope);
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `提示词渲染失败：${errorText(error)}`, hint: "检查 prompt 里引用的名字；它们要在本步骤的作用域内" },
      error,
    );
  }

  enforceQuota(call);
  const request: LlmRequest = { prompt: String(rendered), context: portContext(call) };
  if (body.model !== undefined) request.model = body.model;
  if (body.maxTokens !== undefined) request.maxTokens = body.maxTokens;
  let result: LlmResult;
  try {
    result = await llm.complete(request);
  } catch (error) {
    if (error instanceof DspError) throw error;
    // 模型服务的报错会回显提示词，而提示词里有数据行：不带出原始错误的信息。
    throw portError(call, error, {
      message: "大模型调用失败",
      hint: "稍后重试，或换一个模型别名；可在步骤上声明 retry 与 retryOn=timeout",
      hideCause: true,
    });
  }
  if (!result || typeof result.text !== "string") {
    fail(call, { code: "TOOL", message: "大模型端口没有返回文本", hint: "检查大模型端口的实现：complete 应返回含 text 的结果" });
  }
  accountQuota(call, typeof result.tokensOut === "number" ? result.tokensOut : 0);
  // 只声明了一个 out 就用它的名字，否则产物叫 out。
  const outs = call.node.outs;
  const name = outs.length === 1 && outs[0] !== undefined ? outs[0].name : "out";
  return { products: { [name]: result.text } };
}
