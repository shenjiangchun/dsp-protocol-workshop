// protocol 工具：调用另一个协议，把它的输出变成本步骤的产物。
// 调用深度与成环在编译期检查，运行期由引擎的 rt.callProtocol 再防一次，这里只负责传参、挑产物。

import { DspError } from "../core/errors.ts";
import type { Tool, ToolCall, ToolResult } from "../engine/types.ts";
import type { ProductPlan } from "../protocol/plan.ts";
import { bodyMismatch, errorText, fail, isRecord } from "./expr.ts";

export const protocolTool: Tool = { name: "protocol", run: runProtocol };

/** 产物声明。source 是被调协议的输出名，省略表示同名（计划类型里可能还没有这个字段，这里兼容读取）。 */
type ProtocolOut = ProductPlan & { source?: string };

async function runProtocol(call: ToolCall): Promise<ToolResult> {
  const body = call.node.body;
  if (body.kind !== "protocol") fail(call, bodyMismatch(body.kind, "protocol"));

  let rendered: unknown;
  try {
    rendered = body.renderArgs(call.scope);
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `调用参数渲染失败：${errorText(error)}`, hint: "检查 arg 里引用的名字；它们要在本步骤的作用域内" },
      error,
    );
  }
  // 渲染结果不是对象时当作空对象。
  const args = isRecord(rendered) ? rendered : {};

  let outputs: unknown;
  try {
    outputs = await call.rt.callProtocol({ ...body.call, args });
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `调用协议 ${body.call.id} 失败：${errorText(error)}`, hint: "确认被调协议已激活且可用；它的入参要与这里传的一致" },
      error,
    );
  }
  if (!isRecord(outputs)) {
    fail(call, { code: "TOOL", message: "被调协议没有返回产物对象", hint: "检查引擎的 callProtocol 实现：它应返回输出名到取值的对象" });
  }
  return { products: pickProducts(call, outputs) };
}

/** 按 out 声明挑选与改名；没有声明时全部照搬。 */
function pickProducts(call: ToolCall, outputs: Record<string, unknown>): Record<string, unknown> {
  const outs = call.node.outs as ProtocolOut[];
  if (outs.length === 0) return { ...outputs };
  const products: Record<string, unknown> = {};
  for (const out of outs) {
    const source = out.source ?? out.name;
    if (!Object.hasOwn(outputs, source)) {
      fail(call, {
        code: "NOT_FOUND",
        message: `被调协议没有名为 "${source}" 的输出`,
        hint: "out 的 name 与 source 要写被调协议 outputs 里的输出名：name 是本步骤里的名字，source 是对方的输出名",
      });
    }
    products[out.name] = outputs[source];
  }
  return products;
}
