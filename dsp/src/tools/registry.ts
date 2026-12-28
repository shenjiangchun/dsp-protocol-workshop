// 工具登记表：按名字取工具。八个工具在这里装配，render 按 to 分发（见 render/index.ts）。

import type { Tool, ToolLookup } from "../engine/types.ts";
import { exprTool } from "./expr.ts";
import { formulaTool } from "./formula.ts";
import { httpTool } from "./http.ts";
import { llmTool } from "./llm.ts";
import { protocolTool } from "./protocol.ts";
import { createRenderTool, type RenderToolOptions } from "./render/index.ts";
import { scriptTool } from "./script.ts";
import { sqlTool } from "./sql.ts";

/** 装配选项：render 的文本目标怎么配（见 render/index.ts）。 */
export type ToolsOptions = RenderToolOptions;

/** 八个内置工具的名字。 */
export const TOOL_NAMES: readonly string[] = ["sql", "formula", "expr", "protocol", "http", "script", "llm", "render"];

/** 建一张登记表。未登记的名字返回 undefined。 */
export function createTools(options: ToolsOptions = {}): ToolLookup {
  const tools = new Map<string, Tool>([
    ["sql", sqlTool],
    ["formula", formulaTool],
    ["expr", exprTool],
    ["protocol", protocolTool],
    ["http", httpTool],
    ["script", scriptTool],
    ["llm", llmTool],
    ["render", createRenderTool(options)],
  ]);
  return { get: (name) => tools.get(name) };
}
