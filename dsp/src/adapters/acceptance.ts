/**
 * 验收用例：激活前，每个用例以负责人的身份经引擎跑一遍（调试模式：不推送、不写审计、不写调用记录）。
 * 入参先按声明校验，再逐条检查 expects：行数上下限、字段取值范围、字段等于某值、产物值的哈希。
 */
import type { Issue } from "../core/errors.ts";
import { toDecimal } from "../expr/decimal.ts";
import { resolveProduct } from "../gateway/deliver.ts";
import { validateInputs } from "../gateway/inputs.ts";
import type { ValidateOptions } from "../gateway/inputs.ts";
import type { OutputPlan, Plan, TestCasePlan } from "../protocol/plan.ts";
import { hashText } from "../runtime-contract.ts";
import type { ExecutionResult, Executor, TestContext, TestCaseResult, TestReport, TestRunner } from "../runtime-contract.ts";

export interface AcceptanceOptions {
  executor: Executor;
  /** 入参校验的选项：枚举候选值、时钟。时区取计划的。 */
  inputs?: Omit<ValidateOptions, "timeZone">;
}

/** 断言那条引用指向的输出声明：按 from 找，找不到再按输出名找。 */
function outputOf(plan: Plan, ref: string): OutputPlan | undefined {
  return plan.outputs.find((output) => output.from === ref) ?? plan.outputs.find((output) => output.name === ref);
}

function rowsOf(value: unknown): unknown[] | undefined {
  return typeof value === "object" && value !== null && Array.isArray((value as { rows?: unknown }).rows)
    ? (value as { rows: unknown[] }).rows
    : undefined;
}

/** between 是闭区间；值按数字比较，比不了的算不满足。表格里的数值是十进制定点的 Decimal，直接按十进制比，不转成双精度。 */
function between(value: unknown, range: readonly [number, number]): boolean {
  const decimal = toDecimal(value);
  return decimal !== null && decimal.cmp(range[0]) >= 0 && decimal.cmp(range[1]) <= 0;
}

function issueText(issues: Issue[]): string {
  return issues.map((issue) => issue.message).join("；");
}

/** 产物值的哈希口径：表格取行数组，其余取值本身，JSON 序列化后算 SHA-256。 */
export function productHash(value: unknown): string {
  const rows = rowsOf(value);
  return hashText(JSON.stringify(rows ?? value) ?? "");
}

/** 检查一条断言；满足返回 undefined，否则返回不满足的说明。 */
export function checkExpect(plan: Plan, outputs: ExecutionResult["outputs"], ref: string, expect: TestCasePlan["expects"][number]): string | undefined {
  const output = outputOf(plan, ref);
  const product = output === undefined ? outputs[ref] : resolveProduct(outputs, output);
  if (product === undefined) return `断言的产物「${ref}」不存在`;
  const label = `产物「${ref}」`;
  const rows = rowsOf(product.value);
  if (expect.rowsMin !== undefined || expect.rowsMax !== undefined || expect.between !== undefined) {
    if (rows === undefined) return `${label}不是表格，不能断言行数或字段范围`;
  }
  const { field, between: range, equals, hash, rowsMin, rowsMax } = expect;
  const hashProblem = (): string | undefined => (hash !== undefined && productHash(product.value) !== hash ? `${label}的内容与给定的哈希不一致` : undefined);
  if (rows !== undefined) {
    if (rowsMin !== undefined && rows.length < rowsMin) return `${label}只有 ${rows.length} 行，期望至少 ${rowsMin} 行`;
    if (rowsMax !== undefined && rows.length > rowsMax) return `${label}有 ${rows.length} 行，期望至多 ${rowsMax} 行`;
    const cell = (row: unknown): unknown => (row as Record<string, unknown>)[field ?? ""];
    if (field !== undefined && range !== undefined && !rows.every((row) => between(cell(row), range))) {
      return `${label}里有行的 ${field} 不在 ${range[0]} 到 ${range[1]} 之间`;
    }
    if (field !== undefined && equals !== undefined && !rows.every((row) => String(cell(row)) === equals)) {
      return `${label}里有行的 ${field} 不等于 ${equals}`;
    }
    return hashProblem();
  }
  const value = field === undefined ? product.value : (product.value as Record<string, unknown> | null)?.[field];
  if (range !== undefined && !between(value, range)) return `${label}的值不在 ${range[0]} 到 ${range[1]} 之间`;
  if (equals !== undefined && String(value) !== equals) return `${label}的值是 ${String(value)}，期望 ${equals}`;
  return hashProblem();
}

async function runCase(plan: Plan, testCase: TestCasePlan, index: number, context: TestContext, options: AcceptanceOptions): Promise<TestCaseResult> {
  const fail = (message: string): TestCaseResult => ({ name: testCase.name, ok: false, message });
  const raw = Object.fromEntries(testCase.with.map(({ name, value }) => [name, value]));
  const validation = await validateInputs(plan.inputs, raw, { ...options.inputs, timeZone: plan.policies.tz });
  if (!validation.ok) return fail(`入参校验失败：${issueText(validation.issues)}`);

  let result: ExecutionResult;
  try {
    result = await options.executor({
      plan,
      inputs: validation.values,
      principal: { kind: "owner", ownerId: context.ownerId },
      trigger: "debug",
      runId: `test:${context.serviceId}@${context.version}:${index}`,
      debug: true,
      // 写隔离（决策 D168）：验收期间的 write 步骤走替身（记录而不外发），真实提交恒为 0；
      // 原则：审批决定谁能发布，测试隔离决定验收期间发生什么。
      allowWrites: true,
      stubWrites: true,
    });
  } catch (err) {
    return fail(`运行抛出了错误：${err instanceof Error ? err.message : String(err)}`);
  }
  if (result.trace.status !== "ok") return fail(result.trace.error?.message ?? `运行没有成功结束（${result.trace.status}）`);
  for (const expect of testCase.expects) {
    const problem = checkExpect(plan, result.outputs, expect.from, expect);
    if (problem !== undefined) return fail(problem);
  }
  return { name: testCase.name, ok: true };
}

/** 造一个验收用例的运行器，交给注册表在激活前调用。 */
export function createTestRunner(options: AcceptanceOptions): TestRunner {
  return async (plan, context): Promise<TestReport> => {
    const results: TestCaseResult[] = [];
    let ok = true;
    for (const [index, testCase] of plan.tests.entries()) {
      const result = await runCase(plan, testCase, index, context, options);
      if (!result.ok) ok = false;
      results.push(result);
    }
    return { ok, results };
  };
}
