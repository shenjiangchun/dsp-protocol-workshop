/**
 * 对接层的边界工具：证明“内网对接只改了 src/platform/，没有动协议平台的实现”，以及把本地的新版本同步到内网而不覆盖对接目录。
 *
 *   npm run platform:baseline                重新记录基线：对接目录以外每个文件的内容哈希，加上内网对接目录每个文件的哈希
 *   npm run platform:check                   （内网侧）对接目录以外的文件与基线逐一比对：改了、少了、多了都列出来，有差别时退出码 1
 *   npm run platform:check -- --intranet     （本地侧）内网对接目录 src/platform/intranet/ 与基线比对：本地提交不该碰它
 *   npm run platform:sync -- <目标目录>       把本地版本同步到内网的代码目录，但不覆盖、不删除目标里的 src/platform/intranet/；只打印计划
 *   npm run platform:sync -- <目标目录> --apply   真的复制；复制完在目标目录上跑一遍 platform:check
 *
 * 基线文件 platform-baseline.json 跟代码一起走：本地每次发版重新记录，内网拿到新版本后拿它核对自己有没有越界。
 * 哈希是内容的 SHA-256，与换行符无关（先统一成 LF），Windows 与 Linux 上记录的结果一样。
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const BASELINE_FILE = "platform-baseline.json";
/** 内网对接时唯一允许修改的目录。 */
export const INTRANET_DIR = "src/platform/intranet";
/** 允许修改的范围：整个对接层（intranet/ 之内的文件内网随便改；platform/ 下其余文件只在确有需要时改，改动会体现在基线之外的说明里）。 */
export const PLATFORM_DIR = "src/platform";
/** 不进基线、不同步的目录与文件：依赖、运行产物、评测输出、基线自己。 */
export const EXCLUDED_DIRS = ["node_modules", ".git", "dist", "var", "out"];
export const EXCLUDED_FILES = [BASELINE_FILE, "package-lock.json"];
/**
 * 跑验证脚本时生成的证据：verify/ 下的结果、截图与文本输出。每跑一次都会重写（带耗时与像素），
 * 所以不进基线也不同步——内网重跑验证不该被 `platform:check` 判成改了实现。
 */
export const isEvidence = (rel: string): boolean => rel.startsWith("verify/") && /\.(jsonl|json|png|jpe?g|txt)$/i.test(rel);

export interface Baseline {
  /** 基线格式版本。 */
  format: 1;
  /** 对接目录以外的文件：路径 → sha256:…。 */
  core: Record<string, string>;
  /** 内网对接目录的文件：路径 → sha256:…。 */
  intranet: Record<string, string>;
}

export interface BaselineDiff {
  changed: string[];
  missing: string[];
  added: string[];
}

const normalize = (path: string): string => path.split(sep).join("/");

/**
 * 内容哈希：文本先统一换行符（CRLF → LF）再算 SHA-256，Windows 与 Linux 上检出同一份代码得到同一个哈希；
 * 二进制（含 NUL 或不是合法 UTF-8 的）按原字节算。
 */
export function hashContent(content: string | Uint8Array): string {
  let data: Uint8Array;
  if (typeof content === "string") data = Buffer.from(content.replace(/\r\n/g, "\n"), "utf8");
  else {
    const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    const text = bytes.includes(0) ? undefined : bytes.toString("utf8");
    // 转成字符串再转回来必须一字节不差，才算文本
    data = text !== undefined && Buffer.from(text, "utf8").equals(bytes) ? Buffer.from(text.replace(/\r\n/g, "\n"), "utf8") : bytes;
  }
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/** 列出一个目录下的全部文件（相对路径，正斜杠），跳过排除项。 */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = normalize(relative(root, full));
      if (statSync(full).isDirectory()) {
        if (EXCLUDED_DIRS.includes(name)) continue;
        walk(full);
      } else {
        if (EXCLUDED_FILES.includes(rel) || EXCLUDED_FILES.includes(name) || isEvidence(rel)) continue;
        out.push(rel);
      }
    }
  };
  walk(root);
  return out;
}

const under = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}/`);

/** 现在的基线：对接目录以外 + 内网对接目录。 */
export function currentBaseline(root: string): Baseline {
  const baseline: Baseline = { format: 1, core: {}, intranet: {} };
  for (const rel of listFiles(root)) {
    const hash = hashContent(readFileSync(join(root, rel)));
    if (under(rel, INTRANET_DIR)) baseline.intranet[rel] = hash;
    else if (!under(rel, PLATFORM_DIR)) baseline.core[rel] = hash;
  }
  return baseline;
}

export function writeBaseline(root: string): Baseline {
  const baseline = currentBaseline(root);
  writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify(baseline, null, 1)}\n`);
  return baseline;
}

export function readBaseline(root: string): Baseline | undefined {
  const file = join(root, BASELINE_FILE);
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Baseline>;
  if (parsed.format !== 1 || typeof parsed.core !== "object" || typeof parsed.intranet !== "object") {
    throw new Error(`${BASELINE_FILE} 的格式不对：需要 format 1 与 core、intranet 两张表`);
  }
  return parsed as Baseline;
}

/** 现在的文件与基线上的一张表比对。scope 说的是“哪些路径算这一张表的范围”。 */
export function diffAgainst(root: string, recorded: Record<string, string>, inScope: (path: string) => boolean): BaselineDiff {
  const diff: BaselineDiff = { changed: [], missing: [], added: [] };
  const present = new Set(listFiles(root).filter(inScope));
  for (const [path, hash] of Object.entries(recorded)) {
    if (!present.has(path)) diff.missing.push(path);
    else if (hashContent(readFileSync(join(root, path))) !== hash) diff.changed.push(path);
  }
  for (const path of present) if (!(path in recorded)) diff.added.push(path);
  return diff;
}

const inCore = (path: string): boolean => !under(path, PLATFORM_DIR);
const inIntranet = (path: string): boolean => under(path, INTRANET_DIR);

/** 校验：默认查对接目录以外的全部文件（内网侧用）；--intranet 查内网对接目录（本地侧用）。 */
export function check(root: string, intranetOnly = false): { ok: boolean; lines: string[] } {
  const baseline = readBaseline(root);
  if (baseline === undefined) return { ok: false, lines: [`没有 ${BASELINE_FILE}：先在发版的本地版本上跑 npm run platform:baseline`] };
  const scope = intranetOnly ? "内网对接目录 src/platform/intranet/" : "对接目录以外的全部文件";
  const diff = intranetOnly
    ? diffAgainst(root, baseline.intranet, inIntranet)
    : diffAgainst(root, baseline.core, inCore);
  const lines: string[] = [];
  if (diff.changed.length > 0) lines.push(`改动了 ${diff.changed.length} 个：`, ...diff.changed.map((path) => `  改  ${path}`));
  if (diff.added.length > 0) lines.push(`新增了 ${diff.added.length} 个：`, ...diff.added.map((path) => `  增  ${path}`));
  if (diff.missing.length > 0) lines.push(`缺少 ${diff.missing.length} 个：`, ...diff.missing.map((path) => `  删  ${path}`));
  const ok = diff.changed.length === 0 && diff.added.length === 0 && diff.missing.length === 0;
  lines.unshift(ok
    ? `通过：${scope}与基线一致（${Object.entries(intranetOnly ? baseline.intranet : baseline.core).length} 个文件）。`
    : `不通过：${scope}与基线不一致。`);
  if (!intranetOnly && !ok) {
    lines.push("内网对接只允许改 src/platform/（主要是 src/platform/intranet/）。上面的改动要么挪进对接目录，要么撤回；确需修改协议平台实现的，回到本地版本里改并重新发版。");
  }
  return { ok, lines };
}

export interface SyncPlan {
  /** 要复制的（新增或内容不同）。 */
  copy: string[];
  /** 已经一样的。 */
  unchanged: string[];
  /** 目标里内网自己的对接文件：一个字节都不动。 */
  kept: string[];
  /** 本地新增、目标里还没有的对接桩：不复制，只列出来，由对接的人决定要不要拿过去。 */
  stubs: string[];
  /** 目标里另有、本地没有的文件（内网自己的配置）：不删，只列出来。 */
  extra: string[];
}

/**
 * 同步计划：把 source 的文件复制到 target。唯一不动的是 target 的 src/platform/intranet/（内网自己的版本）——
 * 不覆盖、不删除，本地新增的桩也不自动带过去。target 里有、source 里没有的文件同样不删。
 */
export function planSync(source: string, target: string): SyncPlan {
  const plan: SyncPlan = { copy: [], unchanged: [], kept: [], stubs: [], extra: [] };
  const files = listFiles(source);
  for (const rel of files) {
    if (under(rel, INTRANET_DIR)) {
      (existsSync(join(target, rel)) ? plan.kept : plan.stubs).push(rel);
      continue;
    }
    const to = join(target, rel);
    if (existsSync(to) && hashContent(readFileSync(to)) === hashContent(readFileSync(join(source, rel)))) plan.unchanged.push(rel);
    else plan.copy.push(rel);
  }
  // 内网对接目录里多出来的文件是内网自己的，不算“目标里另有”的
  const own = new Set(files);
  for (const rel of listFiles(target)) if (!own.has(rel) && !under(rel, INTRANET_DIR)) plan.extra.push(rel);
  return plan;
}

export function applySync(source: string, target: string, plan: SyncPlan): void {
  for (const rel of plan.copy) {
    const to = join(target, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(source, rel), to);
  }
}

function main(): number {
  const [command, ...rest] = process.argv.slice(2);
  const root = resolve(import.meta.dirname, "..");
  if (command === "baseline") {
    const baseline = writeBaseline(root);
    console.log(`已记录基线：对接目录以外 ${Object.keys(baseline.core).length} 个文件，内网对接目录 ${Object.keys(baseline.intranet).length} 个文件 → ${BASELINE_FILE}`);
    return 0;
  }
  if (command === "check") {
    const result = check(resolve(rest.find((arg) => !arg.startsWith("--")) ?? root), rest.includes("--intranet"));
    for (const line of result.lines) console.log(line);
    return result.ok ? 0 : 1;
  }
  if (command === "sync") {
    const target = rest.find((arg) => !arg.startsWith("--"));
    if (target === undefined) {
      console.log("用法：npm run platform:sync -- <内网代码目录> [--apply]");
      return 2;
    }
    const to = resolve(target);
    if (!existsSync(join(to, "package.json"))) {
      console.log(`目标目录不像一份代码目录（没有 package.json）：${to}`);
      return 2;
    }
    const plan = planSync(root, to);
    console.log(`同步计划：${root} → ${to}`);
    console.log(`  复制 ${plan.copy.length} 个，未变 ${plan.unchanged.length} 个，保留内网自己的 ${plan.kept.length} 个（${INTRANET_DIR}/，一个字节都不动）`);
    for (const rel of plan.copy) console.log(`  复制  ${rel}`);
    if (plan.stubs.length > 0) {
      console.log(`  本地新增的对接桩 ${plan.stubs.length} 个没有带过去（内网的对接目录不自动改），需要时手动取：`);
      for (const rel of plan.stubs) console.log(`        ${join(root, rel)}`);
    }
    if (plan.extra.length > 0) {
      console.log(`  目标里另有 ${plan.extra.length} 个本地没有的文件（不删，请自行确认是不是内网自己的配置）：`);
      for (const rel of plan.extra) console.log(`        ${rel}`);
    }
    if (!rest.includes("--apply")) {
      console.log("这是计划，没有改任何文件。确认后加 --apply 执行。");
      return 0;
    }
    applySync(root, to, plan);
    console.log("已复制。在目标目录上核对：");
    const result = check(to);
    for (const line of result.lines) console.log(`  ${line}`);
    return result.ok ? 0 : 1;
  }
  console.log("用法：npm run platform:baseline | platform:check [-- --intranet] | platform:sync -- <目标目录> [--apply]");
  return 2;
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) process.exitCode = main();
