// 平台工具：给内核认识的 ToolDescriptor 配上参数模式与执行函数，变成 SDK 的工具定义。
// 执行时必须处在一次运行之内：主体、截止时间、执行模式都从运行作用域取，工具拿不到别的上下文。

import { defineTool, type AgentToolResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { ValidationResult } from "../gate/bridge.ts";
import type { ToolDescriptor } from "../gate/policy.ts";
import { errorMessage } from "../recovery/classify.ts";
import { requireRunScope, type RunScope } from "../run/scope.ts";

export interface PlatformTool {
  descriptor: ToolDescriptor;
  label: string;
  description: string;
  /** 参数模式：TypeBox，或任何 JSON Schema 对象。 */
  parameters: ToolDefinition["parameters"];
  /** 参数经过模式校验与矫正之后的执行函数。 */
  execute: (args: Record<string, unknown>, context: { scope: RunScope; signal: AbortSignal | undefined }) => Promise<string | AgentToolResult>;
}

export function toToolDefinitions(tools: readonly PlatformTool[]): ToolDefinition[] {
  return tools.map((tool) =>
    defineTool({
      name: tool.descriptor.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      async execute(_toolCallId, params, signal) {
        // 不在任何运行之内就直接失败：工具只能通过命令账本启动的运行来调用。
        const scope = requireRunScope();
        const result = await tool.execute(params as Record<string, unknown>, { scope, signal });
        // SDK 的工具结果内容是内容块的数组，不是字符串。
        return typeof result === "string" ? { content: [{ type: "text", text: result }], details: {} } : result;
      },
    }) as ToolDefinition,
  );
}

/** 门禁用的参数再校验：用工具自己的参数模式校验并矫正参数，交给 createToolCallGuard 的 validate。 */
export function validateToolInput(tool: PlatformTool, input: unknown): ValidationResult {
  try {
    const normalized = validateToolArguments(
      { name: tool.descriptor.name, description: tool.description, parameters: tool.parameters },
      { type: "toolCall", id: "check", name: tool.descriptor.name, arguments: input as Parameters<typeof validateToolArguments>[1]["arguments"] },
    );
    return { ok: true, normalized };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}
