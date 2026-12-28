/**
 * 协议编译器：XML → 完整校验 → 编译计划。注册表在保存时调用它，调试运行也用它。
 *
 * 校验环境（CheckEnv）是登记信息与平台策略：数据源目录、已登记的表与列、工具、渲染目标、凭据、出站白名单、
 * 沙箱与大模型是否可用、匿名访问开关。装配时给一份现成的，或者给一个每次编译时取的函数（平台目录可能变化）。
 * 本机演示给静态的一份；接平台时由平台适配器按目录端口拼出来。
 */
import { DspError, detailOf, type Issue } from "../core/errors.ts";
import { compileProtocol, loadProtocol, validateAll } from "../protocol/index.ts";
import type { CheckEnv } from "../protocol/index.ts";
import type { CompileResult, Compiler } from "../runtime-contract.ts";

/** 校验环境的来源：现成的一份，或者每次编译时取一次的函数。 */
export type CheckEnvSource = CheckEnv | (() => CheckEnv | Promise<CheckEnv>);

/**
 * 编译一段协议 XML。
 * XML 形状有问题时只报形状问题（先修形状，后面的检查才准）；形状没问题再做完整校验；没有错误才产出计划。
 */
export async function compileXml(xml: string, env: CheckEnv): Promise<CompileResult> {
  const loaded = loadProtocol(xml);
  const doc = loaded.doc;
  if (doc === undefined) return { errors: loaded.errors, warnings: [] };
  const result: CompileResult = { protocolId: doc.id, name: doc.meta.name === "" ? doc.id : doc.meta.name, errors: loaded.errors, warnings: [] };
  if (loaded.errors.length > 0) return result;
  const validation = validateAll(doc, env);
  if (!validation.ok) return { ...result, errors: validation.errors, warnings: validation.warnings };
  try {
    const plan = compileProtocol(doc, env);
    // 计划里的事实会在校验告警之外再补几条（比如配了缓存却缓存不了）：告警以它为准
    return { ...result, plan, errors: [], warnings: plan.facts.warnings };
  } catch (error) {
    // 完整校验通过后编译仍然失败（理论上不会）：把错误里带的全部问题原样给出。
    const issues: Issue[] = error instanceof DspError ? ((detailOf(error).issues as Issue[] | undefined) ?? [error.toIssue()]) : [{ code: "INTERNAL", message: String(error) }];
    return { ...result, errors: issues };
  }
}

/** 造一个编译器交给 createRuntime。 */
export function createCompiler(source: CheckEnvSource): Compiler {
  if (typeof source !== "function") return { compile: (xml) => compileXml(xml, source) };
  return { compile: async (xml) => compileXml(xml, await source()) };
}
