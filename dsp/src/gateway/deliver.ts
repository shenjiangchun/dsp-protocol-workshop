/**
 * 交付：把执行产出的产物按 outputs 的 as 交付出去。
 * - inline：进 JSON 对象（表格输出为行数组）。
 * - content：作为响应体原样返回，带媒体类型。
 * - download：经网关代理下载。产物是文件时直接用它的 FileRef，否则先存进产物库；
 *   产物库里每个文件记下拥有者，之后的下载请求逐次校验。
 */
import { DspError } from "../core/errors.ts";
import type { FileRef, Product } from "../core/types.ts";
import type { ArtifactStore, DownloadLinks } from "../platform/ports.ts";
import type { OutputPlan, Plan } from "../protocol/plan.ts";
import { FILES_PREFIX, JSON_MEDIA } from "./types.ts";

export interface OwnedFile {
  handle: string;
  ownerId: string;
  name: string;
  media: string;
  size: number;
  /** ISO 时间，过了就失效。 */
  expiresAt: string;
}

/**
 * 产物库里文件的拥有者登记。链接绑定用户、短时效，下载时按它校验。
 * 登记平时在内存里；产物库给了保管处（links）时同时写一份，进程启动时再把没过期的装回来，重启之后链接照常有效。
 */
export class FileRegistry {
  private readonly files = new Map<string, OwnedFile>();
  private readonly links?: DownloadLinks;
  /** 启动时把保管处里没过期的登记装回内存表；处理请求之前先等它。 */
  readonly ready: Promise<number>;

  constructor(links?: DownloadLinks, now: Date = new Date()) {
    this.links = links;
    this.ready = this.restore(now);
  }

  /** 登记一个文件的拥有者。同一个句柄再次登记时，拥有者换成最近一次拿到它的调用者。 */
  register(ref: FileRef, ownerId: string, ttlMs: number, now: Date, name: string = ref.name): OwnedFile {
    const expiresAt = now.getTime() + Math.max(0, ttlMs);
    const owned: OwnedFile = {
      handle: ref.handle,
      ownerId,
      name,
      media: ref.media,
      size: ref.size,
      expiresAt: new Date(expiresAt).toISOString(),
    };
    this.files.set(ref.handle, owned);
    // 保管处写失败不影响这一次下载（内存里已经登记上了），只是重启之后这条链接不在
    void this.links?.put({ handle: ref.handle, ownerId, name, media: ref.media, size: ref.size, expiresAt }).catch(() => undefined);
    return owned;
  }

  /** 按句柄找文件。不存在或已过期返回 undefined。 */
  lookup(handle: string, now: Date): OwnedFile | undefined {
    const owned = this.files.get(handle);
    if (owned === undefined) return undefined;
    if (owned.expiresAt <= now.toISOString()) {
      this.files.delete(handle);
      return undefined;
    }
    return owned;
  }

  get size(): number {
    return this.files.size;
  }

  private async restore(now: Date): Promise<number> {
    if (this.links === undefined) return 0;
    try {
      const active = await this.links.active(now.getTime());
      for (const link of active) {
        this.files.set(link.handle, { handle: link.handle, ownerId: link.ownerId, name: link.name, media: link.media, size: link.size, expiresAt: new Date(link.expiresAt).toISOString() });
      }
      return active.length;
    } catch {
      // 保管处读不出来：当没有旧登记，服务照常起来
      return 0;
    }
  }
}

export function isFileRef(value: unknown): value is FileRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Partial<FileRef>;
  return (
    typeof ref.handle === "string" &&
    typeof ref.name === "string" &&
    typeof ref.media === "string" &&
    typeof ref.size === "number"
  );
}

/** RFC 6266 的 Content-Disposition：ASCII 回退名加 UTF-8 编码的原名。 */
export function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const safe = filename.replace(/[\r\n"\\]/g, "_").trim() || "download";
  const ascii = safe.replace(/[^\x20-\x7E]/g, "_") || "download";
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

const EXTENSIONS: ReadonlyArray<[RegExp, string]> = [
  [/^text\/markdown/i, ".md"],
  [/^text\/html/i, ".html"],
  [/^text\/csv/i, ".csv"],
  [/^application\/json/i, ".json"],
  [/^application\/pdf/i, ".pdf"],
  [/^text\/plain/i, ".txt"],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml/i, ".xlsx"],
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml/i, ".docx"],
  [/^application\/vnd\.openxmlformats-officedocument\.presentationml/i, ".pptx"],
  [/^application\/vnd\.apache\.parquet/i, ".parquet"],
  [/^image\/png/i, ".png"],
  [/^image\/svg\+xml/i, ".svg"],
];

function extensionFor(media: string): string {
  return EXTENSIONS.find(([pattern]) => pattern.test(media))?.[1] ?? "";
}

function isTable(value: unknown): value is { rows: unknown[] } {
  return typeof value === "object" && value !== null && Array.isArray((value as { rows?: unknown }).rows);
}

/** inline 输出在 JSON 里的值：表格是行数组，其余原样。 */
export function inlineValue(product: Product): unknown {
  return product.type === "table" && isTable(product.value) ? product.value.rows : product.value;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);

export function resolveProduct(outputs: Record<string, Product>, output: OutputPlan): Product {
  const product = outputs[output.from] ?? outputs[output.name];
  if (product === undefined) {
    throw new DspError({
      code: "SEMANTIC",
      message: `输出「${output.name}」引用的产物「${output.from}」不存在`,
      hint: "检查步骤是否执行、outputs 的 from 是否写对",
      path: `outputs/output[@name='${output.name}']`,
    });
  }
  return product;
}

/** 默认 JSON 里 download 输出与 inline 文件的描述，调用方按 url 再来取文件。 */
export interface FileDescriptor {
  handle: string;
  url: string;
  name: string;
  media: string;
  size: number;
  expiresAt: string;
}

export interface DeliverInput {
  plan: Plan;
  outputs: Record<string, Product>;
  /** 接口上 returns 指定的输出名。 */
  returns?: string;
  artifacts: ArtifactStore;
  files: FileRegistry;
  ownerId: string;
  now: () => Date;
  defaultTtlMs: number;
  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；下载地址带上它，空串不带。 */
  basePath: string;
}

export type Delivered =
  | { kind: "json"; value: unknown }
  | { kind: "content"; body: string | Uint8Array; media: string; filename?: string }
  | { kind: "redirect"; handle: string; location: string; name: string };

function descriptorOf(input: DeliverInput, owned: OwnedFile): FileDescriptor {
  return {
    handle: owned.handle,
    url: `${input.basePath}${FILES_PREFIX}${encodeURIComponent(owned.handle)}`,
    name: owned.name,
    media: owned.media,
    size: owned.size,
    expiresAt: owned.expiresAt,
  };
}

/** 产物是文件就直接用它的引用，否则序列化后存进产物库；然后登记拥有者。 */
async function prepareDownload(input: DeliverInput, output: OutputPlan, product: Product): Promise<OwnedFile> {
  const ttlMs = output.ttlMs ?? input.defaultTtlMs;
  if (product.type === "file" && isFileRef(product.value)) {
    return input.files.register(product.value, input.ownerId, ttlMs, input.now(), output.filename);
  }
  const media = product.type === "text" ? (product.media ?? "text/plain; charset=utf-8") : JSON_MEDIA;
  const name = output.filename ?? `${output.name}${extensionFor(media)}`;
  const ref = await input.artifacts.put({ name, media, content: textOf(inlineValue(product)), ttlMs });
  return input.files.register(ref, input.ownerId, ttlMs, input.now(), name);
}

async function contentReply(input: DeliverInput, output: OutputPlan, product: Product): Promise<Delivered> {
  if (product.type === "file" && isFileRef(product.value)) {
    const body = await input.artifacts.get(product.value);
    return { kind: "content", body, media: product.value.media, filename: output.filename ?? product.value.name };
  }
  const media = product.media ?? (product.type === "json" || product.type === "table" ? JSON_MEDIA : "text/plain; charset=utf-8");
  return { kind: "content", body: textOf(inlineValue(product)), media, filename: output.filename };
}

/** 按 returns 或默认规则交付。 */
export async function deliver(input: DeliverInput): Promise<Delivered> {
  const { plan, outputs } = input;

  if (input.returns !== undefined) {
    const output = plan.outputs.find((candidate) => candidate.name === input.returns);
    if (output === undefined) {
      throw new DspError({
        code: "SEMANTIC",
        message: `接口的 returns 指向的输出「${input.returns}」不存在`,
        hint: "returns 必须是 outputs 里某个输出的 name",
      });
    }
    const product = resolveProduct(outputs, output);
    if (output.as === "download") {
      const owned = await prepareDownload(input, output, product);
      return { kind: "redirect", handle: owned.handle, location: descriptorOf(input, owned).url, name: owned.name };
    }
    if (output.as === "content") return contentReply(input, output, product);
    return { kind: "json", value: inlineValue(product) };
  }

  // 默认响应：全部 inline 输出组成 JSON 对象；download 输出给出取文件的地址；content 输出只在指定 returns 时返回。
  const value: Record<string, unknown> = {};
  for (const output of plan.outputs) {
    if (output.as === "content") continue;
    const product = resolveProduct(outputs, output);
    if (output.as === "download") {
      value[output.name] = descriptorOf(input, await prepareDownload(input, output, product));
    } else if (product.type === "file" && isFileRef(product.value)) {
      const owned = input.files.register(product.value, input.ownerId, output.ttlMs ?? input.defaultTtlMs, input.now());
      value[output.name] = descriptorOf(input, owned);
    } else {
      value[output.name] = inlineValue(product);
    }
  }
  return { kind: "json", value };
}
