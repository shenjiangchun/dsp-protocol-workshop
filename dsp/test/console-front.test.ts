// 页面源码（console/）的约束：单文件行数上限、运行期依赖不出页面目录、类型导入只指向共享的视图类型。
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { frontIndexHtml } from "../src/adapters/console/static.ts";

const FRONT = resolve(import.meta.dirname, "..", "console");

function listFront(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFront(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("页面源码：单个文件不超过 500 行", () => {
  const files = listFront(FRONT);
  assert.ok(files.length >= 8, `页面源码应有多个文件，实际 ${files.length}`);
  const tooLong = files
    .map((file) => ({ file: relative(FRONT, file), lines: readFileSync(file, "utf8").split("\n").length }))
    .filter((item) => item.lines > 501)
    .map((item) => `${item.file}：${item.lines} 行`);
  assert.deepEqual(tooLong, [], tooLong.join("\n"));
});

test("页面源码：运行期依赖留在页面目录里，类型只从共享的视图类型导入", () => {
  const violations: string[] = [];
  for (const file of listFront(FRONT)) {
    const source = readFileSync(file, "utf8");
    for (const m of source.matchAll(/import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/g)) {
      const typeOnly = m[1] !== undefined;
      const spec = m[2] ?? "";
      if (spec.startsWith("node:") || !spec.startsWith(".")) {
        violations.push(`${relative(FRONT, file)}：页面不能依赖 ${spec}`);
        continue;
      }
      const target = resolve(resolve(file, ".."), spec);
      const inside = relative(FRONT, target);
      const inFront = inside !== "" && !inside.startsWith("..");
      if (!inFront) {
        const shared = target.replaceAll(sep, "/").endsWith("/src/adapters/console/types.ts");
        if (!typeOnly || !shared) violations.push(`${relative(FRONT, file)}：${typeOnly ? "类型" : "运行期"}依赖越出了页面目录：${spec}`);
      }
    }
    if (/\beval\s*\(|new\s+Function\s*\(/.test(source)) violations.push(`${relative(FRONT, file)}：页面源码不执行任意代码`);
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("新建页回复后回写服务端草稿（D189）：apply 统一采用 view.draft，纯文字分支也保存快照", () => {
  const source = readFileSync(join(FRONT, "src/views/create.ts"), "utf8");
  const start = source.indexOf("function apply(view: ConverseView)");
  const end = source.indexOf("async function finish()", start);
  assert.ok(start >= 0 && end > start);
  const body = source.slice(start, end);
  assert.match(body, /const body: HTMLElement\[\] = \[\]; draft = view\.draft;/, "apply 开头就回写 view.draft，所有分支（含纯文字）都生效");
  assert.match(body, /\} else \{\s*body\.push\(bubble\(view\.reply\)\);\s*saveSnapshot\(\);/, "纯文字分支保存快照");
  const chat = readFileSync(join(FRONT, "src/views/create-chat.ts"), "utf8");
  assert.match(chat, /pendingView\?: ConverseView/, "没有协议时的澄清/确认卡片也进快照结构");
  assert.match(chat, /hasXml \|\| hasPending/, "快照加载同时接受协议与待处理问题卡片");
});

test("页面入口引用的脚本与样式都存在", () => {
  const html = readFileSync(join(FRONT, "index.html"), "utf8");
  const refs = [...html.matchAll(/(?:src|href)="(\/console\/static\/[^"]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(refs.length >= 2);
  for (const ref of refs) {
    const file = join(FRONT, ref.replace("/console/static/", ""));
    assert.ok(statSync(file).isFile(), `入口引用的 ${ref} 应存在`);
  }
});

test("页面入口：有宿主前缀时静态引用与注入的 __DSP_BASE__ 都带前缀，内网模式换标签", () => {
  const html = readFileSync(join(FRONT, "index.html"), "utf8");
  const plain = frontIndexHtml(html, { basePath: "", mode: "local" });
  assert.ok(plain.includes('href="/console/static/console.css"'));
  assert.ok(plain.includes('<span class="demo-tag">本机演示</span>'));
  const prefixed = frontIndexHtml(html, { basePath: "/dsp", mode: "intranet" });
  assert.ok(prefixed.includes('href="/dsp/console/static/console.css"'));
  assert.ok(prefixed.includes('src="/dsp/console/static/src/main.ts"'));
  assert.ok(prefixed.includes('window.__DSP_BASE__="/dsp"'));
  assert.ok(prefixed.includes('<span class="demo-tag">内网对接</span>'));
  assert.equal(prefixed.includes('href="/console/static/'), false, "不再有根路径静态引用");
});
