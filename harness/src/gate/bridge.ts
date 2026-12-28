// 工具调用的拦截：接在 SDK 的 tool_call 事件上，每次调用先过这里，再轮到执行。
// 顺序照 Piora 的 tool-permission-bridge，去掉了它的桌面场景（团队代理、房间回复、工作区只读策略）：
// 1. 不认识的工具：拒绝。
// 2. 当前能力集之外的工具：拒绝。
// 3. 重新校验参数。SDK 的 tool_call 事件允许扩展就地改参数，改过之后 SDK 不再校验，所以必须在这里再校验一次。
// 4. 审阅控制器决定放行与否。模型拒绝过之后整个运行已经在停，这时的拒绝带上 terminate。
// 内核只认识结构化的 ToolCallEvent 与 ToolCallDecision；接 SDK 的那一层适配放在会话包装里。

import type { ToolDescriptor, ToolPermissionState } from "./policy.ts";
import { ReviewController, type ReviewEvidence } from "./review.ts";

export interface ToolCallEvent {
  toolName: string;
  toolCallId: string;
  input: unknown;
}

export interface ToolCallDecision {
  block?: boolean;
  reason?: string;
  /** 连运行一起停下。 */
  terminate?: boolean;
}

/** 返回 undefined 表示不拦截。 */
export type ToolCallHandler = (event: ToolCallEvent) => Promise<ToolCallDecision | undefined>;

export type ValidationResult = { ok: true; normalized?: unknown } | { ok: false; reason: string };

export interface ToolCallGuardDependencies {
  tool: (name: string) => ToolDescriptor | undefined;
  active: (name: string) => boolean;
  validate: (name: string, input: unknown) => ValidationResult;
  reviews: ReviewController;
  /** 当前运行的标识。 */
  runId: () => string;
  /** 这次调用所属的运行是否仍然有效。 */
  isActive: (runId: string) => boolean;
  readPermission: () => ToolPermissionState;
  evidence: (input: { name: string; tool?: ToolDescriptor; args: unknown; runId: string }, signal: AbortSignal) => Promise<ReviewEvidence>;
  grantFull?: () => void;
}

export const DECLINED_REASON = "工具操作被拒绝、失效或取消。不要换一个工具重试。";

export function createToolCallGuard(deps: ToolCallGuardDependencies): ToolCallHandler {
  return async (event) => {
    const tool = deps.tool(event.toolName);
    if (!tool) return { block: true, reason: `没有名为 ${event.toolName} 的工具。` };
    if (!deps.active(event.toolName)) return { block: true, reason: `当前模式不允许使用工具 ${event.toolName}。` };
    const checked = deps.validate(event.toolName, event.input);
    if (!checked.ok) return { block: true, reason: `工具 ${event.toolName} 的参数无效：${checked.reason}` };
    if (checked.normalized !== undefined && checked.normalized !== event.input) event.input = checked.normalized;

    const runId = deps.runId();
    const allowed = await deps.reviews.authorize({
      name: event.toolName,
      tool,
      args: event.input,
      toolCallId: event.toolCallId,
      runId,
      read: deps.readPermission,
      active: () => deps.isActive(runId),
      evidence: deps.evidence,
      grantFull: deps.grantFull,
    });
    if (allowed) return undefined;
    return { block: true, ...(deps.reviews.stopped ? { terminate: true } : {}), reason: DECLINED_REASON };
  };
}
