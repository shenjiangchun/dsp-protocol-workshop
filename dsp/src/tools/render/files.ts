// render 工具的文件类目标：经渲染端口产出文件，存进产物库，得到 FileRef。
//
// 请求的形态按计划里的声明来定：
//   - 声明了 sheets（xlsx 这类）：每个工作表的 from 解析成行数组，放进 inputs 与 sheets；
//   - 声明了模板（png、svg 这类）：renderTemplate 的结果作为 template，依赖的表格作为行数组放进 inputs；
//   - 两者都没有（pdf、docx 这类）：第一个依赖的文本作为输入（template），其余依赖照样放进 inputs。

import { DspError } from "../../core/errors.ts";
import type { Table } from "../../core/table.ts";
import type { Tool, ToolCall, ToolResult } from "../../engine/types.ts";
import type { RenderOutput, RenderPort, RenderRequest, SheetSpec } from "../../platform/ports.ts";
import type { PlanStep } from "../../protocol/plan.ts";
import { bodyMismatch, errorText, fail, isFileRef, isRecord, isTable, portContext, portError } from "../expr.ts";

export const renderFilesTool: Tool = { name: "render", run: renderFiles };

/** 文件在产物库里的默认保留期：7 天。 */
export const DEFAULT_ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 说不清是什么时的媒体类型。 */
const GENERIC_MEDIA = "application/octet-stream";

type RenderBody = Extract<PlanStep["body"], { kind: "render" }>;

const MEDIA_BY_TARGET: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  parquet: "application/vnd.apache.parquet",
};

async function renderFiles(call: ToolCall): Promise<ToolResult> {
  const { rt } = call;
  const body = call.node.body;
  if (body.kind !== "render") fail(call, bodyMismatch(body.kind, "render"));
  const target = typeof body.to === "string" ? body.to.trim().toLowerCase() : "";

  const port = rt.ports.render;
  const registered = port === undefined ? [] : registeredTargets(port);
  if (port === undefined || !registered.includes(target)) {
    const enabled = registered.length > 0 ? registered.join("、") : "目前没有";
    fail(call, {
      code: "TOOL",
      message: `渲染目标未启用：${target}`,
      hint: `在平台上登记 ${target} 渲染目标，或把 to 改成已启用的目标；已启用的有：${enabled}`,
    });
  }
  const store = rt.ports.artifacts;
  if (!store) {
    fail(call, { code: "TOOL", message: "产物库未启用，无法存放渲染出的文件", hint: "部署时需要接入产物库端口（ports.artifacts）" });
  }

  const request = buildRequest(call, body, target);
  let output: RenderOutput;
  try {
    output = await port.render(request);
  } catch (error) {
    throw portError(call, error, { message: `渲染 ${target} 失败`, hint: "检查模板与渲染选项；渲染较慢时在步骤上延长 timeout" });
  }
  if (output === null || typeof output !== "object") {
    fail(call, { code: "TOOL", message: `渲染端口没有返回 ${target} 的结果`, hint: "检查渲染端口的实现：结果应含 media 与 bytes" });
  }
  const content = output.bytes;
  if (typeof content !== "string" && !(content instanceof Uint8Array)) {
    fail(call, { code: "TOOL", message: `渲染端口返回的 ${target} 内容不是文本也不是字节`, hint: "检查渲染端口的实现：bytes 应是字符串或 Uint8Array" });
  }

  // 媒体类型：out 上声明的优先，其次是渲染端口给的（通用的 octet-stream 不算给过），最后按目标推断。
  const out = fileOut(call.node);
  const fromPort = typeof output.media === "string" && output.media !== "" && output.media !== GENERIC_MEDIA ? output.media : undefined;
  const media = out.media ?? fromPort ?? (MEDIA_BY_TARGET[target] ?? GENERIC_MEDIA);
  let stored: unknown;
  try {
    stored = await store.put({ name: fileName(call.stepId, out.name, target), media, content, ttlMs: DEFAULT_ARTIFACT_TTL_MS });
  } catch (error) {
    throw portError(call, error, { message: "存放渲染结果失败", hint: "确认产物库可用" });
  }
  if (!isFileRef(stored)) {
    fail(call, { code: "TOOL", message: "产物库没有返回文件引用", hint: "检查产物库的实现：put 应返回含 handle、name、media 的引用" });
  }
  return { products: { [out.name]: stored } };
}

/** 渲染端口登记的目标。端口返回的列表不合规时视为没有登记任何目标。 */
function registeredTargets(port: RenderPort): string[] {
  const targets = port.targets();
  return Array.isArray(targets) ? targets : [];
}

/** 文件在产物库里的名字：步骤名.产物名.扩展名；步骤名与产物名相同时只留一段（report.report.xlsx → report.xlsx）。目标是简单名字时用它做扩展名，否则是 bin。 */
export function fileName(stepId: string, outName: string, target: string): string {
  const ext = /^[a-z0-9]{1,10}$/.test(target) ? `.${target}` : ".bin";
  return stepId === outName ? `${outName}${ext}` : `${stepId}.${outName}${ext}`;
}

/** 文件产物的名字与媒体类型：取声明为 file 的 out，没有就取第一个 out，都没有时叫 out。 */
function fileOut(node: PlanStep): { name: string; media: string | undefined } {
  const declared = node.outs.find((out) => out.type === "file") ?? node.outs[0];
  return declared === undefined ? { name: "out", media: undefined } : { name: declared.name, media: declared.media };
}

function buildRequest(call: ToolCall, body: RenderBody, target: string): RenderRequest {
  const inputs: Record<string, unknown> = {};
  const request: RenderRequest = { target, inputs, options: isRecord(body.options) ? { ...body.options } : {}, context: portContext(call) };
  const sheets = Array.isArray(body.sheets) ? body.sheets : [];
  if (sheets.length > 0) {
    request.sheets = sheets.map((sheet) => {
      const table = tableOf(call, sheet.from, `工作表 "${sheet.name}"`);
      inputs[sheet.from] = table.rows;
      const spec: SheetSpec = { name: sheet.name, from: sheet.from };
      const columns = parsePairs(sheet.columns);
      if (columns !== undefined) spec.columns = columns.map(([name, label]) => (label === undefined ? { name } : { name, label }));
      const formats = parsePairs(sheet.formats);
      if (formats !== undefined) spec.formats = Object.fromEntries(formats.map(([name, format]) => [name, format ?? ""]));
      return spec;
    });
    return request;
  }
  // 依赖的产物按引用名放进 inputs：表格给行数组，其余原样。
  const textRefs: string[] = [];
  for (const ref of call.node.from) {
    const value = dependency(call, ref);
    if (value === undefined) continue;
    const plain = isTable(value) ? value.rows : value;
    inputs[ref] = plain;
    if (typeof plain === "string") textRefs.push(ref);
  }
  if (body.renderTemplate !== undefined) {
    request.template = renderTemplate(call, body.renderTemplate);
  } else {
    const first = textRefs[0];
    if (first === undefined) {
      fail(call, {
        code: "TOOL",
        message: `${target} 目标需要一个文本产物作为输入`,
        hint: "给这一步的 from 加上产出文本的步骤（例如先渲染 html 或 md），或给它声明 template",
      });
    }
    request.template = inputs[first] as string;
  }
  return request;
}

function renderTemplate(call: ToolCall, template: unknown): string {
  if (typeof template !== "function") {
    fail(call, { code: "TOOL", message: "模板没有编译成函数", hint: "这是编译计划的问题：render 的 template 应在编译期编译" });
  }
  try {
    return String(template(call.scope));
  } catch (error) {
    if (error instanceof DspError) throw error;
    fail(
      call,
      { code: "TOOL", message: `模板渲染失败：${errorText(error)}`, hint: "检查 template 里引用的名字与助手函数的参数" },
      error,
    );
  }
}

/** 按引用名取依赖的产物：先问 call.resolve，取不到再按名字在 bindings 里找。 */
function dependency(call: ToolCall, ref: string): unknown {
  const resolved = call.resolve(ref);
  if (resolved !== undefined) return resolved.value;
  return call.bindings[ref.slice(ref.lastIndexOf(".") + 1)];
}

function tableOf(call: ToolCall, ref: string, label: string): Table {
  const value = dependency(call, ref);
  if (!isTable(value)) {
    fail(call, {
      code: "TOOL",
      message: `${label} 引用的 "${ref}" 不是表格产物`,
      hint: "sheets 的 from 要指向产出表格的步骤或产物",
    });
  }
  return value;
}

/**
 * 解析“名:值”的逗号列表：columns="region_code:大区,amount:销售额,yoy"、formats="amount:#,##0"。
 * 值里可以含逗号（例如数字格式 #,##0），所以不是见逗号就断：
 * 一个记号如果是“名字”或“名字:值”就开始新的一项，否则接在上一项的值后面。
 * 没有值的项（只有名字）返回 undefined 作为值。整个文本不是以名字开头的，当作没有声明。
 */
function parsePairs(text: string | undefined): Array<[string, string | undefined]> | undefined {
  if (typeof text !== "string" || text.trim() === "") return undefined;
  const pairs: Array<[string, string | undefined]> = [];
  for (const token of text.split(",")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?::(.*))?$/.exec(token.trim());
    const previous = pairs.at(-1);
    if (match === null) {
      // 不是“名字”也不是“名字:值”：接在上一项的值后面。第一项就不是名字，当作没有声明。
      if (previous === undefined) return undefined;
      previous[1] = previous[1] === undefined ? token : `${previous[1]},${token}`;
      continue;
    }
    const value = match[2]?.trim();
    pairs.push([match[1] ?? "", value === undefined || value === "" ? undefined : value]);
  }
  return pairs;
}
