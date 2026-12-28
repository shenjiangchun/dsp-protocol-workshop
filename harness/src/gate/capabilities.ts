// 能力集：某一时刻哪些工具对模型可见、可调用。
// 模型看不到的工具它调不到，所以“按模式与租户收窄工具”是门禁的第一道，也是最便宜的一道。
// 名单在这里算出来，由会话包装层交给 SDK 的 setActiveTools。

import type { RunMode } from "../run/scope.ts";
import type { ToolDescriptor, ToolEffect } from "./policy.ts";

/** 每种运行模式允许的工具效果。试跑不产生真实副作用，所以只给只读工具；即席查询不对外发布任何东西。 */
const EFFECTS_BY_MODE: Readonly<Record<RunMode, readonly ToolEffect[]>> = {
  normal: ["read", "write", "external"],
  dry_run: ["read"],
  adhoc: ["read", "write"],
};

export interface CapabilityOptions {
  mode: RunMode;
  /** 租户或角色的允许名单；缺省不限制。 */
  allow?: readonly string[];
  /** 明确禁用的工具，优先于允许名单。 */
  deny?: readonly string[];
}

/** 按运行模式与租户的允许名单选出可用工具，保持登记顺序。 */
export function activeToolNames(tools: readonly ToolDescriptor[], options: CapabilityOptions): string[] {
  const denied = new Set(options.deny ?? []);
  const allowed = options.allow === undefined ? undefined : new Set(options.allow);
  return tools
    .filter((tool) => EFFECTS_BY_MODE[options.mode].includes(tool.effect))
    .filter((tool) => !denied.has(tool.name) && (allowed === undefined || allowed.has(tool.name)))
    .map((tool) => tool.name);
}
