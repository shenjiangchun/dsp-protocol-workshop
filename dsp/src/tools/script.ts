// script 工具：把代码交给沙箱端口执行，返回值按 out 声明校验（与 expr 工具同一套规则）。
// 隔离验证通过前沙箱不可用，脚本一律拒绝运行。
// 被截断的表不得进入脚本：from 里有带截断标记的引用时报 TRUNCATED。

import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import { bodyMismatch, fail, isTable, portContext, portError, stepTimeoutMs, validateProducts } from "./expr.ts";

export const scriptTool: Tool = { name: "script", run: runScript };

const NOT_ENABLED = "脚本能力未启用：沙箱隔离验证通过前不能运行";

async function runScript(call: ToolCall): Promise<ToolResult> {
  const body = call.node.body;
  if (body.kind !== "script") fail(call, bodyMismatch(body.kind, "script"));

  const sandbox = call.rt.ports.sandbox;
  if (body.lang !== "javascript") {
    fail(call, {
      code: "TOOL",
      message: `${NOT_ENABLED}（第一版只支持 javascript，不支持 ${body.lang}）`,
      hint: "把 code 的 lang 改成 javascript",
    });
  }
  if (!sandbox || sandbox.isAvailable(body.lang) !== true) {
    fail(call, {
      code: "TOOL",
      message: NOT_ENABLED,
      hint: "等沙箱通过隔离验证并启用后再运行；在此之前把逻辑下推到数据源，或改用表达式与 formula",
    });
  }

  const truncated = truncatedInputs(call);
  if (truncated.length > 0) {
    fail(call, {
      code: "TRUNCATED",
      message: `上游步骤 ${truncated.join("、")} 的结果被截断，不能进入脚本`,
      hint: "被截断的表不能进入脚本；在上游 SQL 里聚合、用 repeat 分批，或去掉上游步骤的 onTruncate=allow",
      detail: { sources: truncated },
    });
  }

  let value: unknown;
  try {
    value = await sandbox.run({
      lang: "javascript",
      code: body.code,
      // 表格产物按行数组给脚本（脚本约定里 items 就是行数组）；其余原样
      args: Object.fromEntries(Object.entries({ ...call.bindings, ...call.inputs }).map(([name, arg]) => [name, isTable(arg) ? arg.rows : arg])),
      timeoutMs: stepTimeoutMs(call),
      memoryMb: body.memoryMb,
      capabilities: body.capabilities,
      context: portContext(call),
    });
  } catch (error) {
    throw portError(call, error, {
      message: "脚本执行失败",
      hint: "检查脚本的入参与返回值；返回对象的键必须与 out 声明一致，内存与时间不能超过步骤声明",
    });
  }
  return { products: validateProducts(call, value) };
}

/** from 里带截断标记的引用。 */
function truncatedInputs(call: ToolCall): string[] {
  return call.node.from.filter((ref) => {
    const resolved = call.resolve(ref);
    return resolved?.truncated === true || call.rt.isTruncated(ref);
  });
}
