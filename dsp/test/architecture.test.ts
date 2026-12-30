// 架构适应度测试：守住依赖方向、对接层的边界、文件行数上限，以及“不执行任意代码”的底线。
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";

const SRC = resolve(import.meta.dirname, "..", "src");
const PLATFORM = join(SRC, "platform");
const PORTS = join(PLATFORM, "ports.ts");
const SESSION = join(PLATFORM, "session.ts");
const RETRIEVAL = join(PLATFORM, "retrieval.ts");
const SSO = join(PLATFORM, "sso.ts");
const AUTH = join(PLATFORM, "auth.ts");
const PLATFORM_ENTRY = join(PLATFORM, "index.ts");
const INTRANET = join(PLATFORM, "intranet");

/** 可以直接用对接层装配入口（createPlatform 与实现）的文件：命令行入口、本机演示、控制台装配、包的出口。 */
const ASSEMBLY_ENTRIES: ReadonlySet<string> = new Set([
  join(SRC, "adapters", "start.ts"),
  join(SRC, "adapters", "demo.ts"),
  join(SRC, "adapters", "console", "index.ts"),
  join(SRC, "index.ts"),
]);

/** 模块 → 允许依赖的模块。没有列出的就是不允许。 */
const ALLOWED: Record<string, readonly string[]> = {
  core: ["core"],
  xml: ["xml", "core"],
  expr: ["expr", "core"],
  formula: ["formula", "core", "expr"],
  template: ["template", "expr", "core"],
  // <query> 的语法树、校验与转写；不依赖 protocol，protocol 依赖它。
  query: ["query", "core", "expr", "platform"],
  // 协议编译要把文本模板与 SQL 模板编译成函数，所以依赖模板模块；<query> 在这里转写成 SQL 模板。
  protocol: ["protocol", "xml", "expr", "formula", "template", "query", "core", "platform"],
  engine: ["engine", "core", "platform", "protocol", "expr"],
  tools: ["tools", "core", "platform", "protocol", "engine", "expr", "formula", "template"],
  monitor: ["monitor", "core", "platform", "protocol", "engine", "runtime-contract"],
  registry: ["registry", "core", "platform", "protocol", "engine", "runtime-contract"],
  gateway: ["gateway", "core", "platform", "protocol", "engine", "registry", "monitor", "runtime-contract"],
  // 装配层可以依赖一切领域模块与对接层。
  adapters: ["adapters", "core", "xml", "expr", "formula", "template", "protocol", "engine", "tools", "monitor", "registry", "gateway", "platform", "runtime-contract"],
  index: ["index", "core", "xml", "expr", "formula", "template", "protocol", "engine", "tools", "monitor", "registry", "gateway", "platform", "runtime-contract", "adapters"],
  "runtime-contract": ["runtime-contract", "core", "platform", "protocol", "engine"],
  // 对接层实现端口契约，用到领域模块的类型、存储与几个常量；不依赖装配层（adapters）与包出口（index），方向才是单向的。
  platform: ["platform", "core", "protocol", "monitor", "registry", "runtime-contract", "gateway", "tools"],
};

/** 根目录下的单文件模块。 */
const ROOT_FILES: Record<string, string> = { "index.ts": "index", "runtime-contract.ts": "runtime-contract" };

function moduleOf(file: string): string {
  const rel = relative(SRC, file).split(sep).join("/");
  if (!rel.includes("/")) return ROOT_FILES[rel] ?? rel.replace(/\.ts$/, "");
  return rel.split("/")[0] ?? rel;
}

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listSources(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

interface Imported {
  target: string;
  /** 只是 import type（或花括号里每一项都带 type）：编译后不存在，不构成运行期的依赖。 */
  typeOnly: boolean;
}

/** 一条 import 语句：静态导入（含 import type）、动态 import()、不带 from 的副作用导入。 */
const IMPORT = /import\s+(type\s+)?([^;"']*?)\s+from\s+["'](\.[^"']+)["']|import\s*\(\s*["'](\.[^"']+)["']\s*\)|import\s+["'](\.[^"']+)["']/g;

/** 只引入类型的导入：import type { A } from，或 import { type A, type B } from。 */
function typeOnlyImport(explicitType: string | undefined, clause: string): boolean {
  if (explicitType !== undefined) return true;
  const braces = /\{([^}]*)\}/.exec(clause);
  // 有默认导入或整包导入（* as ns）就是值导入
  if (braces === null || clause.replace(braces[0], "").trim() !== "") return false;
  const names = braces[1]?.split(",").map((name) => name.trim()).filter((name) => name !== "") ?? [];
  return names.length > 0 && names.every((name) => name.startsWith("type "));
}

function importsOf(file: string): Imported[] {
  const src = readFileSync(file, "utf8");
  const out: Imported[] = [];
  for (const m of src.matchAll(IMPORT)) {
    const spec = m[3] ?? m[4] ?? m[5] ?? "";
    out.push({ target: resolve(resolve(file, ".."), spec), typeOnly: typeOnlyImport(m[1], m[2] ?? "") });
  }
  return out;
}

const within = (file: string, dir: string): boolean => (file === dir || file.startsWith(dir + sep));

test("依赖方向是单向的", () => {
  const violations: string[] = [];
  for (const file of listSources(SRC)) {
    const from = moduleOf(file);
    const allowed = ALLOWED[from];
    if (!allowed) {
      violations.push(`${relative(SRC, file)}：未登记的模块 ${from}，请在架构测试里登记它允许依赖谁`);
      continue;
    }
    for (const { target } of importsOf(file)) {
      const to = moduleOf(target);
      if (to === from) continue;
      if (!allowed.includes(to)) violations.push(`${relative(SRC, file)} 依赖了 ${to}，不在允许的范围内`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("对接层的边界：协议平台的实现只经端口契约与装配入口使用对接层", () => {
  const violations: string[] = [];
  for (const file of listSources(SRC)) {
    if (within(file, PLATFORM)) continue;
    for (const { target, typeOnly } of importsOf(file)) {
      if (!within(target, PLATFORM)) continue;
      if (target === PORTS) continue;
      if (target === SESSION) continue;
      if (target === RETRIEVAL) continue;
      if (target === SSO) continue;
      if (target === AUTH) continue;
      if (target === PLATFORM_ENTRY && (typeOnly || ASSEMBLY_ENTRIES.has(file))) continue;
      const why = target === PLATFORM_ENTRY
        ? "只有装配入口（start.ts、demo.ts、console/index.ts、index.ts）可以直接用 createPlatform；别处用 import type 或只引用 ports.ts"
        : "别处只许引用 platform/ports.ts、platform/session.ts、platform/retrieval.ts、platform/sso.ts、platform/auth.ts 与 platform/index.ts";
      violations.push(`${relative(SRC, file)} 引用了 ${relative(SRC, target)}：${why}`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("内网对接目录只被对接层的装配入口引用", () => {
  const violations: string[] = [];
  for (const file of listSources(SRC)) {
    if (within(file, INTRANET)) continue;
    for (const { target } of importsOf(file)) {
      if (within(target, INTRANET) && file !== PLATFORM_ENTRY) violations.push(`${relative(SRC, file)} 引用了 ${relative(SRC, target)}`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("环境变量只在对接层与命令行入口里读", () => {
  const violations: string[] = [];
  const entry = join(SRC, "adapters", "start.ts");
  for (const file of listSources(SRC)) {
    if (within(file, PLATFORM) || file === entry) continue;
    if (/\bprocess\.env\b/.test(readFileSync(file, "utf8"))) violations.push(`${relative(SRC, file)}：协议平台的实现不读环境变量，环境差别都落在 src/platform/ 里`);
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

/** 文本的行数：与 wc -l 一致，末尾换行之后的那一行不算。 */
function lineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

test("单个源文件不超过 500 行", () => {
  const tooLong = listSources(SRC)
    .map((file) => ({ file: relative(SRC, file), lines: lineCount(readFileSync(file, "utf8")) }))
    .filter((x) => x.lines > 500)
    .map((x) => `${x.file}：${x.lines} 行`);
  assert.deepEqual(tooLong, [], tooLong.join("\n"));
});

test("领域代码不执行任意代码，不拉起子进程", () => {
  const banned: string[] = [];
  const patterns = [/\beval\s*\(/, /\bnew\s+Function\s*\(/, /from\s+["']node:vm["']/, /from\s+["']node:child_process["']/, /from\s+["']vm["']/, /from\s+["']child_process["']/];
  for (const file of listSources(SRC)) {
    const module = moduleOf(file);
    // 只有开发态的假沙箱可以用 vm；生产适配器走平台沙箱端口。
    if (module === "adapters") continue;
    const src = readFileSync(file, "utf8");
    for (const p of patterns) if (p.test(src)) banned.push(`${relative(SRC, file)}：${p.source}`);
  }
  assert.deepEqual(banned, [], banned.join("\n"));
});
