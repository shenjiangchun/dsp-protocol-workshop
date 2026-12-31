/**
 * 离线规则版智能体：没接模型网关时的替身。听懂固定说法 → 改模板槽位 → 渲染协议 → 真编译器编译 → 给出改动对比。
 *
 * 页面拿到的与接了模型网关时是同一种东西：一段协议 XML、一份改动清单、一份编译诊断。
 */
import type { Actor } from "../../../registry/types.ts";
import { compare } from "../../../registry/compat.ts";
import { secondPersonReasons } from "../../../registry/gate.ts";
import { allSteps, refHead } from "../../../protocol/graph.ts";
import type { ProtocolDoc } from "../../../protocol/model.ts";
import { latestOf } from "../services.ts";
import { similarServices } from "../similar.ts";
import type { ConsoleState } from "../state.ts";
import type { ProgressEvent } from "./model/generate.ts";
import type { Principal } from "../../../core/types.ts";
import type { ConverseView, Draft, FinishView, Mods, PreviewView, TemplateId } from "../types.ts";
import type { ConsoleAgent } from "../state.ts";
import { issueView, loadXml, previewOf } from "../views.ts";
import { diffXml } from "./diff.ts";
import { detectTemplate, parseMessage } from "./parse.ts";
import { esc, TEMPLATES } from "./templates.ts";
import type { Template } from "./templates.ts";

const DISCLAIMER = "说明：我是离线规则版智能体，没有接模型网关，只认四个演示模板与固定说法；接上模型后这里的对话与协议生成的过程不变。";

const EXAMPLES = ["各大区近 12 个月的销售汇总和目标达成率", "做一个客户销售排行，默认取前 10 名", "客户活动汇总，统计最近 90 天", "客户联系明细，可以按关键字搜"];

/** 接着说的建议：按模板与当前槽位挑四条还没用上的说法。 */
function suggestions(template: TemplateId, mods: Mods): string[] {
  const out: string[] = [];
  const push = (text: string, used: boolean): void => {
    if (!used && out.length < 4 && !out.includes(text)) out.push(text);
  };
  if (template === "regionSummary") {
    push("默认看近 6 个月", mods.monthsDefault === 6);
    push("加 5 分钟缓存", mods.cache !== undefined);
    push("同时暴露成 MCP", mods.mcp === true);
    push("不要 MCP", mods.mcp === false);
    push("每天早上八点定时生成", mods.schedule !== undefined);
    push("接口路径改成 /v1/sales/region-summary-v2", mods.apiPath !== undefined);
    push("月数范围 2 到 12", mods.monthsRange !== undefined);
    push("不要目标达成率", mods.attainment === false);
  } else if (template === "customerRank") {
    push("取前 20 名", mods.topN === 20);
    push("按订单数降序", mods.sort?.field === "order_cnt");
    push("去掉大区入参", mods.region === false);
    push("限流 30/min", mods.rate !== undefined);
    push("默认看近 6 个月", mods.monthsDefault === 6);
    push("加 10 分钟缓存", mods.cache !== undefined);
  } else if (template === "crmActivity") {
    push("最近 30 天", mods.daysDefault === 30);
    push("每周一早上九点定时生成", mods.schedule !== undefined);
    push("按活动次数升序", mods.sort?.field === "activity_cnt");
    push("去掉客户入参", mods.customer === false);
    push("加 5 分钟缓存", mods.cache !== undefined);
  } else {
    push("不要关键字", mods.keyword === false);
    push("可以按关键字搜", mods.keyword === true);
  }
  return out;
}

interface Target {
  id: string;
  name: string;
  version: number;
  /** 最新版本的 XML，用来做改动对比。 */
  xml?: string;
}

/** 这个模板现在对应的服务：已有就是升级，没有就是新建。 */
async function targetOf(state: ConsoleState, template: Template): Promise<Target | undefined> {
  const service = await state.runtime.registry.get(template.serviceId);
  if (service === undefined) return undefined;
  const versions = await state.runtime.registry.listVersions(service.id);
  const latest = latestOf(versions);
  return { id: service.id, name: service.name, version: latest?.version ?? 0, xml: latest?.xml };
}

/** 升级时沿用已有的验收用例：新草稿自己没有 tests 段就把现有版本的整段带过来。 */
export function carryTests(previous: string | undefined, xml: string): string {
  if (previous === undefined || /<tests>[\s\S]*<\/tests>/.test(xml)) return xml;
  const block = /  <tests>[\s\S]*?<\/tests>/.exec(previous)?.[0];
  if (block === undefined) return xml;
  return xml.replace(/(\n?<\/protocol>\s*$)/, `\n\n${block}$1`);
}

/** 现有版本的用例里，在新版本下跑不了的那几条：引用的步骤或入参没有了。 */
export interface StaleTest {
  name: string;
  /** 没了的是步骤还是入参。 */
  kind: "step" | "input";
  /** 缺的那个名字。 */
  missing: string;
}

export function staleTests(previous: string | undefined, xml: string): StaleTest[] {
  const old = previous === undefined ? undefined : loadXml(previous).doc;
  const doc = loadXml(xml).doc;
  if (old === undefined || doc === undefined) return [];
  const steps = new Set(allSteps(doc).map((step) => step.id));
  const inputs = new Set(doc.inputs.map((param) => param.name));
  const out: StaleTest[] = [];
  for (const test of old.tests) {
    for (const expect of test.expects) {
      const head = refHead(expect.from);
      if (!steps.has(head)) out.push({ name: test.name, kind: "step", missing: head });
    }
    for (const param of test.with) if (!inputs.has(param.name)) out.push({ name: test.name, kind: "input", missing: param.name });
  }
  return out;
}

/** 一轮对话：听懂的说法改槽位，渲染协议并编译，给出改动对比。离线规则版没有模型，进度事件用不上（参数保留，签名与模型版一致）。 */
export async function converse(state: ConsoleState, message: string, draft: Draft, _onProgress?: (event: ProgressEvent) => void, _principal?: Principal, _signal?: AbortSignal): Promise<ConverseView> {
  const text = message.trim();
  const services = (await state.runtime.registry.listServices()).map((service) => ({ id: service.id, name: service.name }));
  const first = draft.template === undefined && draft.serviceId === undefined;
  const parsed = parseMessage(text, { template: draft.template, target: draft.serviceId }, services);
  const view: ConverseView = { reply: "", draft, understood: parsed.understood, missed: parsed.missed, suggestions: [] };
  const editable = services.filter((service) => state.templates.has(service.id)).map((service) => `「${service.name}」`).join("、");

  const targetId = parsed.target ?? draft.serviceId;
  let template: Template | undefined;
  let target: Target | undefined;
  let mods: Mods;

  if (targetId !== undefined) {
    // 点名修改已有服务：只能改由模板生成的
    template = state.templates.get(targetId);
    const service = services.find((entry) => entry.id === targetId);
    if (template === undefined) {
      view.reply = `「${service?.name ?? targetId}」不是从模板生成的，我改不了它。可以改的服务：${editable}。`;
      view.suggestions = [...state.templates.keys()].map((id) => `修改${services.find((entry) => entry.id === id)?.name ?? id}：加 5 分钟缓存`);
      return view;
    }
    target = await targetOf(state, template);
    mods = { ...template.base, ...(state.seedMods.get(targetId) ?? {}), ...(draft.serviceId === targetId ? draft.mods : {}), ...parsed.mods };
    view.mode = "upgrade";
  } else {
    const picked = parsed.template ?? draft.template;
    template = picked === undefined ? undefined : TEMPLATES[picked];
    if (template === undefined || (first && parsed.understood.length === 0 && detectTemplate(text) === undefined)) {
      // 第一句就没听懂：说清楚能做什么，给出示例
      const greeting = /^(你好|您好|hi|hello|在吗|help|帮助)/iu.test(text);
      view.reply = greeting
        ? `你好。我现在是离线规则版替身，能做四类演示服务：各大区销售汇总、客户销售排行、客户活动汇总、客户联系明细。点下面的示例开始，或直接用一句话描述。`
        : `我还没听懂要做什么。离线规则版只认四类：各大区销售汇总、客户销售排行、客户活动汇总、客户联系明细。点下面的示例开始。`;
      view.suggestions = [...EXAMPLES, ...services.filter((service) => state.templates.has(service.id)).map((service) => `修改${service.name}：加 5 分钟缓存`)].slice(0, 6);
      return view;
    }
    target = await targetOf(state, template);
    mods = { ...template.base, ...(target === undefined ? {} : state.seedMods.get(target.id) ?? {}), ...(draft.template === template.id ? draft.mods : {}), ...parsed.mods };
    view.mode = target === undefined ? "create" : "upgrade";
  }

  const xml = target === undefined ? template.render(mods) : carryTests(target.xml, template.render(mods));
  const compiled = await state.compiler.compile(xml);
  const preview: PreviewView = previewOf(xml, { errors: compiled.errors ?? [], warnings: compiled.warnings ?? [], facts: compiled.plan?.facts });
  view.draft = { template: template.id, mods };
  if (target !== undefined) view.draft.serviceId = target.id;
  view.xml = xml;
  view.preview = preview;
  view.spec = template.describe(mods);
  view.suggestions = suggestions(template.id, mods);
  if (target !== undefined) {
    view.changes = diffXml(target.xml, xml);
    view.baseVersion = target.version;
  } else {
    view.changes = [];
  }

  const lines: string[] = [];
  if (view.mode === "create") {
    lines.push(`好的，我来做「${mods.name ?? template.name}」。协议草稿已经生成，先调试，满意后再完成：`);
    lines.push(template.describe(mods).map((line) => `· ${line.k}：${line.v}`).join("\n"));
  } else if (parsed.understood.length === 0) {
    lines.push(`好的，接着改「${target?.name ?? template.name}」：这一轮我没有认出要改什么。直接说改哪里，例如：默认看近 6 个月、加 5 分钟缓存、接口路径改成 /v1/…。`);
  } else {
    lines.push(`好的，在「${target?.name ?? template.name}」当前版本（v${target?.version ?? 1}）的基础上改了 ${parsed.understood.length} 处：`);
    lines.push(parsed.understood.map((said) => `· ${said}`).join("\n"));
  }
  if (parsed.missed.length > 0) lines.push(`有 ${parsed.missed.length} 处我没看懂，先没有动：${parsed.missed.map((missed) => `「${missed}」`).join("")}。换个说法，或点下面的建议。`);
  if (preview.issues.length > 0) lines.push(`编译器报了 ${preview.issues.length} 处问题，先别完成：${preview.issues.slice(0, 3).map((issue) => issue.message).join("；")}。`);
  if (first) lines.push(DISCLAIMER);
  view.reply = lines.join("\n\n");
  return view;
}

/** 离线规则版智能体：没接模型网关时的替身，与模型版是同一个接口。 */
export function createOfflineAgent(): ConsoleAgent {
  return {
    info: {
      kind: "offline",
      label: "离线规则版 · 未接模型网关",
      description: "没有接模型网关，只认四类演示服务（各大区销售汇总、客户销售排行、客户活动汇总、客户联系明细）与固定说法。",
    },
    converse,
  };
}

// ───────────── 调试固化与完成 ─────────────

export interface FixedCase {
  /** 用例名；不给时按 fixed-N 编号。 */
  name?: string;
  /** 这次调试用的入参。 */
  inputs: Record<string, unknown>;
  label: string;
  /** 行数与字段的断言只对表格产物有意义；产物是文件、文本时不给，用例只要求运行成功、产物存在。 */
  rowsMin?: number;
  rowsMax?: number;
  field?: string;
  equals?: string;
  /** 关键值断言（决策 D171）：单行表格把全部列取值固化下来，公式改了数值就变，用例必失败。 */
  values?: Array<{ field: string; equals: string }>;
}

const lastStepId = (doc: ProtocolDoc | undefined): string => (doc === undefined ? "summary" : (allSteps(doc).at(-1)?.id ?? "summary"));

/** 调试固化用例的名字。每个版本只有一条：升级时替换上一版带来的那条。 */
export const DEBUG_CASE = "debug-run";

/** 用例入参的文本形式：文件入参（调试表单给 { name, media, base64 }）固化成 data URL，其余按 String 写。 */
function paramText(value: unknown): string {
  if (typeof value === "object" && value !== null && typeof (value as { base64?: unknown }).base64 === "string") {
    const file = value as { media?: string; base64: string };
    return `data:${file.media ?? "application/octet-stream"};base64,${file.base64}`;
  }
  return String(value);
}

/** 把一次调试运行固化成验收用例，追加到 tests 段（没有就建一段）；name 只能是标识符。 */
export function fixTestCase(xml: string, fixed: FixedCase, name: string = DEBUG_CASE): string {
  const doc = loadXml(xml).doc;
  const from = doc?.outputs[0]?.from ?? lastStepId(doc);
  const params = Object.entries(fixed.inputs)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([key, value]) => `        <param name="${esc(key)}">${esc(paramText(value))}</param>`)
    .join("\n");
  // 不给行数就不断言行数：产物不是表格时断言行数，这条用例在激活时会失败
  const expects: string[] = [fixed.rowsMin === undefined && fixed.rowsMax === undefined
    ? `      <expect from="${esc(from)}"/>`
    : `      <expect from="${esc(from)}" rowsMin="${fixed.rowsMin ?? 1}"${fixed.rowsMax === undefined ? "" : ` rowsMax="${fixed.rowsMax}"`}/>`];
  if (fixed.field !== undefined && fixed.equals !== undefined) expects.push(`      <expect from="${esc(from)}" field="${esc(fixed.field)}" equals="${esc(fixed.equals)}"/>`);
  for (const value of fixed.values ?? []) expects.push(`      <expect from="${esc(from)}" field="${esc(value.field)}" equals="${esc(value.equals)}"/>`);
  const body = [`    <case name="${esc(name)}" label="${esc(fixed.label)}">`];
  if (params !== "") body.push("      <with>", params, "      </with>");
  body.push(...expects, "    </case>");
  const block = body.join("\n");
  const sameName = new RegExp(`\\n[ \\t]*<case name="${name}"[^>]*>[\\s\\S]*?</case>(?=\\n)`);
  if (/<tests>[\s\S]*<\/tests>/.test(xml)) return xml.replace(sameName, "").replace(/(\n\s*<\/tests>)/, `\n${block}$1`);
  return xml.replace(/(\n?<\/protocol>\s*$)/, `\n\n  <tests>\n${block}\n  </tests>$1`);
}

export interface FinishInput {
  xml: string;
  /** 这次调试通过后要固化的用例；不给就不动 tests 段。 */
  fixed?: FixedCase;
  /** 版本说明。 */
  note?: string;
  /** 这次生成用的槽位；给出时记为该服务的当前槽位，下次升级在它的基础上改。 */
  mods?: Mods;
}

/** 完成：保存成新版本（或新建服务），告诉页面下一步。新建时顺带告诉页面注册表里有没有相似的服务。 */
export async function finish(state: ConsoleState, actor: Actor, input: FinishInput): Promise<FinishView> {
  const id = loadXml(input.xml).doc?.id;
  const before = id === undefined ? undefined : await state.runtime.registry.get(id);
  // 重复识别要在保存之前算：保存之后它自己就在注册表里了
  const similar = before === undefined ? await similarServices(state, input.xml, { excludeId: id }) : [];
  const xml = input.fixed === undefined ? input.xml : fixTestCase(input.xml, input.fixed);
  const saved = await state.runtime.save({ xml, actor });
  const service = await state.runtime.registry.get(saved.serviceId);
  const record = await state.runtime.registry.getVersion(saved.serviceId, saved.version);
  const active = before?.activeVersion === undefined ? undefined : await state.runtime.registry.getVersion(saved.serviceId, before.activeVersion);
  const mode = before === undefined ? "create" : "upgrade";
  const view: FinishView = {
    serviceId: saved.serviceId,
    name: service?.name ?? id ?? saved.serviceId,
    version: saved.version,
    mode,
    activatable: saved.activatable,
    issues: saved.issues.map(issueView),
    warnings: saved.warnings.map(issueView),
    needsSecondPerson: record?.plan === undefined ? false : secondPersonReasons(record.plan.facts).length > 0,
    next: "",
  };
  if (similar.length > 0) view.similar = similar;
  const compat = active?.plan !== undefined && record?.plan !== undefined ? compare(active.plan, record.plan) : undefined;
  if (compat !== undefined) view.compat = compat;
  if (input.note !== undefined) state.notes.set(`${saved.serviceId}@${saved.version}`, input.note);
  if (input.mods !== undefined && state.templates.has(saved.serviceId)) state.seedMods.set(saved.serviceId, input.mods);
  view.next = saved.issues.length > 0
    ? `协议有 ${saved.issues.length} 处问题没有编译通过，按提示改完再完成`
    : record?.plan?.facts.activation === "forbidden"
      ? "这个协议被标记为不能激活"
      : view.needsSecondPerson
        ? "已保存。这个版本须第二人激活：请另一位管理员或评审角色的同事在「待我激活」列表或详情页激活（可复制评审链接发给他）"
        : `已保存为${mode === "create" ? "新服务" : "新版本"}。点「保存并激活」立即生效，或到详情页点「激活」`;
  return view;
}
