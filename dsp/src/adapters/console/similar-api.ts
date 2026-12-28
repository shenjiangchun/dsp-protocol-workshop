/**
 * 重复识别的接口：给一段协议 XML，返回注册表里和它相似的服务（规则见 registry/similar.ts）。
 *
 *   GET  /console/api/services/similar?xml=…        小段协议放查询串
 *   POST /console/api/services/similar { xml }      页面用这个：协议有几 KB，放进查询串会撞上请求头的长度上限
 *
 * 处理函数写在这个文件里，api.ts 的路由表按需加载它：这个文件除路由表以外的部分另有任务在改。
 * 路由表里这两行要排在 /services/:id 之前，否则 similar 会被当成服务标识。
 */
import { DspError } from "../../core/errors.ts";
import { similarServices } from "./similar.ts";
import type { ConsoleState } from "./state.ts";
import type { SimilarView } from "./types.ts";

/** 路由表传进来的上下文里这个接口用得到的几项；比 api.ts 的 Ctx 少，类型上兼容。 */
interface SimilarCtx {
  state: ConsoleState;
  body: Record<string, unknown>;
  query: Record<string, string | string[]>;
}

export interface SimilarResponse {
  /** 按相似度从高到低；没有相似的时是空数组。 */
  similar: SimilarView[];
}

export async function similar(ctx: SimilarCtx): Promise<SimilarResponse> {
  const xml = typeof ctx.body.xml === "string" ? ctx.body.xml : typeof ctx.query.xml === "string" ? ctx.query.xml : undefined;
  if (xml === undefined || xml.trim() === "") {
    throw new DspError({ code: "INPUT", message: "没有给协议内容", hint: "带上 xml：查询串里给一小段协议，或用 POST 把协议放在请求体的 xml 字段" });
  }
  return { similar: await similarServices(ctx.state, xml) };
}
