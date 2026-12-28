/**
 * 网关的小工具：从请求里收集原始入参（GET 取查询串，其余方法取 JSON 请求体，路径参数并入）、路径片段的解码。
 * collectRawInputs 由 gateway/index.ts 再导出给测试与脚本用。
 */
import { DspError } from "../core/errors.ts";
import type { GatewayRequest } from "./types.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** GET 取查询串，其余方法取 JSON 请求体；路径参数并入，重名时以路径为准。 */
export function collectRawInputs(req: GatewayRequest, params: Record<string, string>, method: string): Record<string, unknown> {
  let raw: Record<string, unknown>;
  if (method === "GET") {
    raw = { ...req.query };
  } else if (req.body === undefined || req.body === null) {
    raw = {};
  } else if (isPlainObject(req.body)) {
    raw = { ...req.body };
  } else {
    throw new DspError({ code: "INPUT", message: "请求体必须是 JSON 对象", hint: "入参放在 JSON 对象里，键是入参名" });
  }
  return { ...raw, ...params };
}

/** 路径片段的解码：解不开（坏编码）返回 undefined，调用方当不匹配处理。 */
export function decodePathSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** 规范化：对象的键按字典序，数组保持顺序。用作缓存键的一部分。 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
