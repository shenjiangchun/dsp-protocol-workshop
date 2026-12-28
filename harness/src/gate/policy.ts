// 工具门禁的策略部分：哪些调用需要审阅。
// 原则照 Piora：只有已知的结构化操作可以免审；名字或关键字从来不能证明一次调用是安全的。
// 内核只认识 ToolDescriptor 这个结构：工具自己声明效果（只读、改状态、对外不可撤回），
// 以及在参数层面判断“这一次调用确实不产生副作用”的办法（如果有的话）。

export type ToolEffect = "read" | "write" | "external";

export interface ToolDescriptor {
  name: string;
  effect: ToolEffect;
  /**
   * 只读工具可以在这里给出更细的判断：这一次调用的参数是否确实不产生副作用。
   * 例如试跑工具遇到 DDL 时就不是只读的。
   */
  readonlyWhen?: (args: unknown) => boolean;
}

/**
 * strict：除只读外都要人工确认。
 * review：先由审阅模型判断，拿不准、失败或超时再转人工。
 * full：不审。只用于试跑等本来就不产生真实副作用的场景。
 */
export type PermissionMode = "strict" | "review" | "full";

export interface ToolPermissionState {
  mode: PermissionMode;
  /** 每次权限或授权变化时加一：审阅期间用它发现“审的东西已经变了”。 */
  revision: number;
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "strict" || value === "review" || value === "full";
}

/** 这次调用是否需要审阅。不认识的工具一律要审。 */
export function needsApproval(state: ToolPermissionState, tool: ToolDescriptor | undefined, args: unknown): boolean {
  if (state.mode === "full") return false;
  if (!tool) return true;
  if (tool.effect === "read") return tool.readonlyWhen ? !tool.readonlyWhen(args) : false;
  return true;
}
