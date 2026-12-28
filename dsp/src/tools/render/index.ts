// render 工具入口：按 to 分发。
// md、html、txt 交给文本渲染工具（模板 + 模板模块）；csv、jsonl 是表格序列化器；
// 其余目标（xlsx、png、pdf 等）走渲染端口（files.ts）。

import type { Tool, ToolCall, ToolResult } from "../../engine/types.ts";
import { bodyMismatch, fail } from "../expr.ts";
import { serializeTable } from "./csv.ts";
import { renderFilesTool } from "./files.ts";
import { createRenderTextTool, type TextRenderOptions } from "./text.ts";

/** 由本模块直接产出的文本目标，不需要渲染端口。 */
export const TEXT_RENDER_TARGETS: readonly string[] = ["md", "html", "txt", "csv", "jsonl"];
const TEXT_TARGETS: ReadonlySet<string> = new Set(TEXT_RENDER_TARGETS);

export interface RenderToolOptions {
  /** 文本目标的渲染工具。不传时用内置的（模板模块），并带上 textRender 里的装配选项。 */
  renderText?: Tool;
  /** 内置文本渲染工具的装配选项：平台登记的分片、产物下载地址的拼法。 */
  textRender?: TextRenderOptions;
}

export function createRenderTool(options: RenderToolOptions = {}): Tool {
  const renderText = options.renderText ?? createRenderTextTool(options.textRender);
  return {
    name: "render",
    async run(call: ToolCall): Promise<ToolResult> {
      const body = call.node.body;
      if (body.kind !== "render") fail(call, bodyMismatch(body.kind, "render"));
      const target = body.to.trim().toLowerCase();
      if (!TEXT_TARGETS.has(target)) return renderFilesTool.run(call);
      if (target === "csv" || target === "jsonl") return serializeTable(call, target);
      return renderText.run(call);
    },
  };
}
