// 扩展宿主：契约、签名、登记表、按加载计划发现。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { activeToolNames } from "../src/gate/capabilities.ts";
import type { ToolDescriptor } from "../src/gate/policy.ts";
import { ExtensionRegistry, assertNoToolClash, extensionSignature, loadExtensions, verifyExtension } from "../src/load/extensions.ts";
import type { Extension, ExtensionTool, VerifiedExtension } from "../src/load/extensions.ts";
import { createFailureClassifier } from "../src/recovery/classify.ts";

interface DemoTool extends ExtensionTool {
  descriptor: ToolDescriptor;
  run: (args: Record<string, unknown>) => string;
}

const tool = (name: string, effect: ToolDescriptor["effect"], extra: Partial<ToolDescriptor> = {}): DemoTool => ({
  descriptor: { name, effect, ...extra },
  run: () => name,
});

const MCP: Extension<DemoTool> = {
  id: "platform.mcp-bridge",
  version: "1.2.0",
  tools: [tool("term_search", "read"), tool("metric_search", "read")],
  failureRules: [{ kind: "quota_exhausted", test: /\b429\b[\s\S]*quota/i }],
};

const AUDIT: Extension<DemoTool> = {
  id: "platform.audit",
  version: "0.1.0",
  tools: [tool("audit_lookup", "read", { readonlyWhen: (args) => (args as { detail?: string } | null | undefined)?.detail !== "full" })],
};

describe("签名", () => {
  test("对声明算哈希：与键的书写顺序、执行代码无关；声明变了一点就变", () => {
    const base = extensionSignature(MCP);
    assert.match(base, /^sha256:[0-9a-f]{64}$/);
    // 键的书写顺序不同、执行函数不同：同一个签名
    const reordered: Extension<DemoTool> = {
      failureRules: [{ kind: "quota_exhausted", test: /\b429\b[\s\S]*quota/i }],
      version: "1.2.0",
      tools: [tool("term_search", "read"), { ...tool("metric_search", "read"), run: () => "别的实现" }],
      id: "platform.mcp-bridge",
    };
    assert.equal(extensionSignature(reordered), base);
    // 声明变了：多一个工具、效果从只读改成写、版本升了、规则换了匹配式
    assert.notEqual(extensionSignature({ ...MCP, tools: [...(MCP.tools ?? []), tool("publish", "write")] }), base);
    assert.notEqual(extensionSignature({ ...MCP, tools: [tool("term_search", "write"), tool("metric_search", "read")] }), base);
    assert.notEqual(extensionSignature({ ...MCP, version: "1.3.0" }), base);
    assert.notEqual(extensionSignature({ ...MCP, failureRules: [{ kind: "quota_exhausted", test: /exhausted/ }] }), base);
    assert.notEqual(extensionSignature({ ...MCP, tools: [tool("term_search", "read"), tool("metric_search", "read")], failureRules: undefined }), base);
  });

  test("正则的匹配式与标志位进签名；函数匹配式只记“是个函数”", () => {
    const withRegex: Extension = { id: "x.rules", version: "1.0.0", failureRules: [{ kind: "transport", test: /ECONNRESET/g }] };
    assert.notEqual(extensionSignature(withRegex), extensionSignature({ ...withRegex, failureRules: [{ kind: "transport", test: /ECONNRESET/i }] }));
    const withFn: Extension = { id: "x.rules", version: "1.0.0", failureRules: [{ kind: "transport", test: () => true }] };
    assert.equal(extensionSignature(withFn), extensionSignature({ ...withFn, failureRules: [{ kind: "transport", test: () => false }] }));
  });
});

describe("验签：形状合不合契约", () => {
  test("合法的扩展验过：给出签名与工具名", () => {
    const check = verifyExtension<DemoTool>(AUDIT);
    assert.equal(check.ok, true);
    if (!check.ok) return;
    assert.equal(check.value.signature, extensionSignature(AUDIT));
    assert.deepEqual([...check.value.toolNames], ["audit_lookup"]);
    assert.equal(check.value.extension, AUDIT);
  });

  test("不合契约的逐条列出问题，不带执行代码", () => {
    assert.deepEqual(verifyExtension(null), { ok: false, problems: ["扩展不是对象"] });
    assert.deepEqual(verifyExtension("platform.mcp"), { ok: false, problems: ["扩展不是对象"] });
    const bad = verifyExtension({
      id: "Platform.MCP",
      version: "1.2",
      tools: [{ nope: true }, { descriptor: { name: "Bad-Name", effect: "delete" } }, { descriptor: { name: "ok_read", effect: "read", readonlyWhen: "yes" } }, "x"],
      failureRules: [{ kind: "no_such_kind", test: /x/ }, { kind: "auth", test: "not-a-test" }, 42],
    });
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    assert.deepEqual(bad.problems, [
      "标识不合法：Platform.MCP（小写字母开头，只含小写字母、数字、点、连字符，最长 64）",
      "版本不合法：1.2（要写成 主版本.次版本.修订号）",
      "第 1 个工具没有 descriptor",
      "第 2 个工具的名字不合法：Bad-Name（小写字母、数字、下划线，最长 64）",
      "工具 Bad-Name 的效果不合法：delete（read、write、external）",
      "工具 ok_read 的 readonlyWhen 必须是函数",
      "第 4 个工具没有 descriptor",
      "第 1 条失败规则的种类不认识：no_such_kind",
      "第 2 条失败规则的 test 必须是正则或函数",
      "第 3 条失败规则不是对象",
    ]);
    const notArrays = verifyExtension({ id: "a.b", version: "1.0.0", tools: "x", failureRules: 7 });
    assert.deepEqual(notArrays, { ok: false, problems: ["tools 必须是数组", "failureRules 必须是数组"] });
  });

  test("标识与版本的边界", () => {
    const base = { version: "1.0.0" };
    for (const id of ["ab", "a.b", "platform-mcp", "a1.b2-c3"]) assert.equal(verifyExtension({ ...base, id }).ok, true, id);
    for (const id of ["", "A.b", "1ab", "a b", "a/b", "a", "x".repeat(65)]) assert.equal(verifyExtension({ ...base, id }).ok, false, id);
    for (const version of ["0.0.1", "10.20.30"]) assert.equal(verifyExtension({ id: "a.b", version }).ok, true, version);
    for (const version of ["1.0", "1.0.0.0", "v1.0.0", "1.0.0-beta"]) assert.equal(verifyExtension({ id: "a.b", version }).ok, false, version);
  });
});

describe("登记表", () => {
  const verified = (extension: Extension<DemoTool>): VerifiedExtension<DemoTool> => {
    const check = verifyExtension<DemoTool>(extension);
    if (!check.ok) throw new Error(check.problems.join("；"));
    return check.value;
  };

  test("工具并成一张表，按登记顺序、扩展内按声明顺序；能力集看到的与交给 SDK 的是同一张", () => {
    const registry = new ExtensionRegistry<DemoTool>();
    assert.equal(registry.size, 0);
    registry.register(verified(MCP));
    registry.register(verified(AUDIT));
    assert.equal(registry.size, 2);
    assert.deepEqual(registry.tools().map((item) => item.descriptor.name), ["term_search", "metric_search", "audit_lookup"]);
    assert.deepEqual(registry.descriptors(), registry.tools().map((item) => item.descriptor));
    assert.deepEqual(activeToolNames(registry.descriptors(), { mode: "dry_run" }), ["term_search", "metric_search", "audit_lookup"]);
    assert.deepEqual(activeToolNames(registry.descriptors(), { mode: "adhoc", deny: ["metric_search"] }), ["term_search", "audit_lookup"]);
    assert.equal(registry.get("platform.audit")?.signature, extensionSignature(AUDIT));
    assert.equal(registry.get("nope"), undefined);
    assert.deepEqual(registry.list(), [
      { id: "platform.mcp-bridge", version: "1.2.0", signature: extensionSignature(MCP), tools: ["term_search", "metric_search"] },
      { id: "platform.audit", version: "0.1.0", signature: extensionSignature(AUDIT), tools: ["audit_lookup"] },
    ]);
  });

  test("同一个扩展登记两次、两个扩展声明同一个工具名，都在登记时报错，先来的不被盖掉", () => {
    const registry = new ExtensionRegistry<DemoTool>();
    registry.register(verified(MCP));
    assert.throws(() => registry.register(verified(MCP)), /扩展“platform.mcp-bridge”已经登记过/);
    const clash: Extension<DemoTool> = { id: "other.tools", version: "1.0.0", tools: [tool("fresh", "read"), tool("term_search", "read")] };
    assert.throws(() => registry.register(verified(clash)), /工具“term_search”重复：扩展“other.tools”与已登记的“platform.mcp-bridge”都声明了它/);
    assert.equal(registry.size, 1, "登记失败时什么都没变");
    assert.deepEqual(registry.tools().map((item) => item.descriptor.name), ["term_search", "metric_search"]);
  });

  test("直接交给内核的工具不能与登记了的撞车", () => {
    const registry = new ExtensionRegistry<DemoTool>();
    registry.register(verified(MCP));
    assertNoToolClash(registry, [tool("direct", "read")]);
    assert.throws(() => assertNoToolClash(registry, [tool("direct", "read"), tool("metric_search", "write")]), /工具“metric_search”重复：直接交给内核的工具与扩展“platform.mcp-bridge”都声明了它/);
  });

  test("失败规则按登记顺序合并，交给分类器后排在缺省规则之前", () => {
    const registry = new ExtensionRegistry<DemoTool>();
    registry.register(verified(AUDIT));
    registry.register(verified(MCP));
    assert.deepEqual(registry.failureRules(), MCP.failureRules, "audit 没有带规则，只有 mcp-bridge 的那一条");
    const classify = createFailureClassifier(registry.failureRules());
    assert.equal(classify(new Error("HTTP 429 quota exceeded")).kind, "quota_exhausted");
    assert.equal(classify(new Error("ECONNRESET")).kind, "transport", "没被扩展规则接管的走缺省规则");
  });
});

describe("按加载计划发现", () => {
  test("只加载启用的项；验过、签名对得上才登记；停用的只记标识", async () => {
    const registry = new ExtensionRegistry<DemoTool>();
    let loads = 0;
    const result = await loadExtensions<DemoTool>([
      { id: "platform.mcp-bridge", enabled: true, load: () => { loads += 1; return { ...MCP, tools: [...(MCP.tools ?? [])] }; }, signature: extensionSignature(MCP) },
      { id: "platform.audit", enabled: true, load: async () => AUDIT },
      { id: "platform.legacy", enabled: false, load: () => { loads += 1; throw new Error("停用的不该被加载"); } },
    ], registry);
    assert.equal(loads, 1, "停用的不加载");
    assert.deepEqual(result.enabled.map((item) => item.extension.id), ["platform.mcp-bridge", "platform.audit"]);
    assert.deepEqual(result.disabled, ["platform.legacy"]);
    assert.deepEqual(registry.list().map((item) => item.id), ["platform.mcp-bridge", "platform.audit"]);
  });

  test("固定的签名对不上就拒绝，错误里带标识；登记表保持原样", async () => {
    const registry = new ExtensionRegistry<DemoTool>();
    await assert.rejects(
      loadExtensions([
        { id: "platform.mcp-bridge", enabled: true, load: () => ({ ...MCP, tools: [...(MCP.tools ?? []), tool("publish", "write")] }), signature: extensionSignature(MCP) },
        { id: "platform.audit", enabled: true, load: () => AUDIT },
      ], registry),
      (err: unknown) => err instanceof Error && /^扩展“platform.mcp-bridge”的签名变了：加载计划里固定的是 sha256:[0-9a-f]{16}…/.test(err.message),
    );
    assert.equal(registry.size, 0, "先全部验过再登记：出错时不会留下一半");
  });

  test("加载出来的东西不合契约、加载失败、标识重复，都带着标识报错", async () => {
    const registry = new ExtensionRegistry<DemoTool>();
    await assert.rejects(loadExtensions([{ id: "bad.shape", enabled: true, load: () => ({ id: "Bad", version: "1" }) }], registry), /扩展“bad.shape”不合契约：标识不合法：Bad.*；版本不合法：1/);
    await assert.rejects(loadExtensions([{ id: "boom", enabled: true, load: () => { throw new Error("模块找不到"); } }], registry), /加载计划里的“boom”加载失败：模块找不到/);
    await assert.rejects(loadExtensions([{ id: "a.b", enabled: true, load: () => AUDIT }, { id: "a.b", enabled: false, load: () => AUDIT }], registry), /标识重复：“a.b”/);
    assert.equal(registry.size, 0);
  });
});
