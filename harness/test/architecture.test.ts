// 架构适应度函数：依赖方向与体量预算写成会失败的测试。
// 守的是技术方案 13.2 节里内核包自己能守的那几条：内核核心不认识 SDK 绑定层与适配器，适配器在依赖方向的最外层，单文件不超过五百行。
// 并入平台仓库后由 dependency-cruiser 按同样的方向规则再守一遍，这里先把违例挡在提交之前。
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";

const SRC = resolve(import.meta.dirname, "..", "src");
const MAX_LINES = 500;
/** 内核核心：命令账本、路由、运行、门禁、恢复链、加载计划与只读投影。 */
const CORE = new Set(["command", "session", "events", "run", "gate", "load", "recovery", "read", "router"]);
/** SDK 绑定层：只有入口文件可以引用它。 */
const SDK_LAYER = "pi";
/** 适配器层：依赖方向的最外层，只有入口文件可以引用它。 */
// 内网对接时只改这一个目录：审计、失败规则、模型网关、MCP 桥接、MySQL 账本存储与账本建表都在这里。
const ADAPTERS = new Set(["platform"]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const areaOf = (file: string): string => {
  const parts = relative(SRC, file).split(sep);
  return parts.length > 1 ? parts[0]! : "(root)";
};

const isEntry = (file: string): boolean => relative(SRC, file) === `index${sep}ts` || relative(SRC, file) === "index.ts";

/** 相对导入解析后的目标文件；只认静态的 from 子句，动态导入在内核里不允许出现。 */
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  assert.equal(/\bimport\s*\(/.test(text), false, `${relative(SRC, file)} 不得使用动态导入，依赖方向要能静态看出来`);
  return [...text.matchAll(/\bfrom\s+"(\.[^"]+)"/g)].map((match) => resolve(dirname(file), match[1]!));
}

const FILES = sources(SRC);
const isAdapter = (file: string): boolean => ADAPTERS.has(areaOf(file));

test("内核包里有源文件可查，且没有越过 src 目录去引用别处", () => {
  assert.ok(FILES.length > 0);
  for (const file of FILES) {
    for (const target of importsOf(file)) {
      assert.equal(target.startsWith(SRC + sep), true, `${relative(SRC, file)} 引用了 src 之外的 ${target}`);
    }
  }
});

test(`单文件不超过 ${MAX_LINES} 行`, () => {
  const oversized = FILES
    .map((file) => ({ file, lines: readFileSync(file, "utf8").split(/\r?\n/).length }))
    .filter((item) => item.lines > MAX_LINES);
  assert.deepEqual(oversized.map((item) => `${relative(SRC, item.file)} ${item.lines} 行`), []);
});

test("内核核心不依赖 SDK 绑定层，也不依赖任何适配器", () => {
  const violations: string[] = [];
  for (const file of FILES) {
    const area = areaOf(file);
    if (!CORE.has(area) && !(area === "(root)" && !isEntry(file))) continue;
    for (const target of importsOf(file)) {
      if (areaOf(target) === SDK_LAYER || isAdapter(target)) violations.push(`${relative(SRC, file)} -> ${relative(SRC, target)}`);
    }
  }
  assert.deepEqual(violations, []);
});

test("SDK 绑定层不依赖适配器", () => {
  const violations: string[] = [];
  for (const file of FILES.filter((item) => areaOf(item) === SDK_LAYER)) {
    for (const target of importsOf(file)) if (isAdapter(target)) violations.push(`${relative(SRC, file)} -> ${relative(SRC, target)}`);
  }
  assert.deepEqual(violations, []);
});

test("适配器在依赖方向的最外层：只有入口文件与适配器彼此可以引用它们", () => {
  const violations: string[] = [];
  for (const file of FILES) {
    if (isAdapter(file) || isEntry(file)) continue;
    for (const target of importsOf(file)) if (isAdapter(target)) violations.push(`${relative(SRC, file)} -> ${relative(SRC, target)}`);
  }
  assert.deepEqual(violations, []);
});

test("入口文件只做转发：除了多行的导出块，每一行都是导出、注释或空行", () => {
  const entry = readFileSync(join(SRC, "index.ts"), "utf8").replace(/^export (?:type )?\{[^}]*\} from "[^"]+";$/gm, "");
  const offenders = entry.split(/\r?\n/).filter((line) => line.trim() && !/^\s*(export\b|\/\/)/.test(line));
  assert.deepEqual(offenders, []);
});
