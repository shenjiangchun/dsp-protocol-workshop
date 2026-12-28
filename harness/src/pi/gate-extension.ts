// 工具门禁接 SDK 的那一层：一个内联扩展，挂在 tool_call 与 tool_execution_end 上。
// 内核的门禁逻辑都在 gate/ 里，这里只做事件形状的适配。它由加载计划显式启用，不靠目录发现。

import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import { createToolCallGuard, type ToolCallGuardDependencies } from "../gate/bridge.ts";

export const TOOL_GATE_EXTENSION_ID = "keel-tool-gate";

export function toolGateExtension(deps: ToolCallGuardDependencies): InlineExtension {
  const factory: ExtensionFactory = (pi) => {
    const guard = createToolCallGuard(deps);
    pi.on("tool_call", (event) => guard({ toolName: event.toolName, toolCallId: event.toolCallId, input: event.input }));
    // 执行完了把审阅记录收尾：执行已经发生，收尾失败不影响工具结果。
    pi.on("tool_execution_end", (event) => deps.reviews.finish(event.toolCallId, event.isError));
  };
  return { name: TOOL_GATE_EXTENSION_ID, hidden: true, factory };
}
