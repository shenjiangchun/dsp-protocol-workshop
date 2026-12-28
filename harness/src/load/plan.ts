// 显式加载计划：哪些扩展、技能进入这次运行，由计划说了算，不由目录扫描说了算。
// 照 Piora 的 extension-config 与提示词预算：
// - 每一项有稳定的标识；只把启用的那些交给 SDK，自动发现一律关掉。
// - 启用了却加载不了的项按错误处理：宁可起不来，不要悄悄少了一道守卫。
// - 技能进提示词之前过预算：条数、每条长度、总长都有上限。

export interface Planned<T> {
  /** 稳定的标识，用来记录、排障与开关。 */
  id: string;
  enabled: boolean;
  load: () => T | Promise<T>;
}

export interface ResolvedPlan<T> {
  /** 启用的项，按计划里的顺序加载完毕。 */
  enabled: T[];
  /** 被停用的项的标识。 */
  disabled: string[];
}

/** 解析一份加载计划：只加载启用的项。标识必须唯一；启用的项加载失败时抛错并带上标识。 */
export async function resolvePlan<T>(entries: readonly Planned<T>[]): Promise<ResolvedPlan<T>> {
  const enabled: T[] = [];
  const disabled: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`加载计划里的标识重复：“${entry.id}”`);
    seen.add(entry.id);
    if (!entry.enabled) {
      disabled.push(entry.id);
      continue;
    }
    try {
      enabled.push(await entry.load());
    } catch (error) {
      throw new Error(`加载计划里的“${entry.id}”加载失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return { enabled, disabled };
}

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
}

export interface SkillBudget {
  maxItems: number;
  maxDescriptionChars: number;
  maxTotalChars: number;
}

export const DEFAULT_SKILL_BUDGET: SkillBudget = {
  maxItems: 30,
  maxDescriptionChars: 240,
  maxTotalChars: 8000,
};

export interface BudgetedSkills {
  included: SkillSummary[];
  /** 因为条数或总长上限被挤出的条数。 */
  dropped: number;
  /** 说明被截短的条数。 */
  truncated: number;
  totalChars: number;
}

/** 按顺序把技能装进预算：说明超长先截短，装不下的整条挤出。 */
export function budgetSkills(skills: readonly SkillSummary[], budget: SkillBudget = DEFAULT_SKILL_BUDGET): BudgetedSkills {
  const included: SkillSummary[] = [];
  let dropped = 0;
  let truncated = 0;
  let total = 0;
  for (const skill of skills) {
    if (included.length >= budget.maxItems) {
      dropped += 1;
      continue;
    }
    const description = skill.description.length > budget.maxDescriptionChars ? skill.description.slice(0, budget.maxDescriptionChars - 1) + "…" : skill.description;
    if (description !== skill.description) truncated += 1;
    const size = skill.name.length + description.length + skill.path.length;
    if (total + size > budget.maxTotalChars) {
      dropped += 1;
      continue;
    }
    included.push({ name: skill.name, description, path: skill.path });
    total += size;
  }
  return { included, dropped, truncated, totalChars: total };
}

/** 技能清单进系统提示词的那一段。模型按名字和路径自己去读全文，全文不进提示词。 */
export function skillsSection(skills: readonly SkillSummary[]): string {
  if (skills.length === 0) return "";
  const lines = skills.map((skill) => `- ${skill.name}: ${skill.path}\n  ${skill.description}`);
  return ["<available_skills>", "下面是可用的技能。需要时按路径读取对应的 SKILL.md，再按里面的指引做。", ...lines, "</available_skills>"].join("\n");
}
