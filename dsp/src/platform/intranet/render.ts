/**
 * 内网对接 · 文件类渲染（RenderPort）。对接进度：已内置。
 *
 * 内置渲染器（platform/local/render）纯 TypeScript 实现 xlsx、docx、pptx、pdf、parquet、svg、png，
 * 不依赖外部服务，本机与内网默认都用它。平台有自己的文件渲染服务（或渲染农场）时，
 * 把 createIntranetRenderPort 换成对平台的调用，targets 返回平台支持的目标即可——协议与运行期都不感知。
 */
import type { RenderPort } from "../ports.ts";
import { createLocalRenderPort } from "../local/render/port.ts";

export function createIntranetRenderPort(): RenderPort {
  return createLocalRenderPort();
}
