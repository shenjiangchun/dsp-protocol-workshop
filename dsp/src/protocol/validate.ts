// 协议的完整校验：结构检查 + 语义规则 + 表达式与模板的编译检查（含 SQL 模板与入参引用），一次报出全部问题。
//
// 分开的两类结果：
//   errors    阻断编译与激活的问题
//   warnings  不阻断，但要让人知道的问题（目前只有语义规则里的告警）
// 编译计划（compile.ts）只在 errors 为空时产出。

import type { Issue, ValidationReport } from "../core/errors.ts";
import { report } from "../core/errors.ts";
import { checkExpressions } from "./exprcheck.ts";
import type { ProtocolDoc } from "./model.ts";
import { checkRules, type CheckEnv } from "./rules.ts";
import { checkStructure } from "./structure.ts";

/** 同一处的问题只留一条（结构、语义、表达式几路检查可能报出同一处）。 */
function dedupe(issues: readonly Issue[]): Issue[] {
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const issue of issues) {
    const key = `${issue.code}|${issue.path ?? ""}|${issue.stepId ?? ""}|${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

/** 完整校验：结构、语义规则、表达式与模板（含 SQL 模板、入参引用）的编译检查。 */
export function validateAll(doc: ProtocolDoc, env: CheckEnv): ValidationReport {
  const semantic = checkRules(doc, env);
  return report(dedupe([...checkStructure(doc), ...semantic.errors, ...checkExpressions(doc)]), semantic.warnings);
}
