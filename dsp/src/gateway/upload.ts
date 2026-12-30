/**
 * 文件入参的上传：POST /dsp/files。请求体就是文件内容，Content-Type 是媒体类型，?name= 给文件名。
 *
 * 鉴权与下载相同（经入站鉴权端口）。上传的文件存进产物库，句柄登记给上传者：
 * 之后调用接口时把句柄填进文件入参，网关按句柄取回内容交给解析端口；别人拿不到这个句柄的内容。
 */
import { DspError } from "../core/errors.ts";
import type { ArtifactStore, Authenticator } from "../platform/ports.ts";
import type { FileInputOptions, GatewayRequest, GatewayResponse, RunSpec } from "./types.ts";
import { JSON_MEDIA } from "./types.ts";
import type { FileInputContext } from "./inputs.ts";
import type { FileRegistry } from "./deliver.ts";

export const UPLOAD_PATH = "/dsp/files";
/** 默认的上传保留期：调用方上传后通常马上调用。 */
export const DEFAULT_UPLOAD_TTL_MS = 3_600_000;
/** 默认的单文件上限，与请求体上限相同。 */
export const DEFAULT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

export interface UploadInput {
  req: GatewayRequest;
  auth: Authenticator;
  artifacts: ArtifactStore;
  files: FileRegistry;
  options: FileInputOptions;
  now: Date;
}

/** 文件入参校验要用的东西：解析端口、大小上限，以及按句柄取上传的文件（只有上传者与管理员取得到）。 */
export function fileContextOf(options: FileInputOptions | undefined, files: FileRegistry, artifacts: ArtifactStore, spec: RunSpec, now: () => Date): FileInputContext | undefined {
  if (options === undefined) return undefined;
  return {
    parser: options.parser,
    maxBytes: options.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES,
    load: async (handle) => {
      const owned = files.lookup(handle, now());
      if (owned === undefined || (!spec.caller.isAdmin && spec.caller.id !== owned.ownerId)) return undefined;
      const content = await artifacts.get({ handle: owned.handle, name: owned.name, media: owned.media, size: owned.size });
      return { name: owned.name, media: owned.media, content: typeof content === "string" ? new TextEncoder().encode(content) : content };
    },
  };
}

const EXTENSIONS: Readonly<Record<string, string>> = {
  "text/csv": ".csv",
  "text/tab-separated-values": ".tsv",
  "application/json": ".json",
  "text/plain": ".txt",
};

export async function acceptUpload(input: UploadInput): Promise<GatewayResponse> {
  let caller = input.req.authCaller ?? null;
  if (caller === null) {
    try {
      caller = await input.auth.authenticate({ scheme: "sso", headers: input.req.headers, cookies: input.req.cookies });
    } catch (err) {
      throw new DspError({ code: "AUTH", message: "鉴权服务不可用", hint: "稍后重试" }, { cause: err });
    }
  }
  if (caller === null) throw new DspError({ code: "AUTH", message: "未登录或登录已失效", hint: "上传前先完成登录（与调用接口相同的 Cookie 或令牌）" });
  const content = input.req.body;
  if (!(content instanceof Uint8Array)) {
    throw new DspError({ code: "INPUT", message: "上传的请求体就是文件内容，不要包成 JSON", hint: "直接把文件的字节放在请求体里，Content-Type 写文件的媒体类型，例如 text/csv；文件名放在 ?name=" });
  }
  const media = (input.req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
  const accepts = input.options.parser.accepts();
  if (!accepts.includes(media)) {
    throw new DspError({
      code: "INPUT",
      message: `不接受文件类型「${media}」`,
      hint: `Content-Type 写这些之一：${accepts.join("、")}`,
      detail: { accepted: accepts },
    });
  }
  const maxBytes = input.options.maxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  if (content.byteLength > maxBytes) {
    throw new DspError({ code: "LIMIT", message: `文件有 ${content.byteLength} 字节，超过 ${maxBytes} 字节的上限`, hint: "把文件拆成几份分别调用", detail: { bytes: content.byteLength, maxBytes } });
  }
  if (content.byteLength === 0) throw new DspError({ code: "INPUT", message: "上传的文件是空的", hint: "检查文件内容" });
  const nameOf = ((): string => {
    const raw = input.req.query.name;
    const given = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? input.req.headers["x-filename"] ?? "");
    const cleaned = given.replace(/[\r\n/\\]/g, "_").trim();
    return cleaned === "" ? `upload${EXTENSIONS[media] ?? ".bin"}` : cleaned.slice(0, 200);
  })();
  const ttlMs = input.options.ttlMs ?? DEFAULT_UPLOAD_TTL_MS;
  const ref = await input.artifacts.put({ name: nameOf, media, content, ttlMs });
  const owned = input.files.register(ref, caller.id, ttlMs, input.now);
  return {
    status: 201,
    headers: { "Content-Type": JSON_MEDIA, "Cache-Control": "no-store" },
    body: JSON.stringify({ handle: ref.handle, name: ref.name, media: ref.media, size: ref.size, expiresAt: owned.expiresAt }),
  };
}
