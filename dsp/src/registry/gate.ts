/**
 * 激活资格：从计划的协议事实推导谁能激活。
 *
 * | 条件 | 结果 |
 * | 含 effect="write"，或协议事实标记为不可激活 | 拒绝（SEMANTIC） |
 * | 含脚本且沙箱未通过隔离验证 | 拒绝（SEMANTIC） |
 * | 密级为机密，或匿名，或含脚本、密钥凭据、调用者凭据、大模型，或数据源被标记强制评审，或协议事实标记为须第二人 | 须第二人激活 |
 * | 秘密级（及以上条件都不满足时） | 创建人可自行激活（D66：调用者的数据权限每次调用逐表校验） |
 * | 其余 | 创建人可自行激活 |
 */
import type { DspErrorCode } from "../core/errors.ts";
import type { Plan, ProtocolFacts } from "../protocol/plan.ts";
import type { Actor, VersionRecord } from "./types.ts";

/** 有权做第二人激活的角色。 */
export const REVIEWER_ROLE = "dsp-reviewer";

export interface GateEnv {
  /** 脚本沙箱是否已通过隔离验证。未通过时含脚本的版本不能激活。 */
  sandboxVerified: boolean;
  /**
   * 服务负责人的标识。给出时，“自行激活”一档要求激活人是负责人或管理员；
   * 缺省时退化为“创建人或管理员”。
   */
  ownerId?: string;
}

export interface GateDecision {
  allowed: boolean;
  /** 这个版本是否须第二人激活，与激活人是否合格无关。 */
  needsSecondPerson: boolean;
  /** 不允许的原因。允许时为空数组。 */
  reasons: string[];
  /** 不允许时的错误码：协议本身不能激活是 SEMANTIC，激活人资格不够是 FORBIDDEN。 */
  code?: DspErrorCode;
  /** 给智能体的修复提示。 */
  hint?: string;
}

const SANDBOX_HINT = "等沙箱通过隔离验证后再激活，或把脚本改写成 formula 与表达式";

function unique(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) if (item !== "" && !out.includes(item)) out.push(item);
  return out;
}

/** 为什么须第二人激活。空数组表示不需要。 */
export function secondPersonReasons(facts: ProtocolFacts): string[] {
  const reasons: string[] = [];
  if (facts.activation === "second-person") {
    reasons.push(...(facts.activationReasons.length > 0 ? facts.activationReasons : ["协议被标记为须第二人激活"]));
  }
  // 秘密级不在其中：调用者的数据权限在每次调用时逐表校验（D21、D66）。
  if (facts.risk === "confidential") reasons.push("密级为机密");
  if (facts.anonymous) reasons.push("含匿名访问");
  if (facts.usesScript) reasons.push("含脚本");
  if (facts.usesSecretCred) reasons.push("含密钥凭据");
  if (facts.usesCallerCred) reasons.push("含调用者凭据（Cookie 透传）");
  if (facts.usesLlm) reasons.push("含大模型");
  if (facts.hasWrite) reasons.push("含写操作（effect=\"write\"）");
  return unique(reasons);
}

export function decide(plan: Plan, actor: Actor, record: VersionRecord, env: GateEnv): GateDecision {
  const facts = plan.facts;

  // 一、协议本身不能激活。
  const forbidden = unique(
    facts.activation === "forbidden"
      ? facts.activationReasons.length > 0
        ? facts.activationReasons
        : ["协议被标记为不可激活"]
      : [],
  );
  if (forbidden.length > 0) {
    return { allowed: false, needsSecondPerson: false, reasons: forbidden, code: "SEMANTIC", hint: "按提示修改协议后保存为新版本" };
  }

  // 二、脚本要等沙箱。
  if (facts.usesScript && !env.sandboxVerified) {
    return {
      allowed: false,
      needsSecondPerson: true,
      reasons: ["含脚本，且沙箱未通过隔离验证，不能激活"],
      code: "SEMANTIC",
      hint: SANDBOX_HINT,
    };
  }

  // 三、须第二人激活：激活人不能是创建人，且必须是管理员或评审角色。
  const second = secondPersonReasons(facts);
  if (second.length > 0) {
    const problems: string[] = [];
    if (actor.id === record.createdBy) problems.push(`激活人不能是创建人（${record.createdBy}）`);
    if (!actor.isAdmin && !actor.roles.includes(REVIEWER_ROLE)) {
      problems.push(`激活人必须是管理员或拥有 ${REVIEWER_ROLE} 角色`);
    }
    if (problems.length > 0) {
      return {
        allowed: false,
        needsSecondPerson: true,
        reasons: problems,
        code: "FORBIDDEN",
        hint: `这个版本须第二人激活，原因是：${second.join("、")}。请由另一位管理员或评审角色的人激活`,
      };
    }
    return { allowed: true, needsSecondPerson: true, reasons: [] };
  }

  // 四、其余：负责人或管理员可自行激活。
  const ownerId = env.ownerId ?? record.createdBy;
  if (!actor.isAdmin && actor.id !== ownerId) {
    return {
      allowed: false,
      needsSecondPerson: false,
      reasons: ["激活人必须是服务负责人或管理员"],
      code: "FORBIDDEN",
      hint: `请由负责人 ${ownerId} 或管理员激活`,
    };
  }
  return { allowed: true, needsSecondPerson: false, reasons: [] };
}
