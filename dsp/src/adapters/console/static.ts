/**
 * 控制台页面的静态服务：页面源码是 TypeScript，请求时用 Node 的类型擦除即时转成 JavaScript 发给浏览器。
 *
 * 只做开发与演示用：不打包、不缓存到磁盘。页面目录在包根的 console/ 下。
 */
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import type { GatewayResponse } from "../../gateway/types.ts";

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".ts": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** 页面目录：dsp/console。 */
export const FRONT_DIR = resolve(import.meta.dirname, "..", "..", "..", "console");

function text(status: number, type: string, body: string): GatewayResponse {
  return { status, headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }, body };
}

/** 把请求路径安全地落到页面目录里；越界或不是文件返回 undefined。 */
export function resolveStatic(root: string, rel: string): string | undefined {
  const clean = rel.split("?", 1)[0]?.split("#", 1)[0] ?? "";
  if (clean === "" || clean.includes("\0")) return undefined;
  const full = resolve(root, clean);
  const inside = relative(root, full);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside) || inside.split(sep).includes("..")) return undefined;
  return full;
}

/** 读一个页面文件并生成响应。.ts 文件会被擦掉类型。 */
export async function serveFile(root: string, rel: string): Promise<GatewayResponse | undefined> {
  const full = resolveStatic(root, rel);
  if (full === undefined) return undefined;
  const dot = full.lastIndexOf(".");
  const ext = dot < 0 ? "" : full.slice(dot).toLowerCase();
  const type = MIME[ext];
  if (type === undefined) return undefined;
  let source: string;
  try {
    source = await readFile(full, "utf8");
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "EISDIR" ? undefined : text(500, "text/plain; charset=utf-8", `读取页面文件失败：${String(err)}`);
  }
  if (ext !== ".ts") return text(200, type, source);
  try {
    return text(200, type, stripTypeScriptTypes(source, { mode: "strip", sourceUrl: rel }));
  } catch (err: unknown) {
    return text(500, "text/plain; charset=utf-8", `页面脚本转译失败（${rel}）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 页面入口：/console 与 /console/static/… 交给这里，其余返回 undefined。 */
export async function serveFront(path: string): Promise<GatewayResponse | undefined> {
  if (path === "/console" || path === "/console/") return serveFile(FRONT_DIR, "index.html");
  if (path.startsWith("/console/static/")) return serveFile(FRONT_DIR, path.slice("/console/static/".length));
  return undefined;
}
