// render 工具的文本类目标：md、html、txt。
//
// 模板在协议编译期编译（计划里的 renderTemplate）。计划里带着原始模板文本时，这里按装配选项再编译一次，
// 平台登记的版式分片、产物下载地址的拼法才能生效。
// 产物默认是文本；out 声明为 file 时存进产物库，得到 FileRef。

import { DspError } from "../../core/errors.ts";
import type { FileRef } from "../../core/types.ts";
import type { Tool, ToolCall, ToolResult } from "../../engine/types.ts";
import type { PlanStep } from "../../protocol/plan.ts";
import { compileTemplate, templateIssue, type TemplateFn, type TemplateTarget } from "../../template/index.ts";
import { bodyMismatch, errorText, fail, isFileRef, portError } from "../expr.ts";
import { DEFAULT_ARTIFACT_TTL_MS } from "./files.ts";

/** 文本类目标的装配选项。 */
export interface TextRenderOptions {
  /** 已登记的分片：名字 → 模板文本。默认已有 layout。 */
  partials?: Readonly<Record<string, string>>;
  /** 产物库里文件的访问地址，给模板里的 image 助手用。 */
  fileUrl?: (ref: FileRef) => string;
}

/** 文本目标的媒体类型与扩展名。 */
export const TEXT_MEDIA: Readonly<Record<string, { media: string; extension: string }>> = {
  md: { media: "text/markdown", extension: ".md" },
  html: { media: "text/html", extension: ".html" },
  txt: { media: "text/plain", extension: ".txt" },
  csv: { media: "text/csv", extension: ".csv" },
  jsonl: { media: "application/x-ndjson", extension: ".jsonl" },
};

type RenderBody = Extract<PlanStep["body"], { kind: "render" }>;

/** 文本产物：声明为 file 时存进产物库，否则就是文本本身。 */
export async function textProduct(call: ToolCall, target: string, text: string, name: string, declaredMedia: string | undefined): Promise<ToolResult> {
  const products: Record<string, unknown> = { [name]: text };
  if (call.node.outs[0]?.type !== "file") return { products };
  const store = call.rt.ports.artifacts;
  if (!store) {
    fail(call, { code: "TOOL", message: "产物库未启用，无法把文本存成文件", hint: "把 out 的类型改成 text，或部署时接入产物库端口（ports.artifacts）" });
  }
  const format = TEXT_MEDIA[target] ?? { media: "text/plain", extension: ".txt" };
  let stored: unknown;
  try {
    stored = await store.put({ name: `${call.stepId}.${name}${format.extension}`, media: declaredMedia ?? format.media, content: text, ttlMs: DEFAULT_ARTIFACT_TTL_MS });
  } catch (error) {
    throw portError(call, error, { message: `存放 ${target} 文本失败`, hint: "确认产物库可用" });
  }
  if (!isFileRef(stored)) {
    fail(call, { code: "TOOL", message: "产物库没有返回文件引用", hint: "检查产物库的实现：put 应返回含 handle、name、media 的引用" });
  }
  return { products: { [name]: stored } };
}

/** 建文本渲染工具（md、html、txt）。 */
export function createRenderTextTool(options: TextRenderOptions = {}): Tool {
  // 按计划节点缓存这里编译的模板：同一个步骤多次调用（循环里）只编译一次。
  const cache = new WeakMap<object, TemplateFn>();
  return {
    name: "render",
    async run(call: ToolCall): Promise<ToolResult> {
      const body = call.node.body;
      if (body.kind !== "render") fail(call, bodyMismatch(body.kind, "render"));
      const target = body.to.trim().toLowerCase();
      const render = rendererOf(call, body, target, cache, options);
      let text: unknown;
      try {
        text = render(call.scope);
      } catch (error) {
        if (error instanceof DspError) throw error;
        fail(call, { code: "TOOL", message: `模板渲染失败：${errorText(error)}`, hint: "检查 template 里引用的名字与助手函数的参数" }, error);
      }
      const declared = call.node.outs[0];
      return textProduct(call, target, typeof text === "string" ? text : String(text), declared?.name ?? "out", declared?.media);
    },
  };
}

/** 取模板的渲染函数：优先用计划里编译好的；否则用原始模板文本按装配选项编译。 */
function rendererOf(call: ToolCall, body: RenderBody, target: string, cache: WeakMap<object, TemplateFn>, options: TextRenderOptions): TemplateFn {
  if (typeof body.renderTemplate === "function") {
    const compiled = body.renderTemplate;
    return (scope) => {
      const text = compiled(scope);
      return typeof text === "string" ? text : String(text ?? "");
    };
  }
  if (typeof body.template !== "string") {
    fail(call, {
      code: "TOOL",
      message: `${target} 目标需要模板正文`,
      hint: "在步骤里写 <template>，内容用 {{ 表达式 }} 引用数据，用 {{#each}} 遍历表格",
    });
  }
  let render = cache.get(body);
  if (render === undefined) {
    try {
      render = compileTemplate(body.template, { target: target as TemplateTarget, partials: options.partials, fileUrl: options.fileUrl });
    } catch (error) {
      throw new DspError({ ...templateIssue(error, call.node.path), stepId: call.stepId, hint: "按错误里的行列检查 template" }, { cause: error });
    }
    cache.set(body, render);
  }
  return render;
}
