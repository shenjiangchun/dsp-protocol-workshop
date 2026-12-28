// 扩展宿主：内核认识的最小扩展契约、签名与登记表。
// 照 Piora 的 extension-config 与平台的扩展注册表（资料 I3）：扩展是接入方给的一个对象，声明自己带来什么（工具、失败规则），
// 经加载计划显式进来——不做目录扫描、不自动发现。加载出来先验签名：形状合不合契约、声明的契约与固定下来的签名对不对得上、
// 工具名有没有撞车；通过了才登记。登记表把各扩展的工具并成一张表：门禁的能力集与交给 SDK 的工具定义看到的必须是同一张。
//
// 签名是对“声明了什么”算的哈希：标识、版本、每个工具的名字与效果、每条失败规则的种类与匹配式。
// 它不含执行代码：改了实现、没改声明，签名不变；声明变了（多了一个有副作用的工具、效果从只读改成写），签名就变，
// 固定了旧签名的加载计划会拒绝它——扩展开启了却变了样，宁可起不来。
import { createHash } from "node:crypto";
import type { ToolDescriptor, ToolEffect } from "../gate/policy.ts";
import { FAILURE_KINDS, type FailureKind, type FailureRule } from "../recovery/classify.ts";
import { resolvePlan } from "./plan.ts";
import type { Planned } from "./plan.ts";

/** 扩展里的一个工具：门禁认识的描述子（名字、效果）；其余（参数模式、执行函数）是接入方自己的东西，宿主不看。 */
export type ExtensionTool = { descriptor: ToolDescriptor };

export interface Extension<T extends ExtensionTool = ExtensionTool> {
  /** 稳定标识：小写字母开头，只含小写字母、数字、点、连字符，最长 64，如 platform.mcp-bridge。 */
  id: string;
  /** 语义版本：主版本.次版本.修订号。 */
  version: string;
  /** 带来的工具。名字在全部已登记的扩展里唯一。 */
  tools?: readonly T[];
  /** 平台自有的失败规则，接在缺省规则之前；扩展之间按登记顺序。 */
  failureRules?: readonly FailureRule[];
}

/** 加载计划里的一项：加载函数之外可以固定签名。 */
export interface PlannedExtension extends Planned<unknown> {
  /** 固定下来的签名（见 extensionSignature）。给了，加载出来的扩展与它不一致就拒绝登记。 */
  signature?: string;
}

export interface VerifiedExtension<T extends ExtensionTool = ExtensionTool> {
  readonly extension: Extension<T>;
  readonly signature: string;
  /** 声明的工具名，按声明顺序。 */
  readonly toolNames: readonly string[];
}

export type ExtensionCheck<T extends ExtensionTool = ExtensionTool> = { ok: true; value: VerifiedExtension<T> } | { ok: false; problems: string[] };

const ID = /^[a-z][a-z0-9.-]{1,63}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;
const EFFECTS: ReadonlySet<string> = new Set<ToolEffect>(["read", "write", "external"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** 规则的匹配式进签名：正则取源文，函数只记“是个函数”。 */
const ruleKey = (rule: FailureRule): string => (rule.test instanceof RegExp ? `/${rule.test.source}/${rule.test.flags}` : "<fn>");

/** 对“声明了什么”算签名：与键的书写顺序、执行代码无关。 */
export function extensionSignature(extension: Extension<ExtensionTool>): string {
  const canonical = JSON.stringify({
    id: extension.id,
    version: extension.version,
    tools: (extension.tools ?? []).map((tool) => ({ name: tool.descriptor.name, effect: tool.descriptor.effect, readonlyWhen: typeof tool.descriptor.readonlyWhen === "function" })),
    failureRules: (extension.failureRules ?? []).map((rule) => ({ kind: rule.kind, test: ruleKey(rule) })),
  });
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/** 验签：形状合不合契约。合则给出登记要的东西，不合则逐条列出问题。 */
export function verifyExtension<T extends ExtensionTool>(value: unknown): ExtensionCheck<T> {
  const problems: string[] = [];
  if (!isRecord(value)) return { ok: false, problems: ["扩展不是对象"] };
  const id = value.id;
  if (typeof id !== "string" || !ID.test(id)) problems.push(`标识不合法：${String(id)}（小写字母开头，只含小写字母、数字、点、连字符，最长 64）`);
  const version = value.version;
  if (typeof version !== "string" || !VERSION.test(version)) problems.push(`版本不合法：${String(version)}（要写成 主版本.次版本.修订号）`);
  const tools = value.tools ?? [];
  if (!Array.isArray(tools)) problems.push("tools 必须是数组");
  else {
    tools.forEach((tool, index) => {
      const descriptor = isRecord(tool) ? tool.descriptor : undefined;
      if (!isRecord(descriptor)) {
        problems.push(`第 ${index + 1} 个工具没有 descriptor`);
        return;
      }
      const name = descriptor.name;
      if (typeof name !== "string" || !TOOL_NAME.test(name)) problems.push(`第 ${index + 1} 个工具的名字不合法：${String(name)}（小写字母、数字、下划线，最长 64）`);
      if (!EFFECTS.has(descriptor.effect as string)) problems.push(`工具 ${String(name)} 的效果不合法：${String(descriptor.effect)}（read、write、external）`);
      if (descriptor.readonlyWhen !== undefined && typeof descriptor.readonlyWhen !== "function") problems.push(`工具 ${String(name)} 的 readonlyWhen 必须是函数`);
    });
  }
  const rules = value.failureRules ?? [];
  if (!Array.isArray(rules)) problems.push("failureRules 必须是数组");
  else {
    rules.forEach((rule, index) => {
      if (!isRecord(rule)) {
        problems.push(`第 ${index + 1} 条失败规则不是对象`);
        return;
      }
      if (!FAILURE_KINDS.includes(rule.kind as FailureKind)) problems.push(`第 ${index + 1} 条失败规则的种类不认识：${String(rule.kind)}`);
      if (!(rule.test instanceof RegExp) && typeof rule.test !== "function") problems.push(`第 ${index + 1} 条失败规则的 test 必须是正则或函数`);
    });
  }
  if (problems.length > 0) return { ok: false, problems };
  const extension = value as unknown as Extension<T>;
  return { ok: true, value: { extension, signature: extensionSignature(extension), toolNames: (extension.tools ?? []).map((tool) => tool.descriptor.name) } };
}

/**
 * 登记表：各扩展验过之后登记进来，工具并成一张表。
 * 同一个扩展登记两次、两个扩展声明同一个工具名，都在登记时报错——不悄悄让后来的盖掉先来的。
 */
export class ExtensionRegistry<T extends ExtensionTool = ExtensionTool> {
  private readonly byId = new Map<string, VerifiedExtension<T>>();
  private readonly owner = new Map<string, string>();

  register(verified: VerifiedExtension<T>): void {
    const { id } = verified.extension;
    if (this.byId.has(id)) throw new Error(`扩展“${id}”已经登记过`);
    const clash = verified.toolNames.find((name) => this.owner.has(name));
    if (clash !== undefined) throw new Error(`工具“${clash}”重复：扩展“${id}”与已登记的“${this.owner.get(clash)}”都声明了它`);
    this.byId.set(id, verified);
    for (const name of verified.toolNames) this.owner.set(name, id);
  }

  get(id: string): VerifiedExtension<T> | undefined {
    return this.byId.get(id);
  }

  /** 全部工具，按登记顺序、每个扩展内按声明顺序。 */
  tools(): T[] {
    return [...this.byId.values()].flatMap((verified) => [...(verified.extension.tools ?? [])]);
  }

  /** 门禁认识的描述子：与 tools() 同一张表、同一个顺序。 */
  descriptors(): ToolDescriptor[] {
    return this.tools().map((tool) => tool.descriptor);
  }

  /** 各扩展的失败规则，按登记顺序、扩展内按声明顺序。交给 createFailureClassifier，排在缺省规则之前。 */
  failureRules(): FailureRule[] {
    return [...this.byId.values()].flatMap((verified) => [...(verified.extension.failureRules ?? [])]);
  }

  /** 清单：标识、版本、签名、工具名。给启动说明与巡检用。 */
  list(): Array<{ id: string; version: string; signature: string; tools: readonly string[] }> {
    return [...this.byId.values()].map((verified) => ({ id: verified.extension.id, version: verified.extension.version, signature: verified.signature, tools: verified.toolNames }));
  }

  get size(): number {
    return this.byId.size;
  }
}

/** 不是本登记表登记的工具（直接给内核的）：名字不能与登记了的撞车。 */
export function assertNoToolClash(registry: ExtensionRegistry<ExtensionTool>, tools: readonly ExtensionTool[]): void {
  for (const tool of tools) {
    const clash = registry.list().find((extension) => extension.tools.includes(tool.descriptor.name));
    if (clash !== undefined) throw new Error(`工具“${tool.descriptor.name}”重复：直接交给内核的工具与扩展“${clash.id}”都声明了它`);
  }
}

/**
 * 按加载计划发现并登记扩展：只加载启用的项；标识重复、加载失败、不合契约、与固定的签名不符，都带着标识报错。
 * 任何一项出错时登记表保持原样（先全部验过再登记），不会留下一半。
 */
export async function loadExtensions<T extends ExtensionTool>(entries: readonly PlannedExtension[], registry: ExtensionRegistry<T>): Promise<{ enabled: VerifiedExtension<T>[]; disabled: string[] }> {
  const plan = await resolvePlan(entries);
  const enabledEntries = entries.filter((entry) => entry.enabled);
  const verified: VerifiedExtension<T>[] = [];
  for (const [index, loaded] of plan.enabled.entries()) {
    const entry = enabledEntries[index];
    const id = entry?.id ?? "?";
    const check = verifyExtension<T>(loaded);
    if (!check.ok) throw new Error(`扩展“${id}”不合契约：${check.problems.join("；")}`);
    if (entry?.signature !== undefined && entry.signature !== check.value.signature) {
      throw new Error(`扩展“${id}”的签名变了：加载计划里固定的是 ${entry.signature.slice(0, 23)}…，加载出来的是 ${check.value.signature.slice(0, 23)}…。确认改动是有意的之后，更新加载计划里的签名`);
    }
    verified.push(check.value);
  }
  for (const item of verified) registry.register(item);
  return { enabled: verified, disabled: plan.disabled };
}
