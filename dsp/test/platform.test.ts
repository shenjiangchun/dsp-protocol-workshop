/**
 * 对接层：装配入口的两种模式、环境变量清单、未对接端口的桩、边界工具（基线、校验、同步）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DspError } from "../src/core/errors.ts";
import { createConsoleState } from "../src/adapters/console/index.ts";
import { createIntranetPlatform } from "../src/platform/intranet/index.ts";
import { notConnected, notConnectedError, pendingLabel } from "../src/platform/intranet/not-connected.ts";
import { createIntranetCache, createIntranetRateLimiter } from "../src/platform/intranet/cache.ts";
import { createIntranetRenderPort } from "../src/platform/intranet/render.ts";
import { createIntranetSandbox } from "../src/platform/intranet/sandbox.ts";
import { createIntranetAuthenticator } from "../src/platform/intranet/auth.ts";
import { createIntranetFileParser } from "../src/platform/intranet/files.ts";
import { createPlatform, platformOptionsFromEnv } from "../src/platform/index.ts";
import type { QueryPort } from "../src/platform/ports.ts";
import { applySync, check, diffAgainst, hashContent, listFiles, planSync, readBaseline, writeBaseline } from "../scripts/platform-boundary.ts";
import { BASELINE_FILE } from "../scripts/platform-boundary.ts";

const URL_ = process.env.DSP_MYSQL_URL;
const caught = async (run: () => Promise<unknown>): Promise<DspError> => {
  try {
    await run();
  } catch (err) {
    assert.ok(err instanceof DspError, `应当是 DspError，收到 ${String(err)}`);
    return err;
  }
  throw new Error("应当抛错却没有");
};

test("环境变量清单：什么都不给时是本机模式，没有库、没有出站、直接对话", () => {
  const cli = platformOptionsFromEnv({});
  assert.equal(cli.platform.mode, "local");
  assert.equal(cli.platform.mysqlUrl, undefined);
  assert.equal(cli.platform.outbound, undefined);
  assert.equal(cli.dialogue, "direct");
  assert.equal(cli.historyDays, undefined);
  assert.deepEqual(Object.keys(cli.platform.modelConfig?.env ?? {}), ["DSP_LLM_BASE_URL", "DSP_LLM_API_KEY", "DSP_LLM_MODEL", "DSP_LLM_PROTOCOL", "DSP_LLM_FALLBACK_MODEL", "DSP_LLM_SECRET_OK", "DSP_LLM_TIMEOUT", "DSP_LLM_CONNECT_TIMEOUT", "DSP_LLM_IDLE_TIMEOUT", "DSP_LLM_CONFIG"]);
  assert.equal(cli.platform.modelConfig?.env?.DSP_LLM_API_KEY, undefined, "没设的变量不带值");
});

test("环境变量清单：各项都认，空串当作没给，出站名单按逗号拆开并去掉空白", () => {
  const cli = platformOptionsFromEnv({
    DSP_PLATFORM: "intranet",
    DSP_MYSQL_URL: " mysql://u@h/db ",
    DSP_ARTIFACT_DIR: "",
    DSP_OUTBOUND: "https://a.example/x/, ,https://b.example/y",
    DSP_DIALOGUE: "kernel",
    DSP_HISTORY_DAYS: "30",
    DSP_LLM_STYLE: "sql",
    DEPLOY_ENV: "uat",
  });
  assert.equal(cli.platform.mode, "intranet");
  assert.equal(cli.platform.mysqlUrl, "mysql://u@h/db");
  assert.equal(cli.platform.artifactDir, undefined);
  assert.deepEqual(cli.platform.outbound, ["https://a.example/x/", "https://b.example/y"]);
  assert.equal(cli.dialogue, "kernel");
  assert.equal(cli.historyDays, 30);
  assert.equal(cli.platform.llmStyle, "sql");
  assert.equal(cli.platform.env?.DEPLOY_ENV, "uat", "部署环境原样带着，表名后缀由 mysql/ddl.ts 读");
});

test("环境变量清单：写错的值直接报错，不悄悄退回默认值", () => {
  assert.throws(() => platformOptionsFromEnv({ DSP_PLATFORM: "prod" }), RangeError, "装配方式");
  assert.throws(() => platformOptionsFromEnv({ DSP_DIALOGUE: "keel" }), RangeError, "对话方式");
  assert.throws(() => platformOptionsFromEnv({ DSP_LLM_STYLE: "hand" }), RangeError, "模型写法");
  for (const bad of ["0", "abc", "-3", "1.5"]) assert.throws(() => platformOptionsFromEnv({ DSP_HISTORY_DAYS: bad }), RangeError, `天数 ${bad}`);
});

test("装配入口（本机模式）：内存存储、没有库也没有模型，工具端口里只有文件解析器", async () => {
  const platform = await createPlatform({});
  try {
    assert.equal(platform.mode, "local");
    assert.deepEqual(platform.storage, { kind: "memory" });
    assert.deepEqual(platform.pending, []);
    assert.equal(platform.outbound, undefined);
    assert.equal(platform.llm, undefined);
    assert.equal(platform.model, undefined);
    assert.equal(platform.kernelStore, undefined, "没接库就没有账本的库");
    assert.ok(platform.tools.files !== undefined, "本机解析器认 CSV、TSV、JSON 与文本");
    assert.equal(platform.tools.query, undefined, "查询与权限是演示数据源的，由控制台叠上去");
    assert.equal(await platform.ports.auth.authenticate({ scheme: "sso", headers: {}, cookies: { dsp_session: "demo-token" } }).then((c) => c?.id), "demo");
  } finally {
    await platform.close();
  }
});

test("装配入口（本机模式）：给了白名单、目录与编译器就装上；接库却没给编译器时说清楚", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-platform-"));
  try {
    const platform = await createPlatform({ outbound: ["http://127.0.0.1:1/demo-api/"], artifactDir: dir });
    try {
      assert.equal(platform.outbound?.size(), 1);
      assert.ok(platform.tools.http !== undefined, "出站请求端口与白名单一起装");
      assert.equal(platform.tools.outbound, platform.outbound, "工具层查的是同一份名单");
      assert.equal(platform.storage.kind, "memory");
    } finally {
      await platform.close();
    }
    if (URL_ !== undefined) {
      const err = await caught(() => createPlatform({ mysqlUrl: URL_ }));
      assert.equal(err.code, "INPUT");
      assert.match(err.message, /编译器/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("装配入口（本机模式）：接了库就有库存储与多节点的定时租约，关掉时断开", { skip: URL_ === undefined }, async () => {
  const platform = await createPlatform({ mysqlUrl: URL_, compile: async () => ({ errors: [] }), env: { DEPLOY_ENV: "dev" } });
  try {
    assert.equal(platform.mode, "local");
    assert.equal(platform.storage.kind, "mysql");
    assert.ok(platform.scheduleLease !== undefined, "多节点时同一次触发只执行一次");
    assert.equal(platform.kernelStore?.url, URL_, "对话经内核时账本放同一个库");
    assert.equal(platform.kernelStore?.suffix, "_dev", "账本的表名跟着部署环境的后缀");
    assert.equal(await platform.scheduleLease?.acquire(`platform-test@${Date.now()}`, "a", 60_000), true);
  } finally {
    await platform.close();
  }
});

test("内网模式没有内存兜底：缺库、缺产物目录、缺编译器都起不来，并说明缺哪一个", async () => {
  const noUrl = await caught(() => createIntranetPlatform({ mode: "intranet" }));
  assert.match(noUrl.message, /协议平台的库/);
  assert.match(noUrl.hint ?? "", /DSP_MYSQL_URL/);
  const noDir = await caught(() => createIntranetPlatform({ mode: "intranet", mysqlUrl: "mysql://u@h/db" }));
  assert.match(noDir.message, /产物目录/);
  const noCompiler = await caught(() => createIntranetPlatform({ mode: "intranet", mysqlUrl: "mysql://u@h/db", artifactDir: "." }));
  assert.match(noCompiler.message, /编译器/);
  // 控制台在内网模式下同样起不来，而不是悄悄退回本机的假实现
  await assert.rejects(createConsoleState({ platform: { mode: "intranet" } }), /协议平台的库/);
});

test("内网模式装配（接库）：演示查询端口不装，没接的端口用到即报未对接，pending 列全", { skip: URL_ === undefined }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsp-platform-intranet-"));
  try {
    const platform = await createPlatform({ mode: "intranet", mysqlUrl: URL_, artifactDir: dir, compile: async () => ({ errors: [] }), env: { DEPLOY_ENV: "dev" } });
    try {
      assert.equal(platform.mode, "intranet");
      assert.equal(platform.storage.kind, "mysql");
      assert.equal(platform.pending.length, 9, "鉴权、查询、数据源目录、语义层、校验环境、环境信息、语义检索、权限、凭据（渲染与沙箱已内置）");
      assert.ok(platform.pending.every((item) => item.includes("src/platform/intranet/")), platform.pending.join("；"));
      const query = platform.tools.query as QueryPort;
      const err = await caught(() => query.query({ datasource: "dw", sql: "SELECT 1", options: { maxRows: 10, timeoutMs: 1000 }, context: { runId: "r", principal: { kind: "owner", ownerId: "alice" }, signal: new AbortController().signal } }));
      assert.equal(err.code, "TOOL");
      assert.match(err.message, /未对接：只读查询/);
      assert.match(err.hint ?? "", /src\/platform\/intranet\/query\.ts/);
      assert.equal(await platform.ports.auth.authenticate({ scheme: "sso", headers: {}, cookies: { sso: "x" } }), null, "鉴权没接上时谁都不认");
      assert.ok(platform.envSource !== undefined, "校验环境由内网给");
      await assert.rejects((platform.envSource as () => Promise<unknown>)(), /未对接：校验环境/);
      await assert.rejects(Promise.resolve(platform.catalog?.(new Date())), /未对接：给模型的环境信息/);
      // 宿主契约（决策 D145）：会话端口装好了（认人交给单点登录鉴权器，登录与登出在平台完成），Cookie 名与前缀按装配选项传下来
      assert.equal(await platform.session.currentUser({ scheme: "sso", headers: {}, cookies: {} }), null, "鉴权没接上时会话同样认不出人");
      assert.equal(platform.session.login, undefined, "内网会话没有页面登录（单点登录）");
      assert.equal(platform.session.logout, undefined);
      assert.equal(platform.sessionCookie, "dsp_session");
      assert.equal(platform.basePath, "");
      assert.equal(platform.trustProxy, false);
      const hosted = await createPlatform({ mode: "intranet", mysqlUrl: URL_, artifactDir: join(dir, "b"), compile: async () => ({ errors: [] }), env: { DEPLOY_ENV: "dev" }, sessionCookie: "hwsso_login", basePath: "/dsp", trustProxy: true });
      try {
        assert.equal(hosted.sessionCookie, "hwsso_login");
        assert.equal(hosted.basePath, "/dsp");
        assert.equal(hosted.trustProxy, true);
      } finally {
        await hosted.close();
      }
    } finally {
      await platform.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("内网桩：临时实现的行为——不缓存、单实例限流、沙箱与渲染走内置实现、文件解析用本机的", async () => {
  const cache = createIntranetCache();
  assert.equal(await cache.get("k"), undefined);
  await cache.set("k", { a: 1 }, 1_000);
  assert.equal(await cache.get<{ a: number }>("k"), undefined, "不缓存：写了也不命中");
  let now = 0;
  const limiter = createIntranetRateLimiter(() => now);
  assert.equal(limiter.hit("k", { count: 1, windowMs: 1_000 }).allowed, true);
  assert.equal(limiter.hit("k", { count: 1, windowMs: 1_000 }).allowed, false);
  now = 1_001;
  assert.equal(limiter.hit("k", { count: 1, windowMs: 1_000 }).allowed, true);
  const sandbox = createIntranetSandbox();
  await (sandbox as { verification?: Promise<boolean> }).verification;
  assert.equal(sandbox.isAvailable("javascript"), true, "脚本沙箱用内置实现（隔离自检已过）");
  const double = (await sandbox.run({ lang: "javascript", code: "export default async function ({ n }) { return n * 2; }", args: { n: 21 }, timeoutMs: 2_000, context: { runId: "r", principal: { kind: "owner", ownerId: "a" }, signal: new AbortController().signal } })) as number;
  assert.equal(double, 42);
  const render = createIntranetRenderPort();
  assert.deepEqual(render.targets(), ["xlsx", "docx", "pptx", "pdf", "parquet", "svg", "png"], "文件类渲染用内置渲染器");
  const empty = { target: "xlsx", inputs: {}, options: {}, context: { runId: "r", principal: { kind: "owner", ownerId: "a" }, signal: new AbortController().signal } } as const;
  await assert.rejects(render.render(empty), /需要 <sheets>/);
  assert.ok(createIntranetFileParser().accepts().includes("text/csv"));
  assert.equal(await createIntranetAuthenticator().authenticate({ scheme: "sso", headers: { authorization: "Bearer x" }, cookies: {} }), null);
});

test("未对接的端口：每个方法都报未对接并指出改哪个文件；被 await 或被序列化时不炸", async () => {
  const spec = { port: "示例端口", file: "example.ts", todo: "接示例服务" } as const;
  const port = notConnected<{ a(): Promise<number> }>(spec);
  const err = await caught(() => port.a());
  assert.equal(err.code, "TOOL");
  assert.match(err.message, /未对接：示例端口的 a/);
  assert.match(err.hint ?? "", /src\/platform\/intranet\/example\.ts/);
  assert.match(err.hint ?? "", /接示例服务/);
  assert.equal(notConnectedError(spec, "b").message, "未对接：示例端口的 b 还没有接到内网服务");
  assert.equal(pendingLabel(spec), "示例端口（src/platform/intranet/example.ts）");
  // 被当成 Promise（await 它）或被 JSON.stringify：不抛错，不产生炸掉的 thenable
  assert.equal(await (port as unknown as Promise<number>).then, undefined);
  assert.equal(JSON.stringify({ port }), '{"port":{}}', "序列化时不抛错");
});

/** 一份临时目录当仓库：写几个文件，返回根目录。 */
function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "dsp-boundary-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const inCore = (path: string): boolean => !path.startsWith("src/platform/");

test("边界工具：基线把对接目录以外与内网对接目录分成两张表，排除依赖、产物、验证时生成的证据与基线自己；哈希与换行符无关", () => {
  const root = makeTree({
    "package.json": "{}",
    "src/core/a.ts": "export const a = 1;\n",
    "src/platform/ports.ts": "export interface P {}\n",
    "src/platform/intranet/auth.ts": "export const auth = 1;\n",
    "node_modules/x/index.js": "x",
    "var/artifacts/1": "y",
    "verify/http-check-extra.ts": "check\n",
    "verify/http-results-extra.jsonl": "{\"at\":\"today\"}\n",
    "verify/shots/walk-v22/01.png": "png",
    [BASELINE_FILE]: "{}",
  });
  try {
    const baseline = writeBaseline(root);
    assert.deepEqual(Object.keys(baseline.core), ["package.json", "src/core/a.ts", "verify/http-check-extra.ts"]);
    assert.deepEqual(Object.keys(baseline.intranet), ["src/platform/intranet/auth.ts"]);
    assert.equal(baseline.core["src/core/a.ts"], hashContent("export const a = 1;\r\n"), "CRLF 与 LF 同一个哈希");
    assert.ok(!listFiles(root).includes("node_modules/x/index.js"));
    // 验证脚本是实现的一部分，要进基线；它跑出来的结果与截图每次都不一样，不进
    assert.ok(!listFiles(root).some((path) => path.startsWith("verify/") && path !== "verify/http-check-extra.ts"));
    assert.deepEqual(readBaseline(root), baseline);
    assert.equal(readBaseline(makeTree({}))?.core, undefined, "没有基线文件时返回 undefined");
    const { ok, lines } = check(root);
    assert.equal(ok, true);
    assert.match(lines[0] ?? "", /通过/);
    // 内网重跑验证脚本：结果文件变了，不算改了实现
    writeFileSync(join(root, "verify/http-results-extra.jsonl"), "{\"at\":\"tomorrow\"}\n");
    writeFileSync(join(root, "verify/shots/walk-v22/02.png"), "png2");
    assert.equal(check(root).ok, true, "重写验证结果之后仍然通过");
    const intranet = check(root, true);
    assert.equal(intranet.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("边界工具：校验列出改了、删了、加了；内网侧只许动对接目录，本地侧只查内网目录", () => {
  const root = makeTree({ "src/core/a.ts": "a\n", "src/platform/intranet/auth.ts": "auth\n", "src/platform/mysql/index.ts": "m\n" });
  try {
    writeBaseline(root);
    writeFileSync(join(root, "src/core/a.ts"), "changed\n");
    writeFileSync(join(root, "src/core/new.ts"), "new\n");
    rmSync(join(root, "src/platform/intranet/auth.ts"));
    writeFileSync(join(root, "src/platform/intranet/query.ts"), "q\n");
    // 对接目录里 platform/ 下、intranet/ 之外的改动不算越界
    writeFileSync(join(root, "src/platform/mysql/index.ts"), "m2\n");
    const core = check(root);
    assert.equal(core.ok, false);
    assert.match(core.lines.join("\n"), /改\s+src\/core\/a\.ts/);
    assert.match(core.lines.join("\n"), /增\s+src\/core\/new\.ts/);
    assert.doesNotMatch(core.lines.join("\n"), /src\/platform\/mysql/);
    assert.match(core.lines.at(-1) ?? "", /只允许改 src\/platform\//);
    const intranet = check(root, true);
    assert.equal(intranet.ok, false);
    assert.match(intranet.lines.join("\n"), /删\s+src\/platform\/intranet\/auth\.ts/);
    assert.match(intranet.lines.join("\n"), /增\s+src\/platform\/intranet\/query\.ts/);
    // 按表直接比对也能用：范围由调用方给
    const diff = diffAgainst(root, { "src/core/a.ts": "sha256:nope" }, inCore);
    assert.deepEqual(diff, { changed: ["src/core/a.ts"], missing: [], added: ["src/core/new.ts"] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("边界工具：同步不覆盖目标里的内网对接目录，本地新增的桩只列出不带过去，目标自己的文件不删", () => {
  const source = makeTree({
    "package.json": '{"v":2}',
    "src/core/a.ts": "a2\n",
    "src/core/same.ts": "same\n",
    "src/platform/intranet/auth.ts": "stub\n",
    "src/platform/intranet/fresh.ts": "new stub\n",
  });
  const target = makeTree({
    "package.json": '{"v":1}',
    "src/core/a.ts": "a1\n",
    "src/core/same.ts": "same\r\n",
    "src/platform/intranet/auth.ts": "内网改过的版本\n",
    "config/intranet.local.json": "{}",
  });
  try {
    const plan = planSync(source, target);
    assert.deepEqual(plan.copy, ["package.json", "src/core/a.ts"]);
    assert.deepEqual(plan.unchanged, ["src/core/same.ts"], "换行符不同也算未变");
    assert.deepEqual(plan.kept, ["src/platform/intranet/auth.ts"]);
    assert.deepEqual(plan.stubs, ["src/platform/intranet/fresh.ts"], "本地新增的桩不自动带过去");
    assert.deepEqual(plan.extra, ["config/intranet.local.json"], "目标里本地没有的文件只列出来，不删");
    applySync(source, target, plan);
    assert.equal(readFileSync(join(target, "package.json"), "utf8"), '{"v":2}');
    assert.equal(readFileSync(join(target, "src/core/a.ts"), "utf8"), "a2\n");
    assert.equal(readFileSync(join(target, "src/platform/intranet/auth.ts"), "utf8"), "内网改过的版本\n", "内网改过的对接文件原样保留");
    assert.equal(readFileSync(join(target, "config/intranet.local.json"), "utf8"), "{}");
    rmSync(target, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
  } catch (err) {
    rmSync(target, { recursive: true, force: true });
    rmSync(source, { recursive: true, force: true });
    throw err;
  }
});
