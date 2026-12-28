/**
 * 产物库的本地目录实现：文件内容按内容哈希存在目录里，元数据（文件名、媒体类型、大小、过期时间）另存一份。
 *
 * - 重启之后文件还在：元数据在磁盘上，句柄就是元数据的文件名。
 * - 重启之后下载链接也还在：谁拿到过哪个文件、到什么时候（links），同样记在磁盘上。
 * - 同样内容的文件只存一份（内容寻址）。
 * - 过期的文件在写入时顺手清理；读取时过期的按不存在处理。
 * - 只做本地盘：多个节点共用时要把目录放在共享存储上（NFS 之类），或者接平台的对象存储。
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DspError } from "../../core/errors.ts";
import type { FileRef } from "../../core/types.ts";
import type { ArtifactStore, DownloadLink } from "../ports.ts";

export interface FileArtifactStoreOptions {
  /** 存放目录，不存在会创建。 */
  dir: string;
  now?: () => number;
}

export interface FileArtifactStore extends ArtifactStore {
  /** 存放目录。 */
  readonly dir: string;
  /** 现在登记着的文件数（含已过期、还没清理的）。 */
  count(): number;
}

interface Meta {
  handle: string;
  name: string;
  media: string;
  size: number;
  /** 内容在 objects 下的文件名（内容哈希）。 */
  object: string;
  /** 毫秒时间戳；过了就按不存在处理。 */
  expiresAt: number;
}

const byteLength = (content: string | Uint8Array): number => (typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength);
const HANDLE = /^[0-9a-f]{32}$/;
/** 每写这么多次清理一次过期文件。 */
const SWEEP_EVERY = 64;

export function createFileArtifactStore(options: FileArtifactStoreOptions): FileArtifactStore {
  const now = options.now ?? ((): number => Date.now());
  const objects = join(options.dir, "objects");
  const meta = join(options.dir, "meta");
  const links = join(options.dir, "links");
  mkdirSync(objects, { recursive: true });
  mkdirSync(meta, { recursive: true });
  mkdirSync(links, { recursive: true });
  let writes = 0;

  const readMeta = (handle: string): Meta | undefined => {
    if (!HANDLE.test(handle)) return undefined;
    try {
      return JSON.parse(readFileSync(join(meta, `${handle}.json`), "utf8")) as Meta;
    } catch {
      return undefined;
    }
  };

  const readJson = <T>(path: string): T | undefined => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return undefined;
    }
  };

  /** 清掉过期的登记，以及不再被任何登记引用的内容。 */
  const sweep = (): void => {
    const at = now();
    const referenced = new Set<string>();
    for (const name of readdirSync(meta)) {
      const item = readMeta(name.replace(/\.json$/, ""));
      if (item === undefined || item.expiresAt <= at) rmSync(join(meta, name), { force: true });
      else referenced.add(item.object);
    }
    for (const name of readdirSync(objects)) if (!referenced.has(name)) rmSync(join(objects, name), { force: true });
    for (const name of readdirSync(links)) {
      const link = readJson<DownloadLink>(join(links, name));
      if (link === undefined || link.expiresAt <= at) rmSync(join(links, name), { force: true });
    }
  };

  return {
    dir: options.dir,
    async put(req) {
      const bytes = typeof req.content === "string" ? Buffer.from(req.content, "utf8") : req.content;
      const object = createHash("sha256").update(bytes).digest("hex");
      const objectPath = join(objects, object);
      try {
        writeFileSync(objectPath, bytes, { flag: "wx" });
      } catch (err) {
        if ((err as { code?: string }).code !== "EEXIST") throw err;
      }
      const item: Meta = { handle: randomBytes(16).toString("hex"), name: req.name, media: req.media, size: byteLength(req.content), object, expiresAt: now() + Math.max(0, req.ttlMs) };
      writeFileSync(join(meta, `${item.handle}.json`), JSON.stringify(item));
      writes += 1;
      if (writes % SWEEP_EVERY === 0) sweep();
      return { handle: item.handle, name: item.name, media: item.media, size: item.size };
    },
    async get(ref) {
      const item = readMeta(ref.handle);
      if (item === undefined || item.expiresAt <= now()) {
        throw new DspError({ code: "NOT_FOUND", message: `产物「${ref.name}」不存在或已过期`, hint: "重新生成文件" });
      }
      return new Uint8Array(readFileSync(join(objects, item.object)));
    },
    count() {
      return readdirSync(meta).length;
    },
    links: {
      async put(link) {
        if (!HANDLE.test(link.handle)) return;
        writeFileSync(join(links, `${link.handle}.json`), JSON.stringify(link));
      },
      async active(at) {
        const out: DownloadLink[] = [];
        for (const name of readdirSync(links)) {
          const link = readJson<DownloadLink>(join(links, name));
          if (link !== undefined && link.expiresAt > at) out.push(link);
        }
        return out;
      },
    },
  };
}
