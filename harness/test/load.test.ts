import assert from "node:assert/strict";
import { test } from "node:test";
import { activeToolNames } from "../src/gate/capabilities.ts";
import type { ToolDescriptor } from "../src/gate/policy.ts";
import { DEFAULT_SKILL_BUDGET, budgetSkills, resolvePlan, skillsSection, type Planned, type SkillSummary } from "../src/load/plan.ts";

const search: ToolDescriptor = { name: "search_terms", effect: "read" };
const save: ToolDescriptor = { name: "save_draft", effect: "write" };
const activate: ToolDescriptor = { name: "activate_protocol", effect: "external" };

test("能力集：按运行模式收窄工具效果；租户允许名单再收一道；禁用名单优先", () => {
  const tools = [search, save, activate];
  assert.deepEqual(activeToolNames(tools, { mode: "normal" }), ["search_terms", "save_draft", "activate_protocol"]);
  assert.deepEqual(activeToolNames(tools, { mode: "dry_run" }), ["search_terms"], "试跑只给只读工具");
  assert.deepEqual(activeToolNames(tools, { mode: "adhoc" }), ["search_terms", "save_draft"], "即席不对外发布任何东西");
  assert.deepEqual(activeToolNames(tools, { mode: "normal", allow: ["search_terms", "activate_protocol"] }), ["search_terms", "activate_protocol"]);
  assert.deepEqual(activeToolNames(tools, { mode: "normal", allow: ["search_terms"], deny: ["search_terms"] }), []);
});

test("加载计划：只加载启用的项，保持顺序；停用的项不碰", async () => {
  const loaded: string[] = [];
  const plan: Planned<string>[] = [
    {
      id: "gate",
      enabled: true,
      load: () => {
        loaded.push("gate");
        return "gate.js";
      },
    },
    {
      id: "telemetry",
      enabled: false,
      load: () => {
        loaded.push("telemetry");
        return "telemetry.js";
      },
    },
    {
      id: "audit",
      enabled: true,
      load: async () => {
        loaded.push("audit");
        return "audit.js";
      },
    },
  ];
  assert.deepEqual(await resolvePlan(plan), { enabled: ["gate.js", "audit.js"], disabled: ["telemetry"] });
  assert.deepEqual(loaded, ["gate", "audit"]);
});

test("启用的项加载不了：按错误处理，不悄悄少一道守卫；标识必须唯一", async () => {
  const missing: Planned<never> = { id: "gate", enabled: true, load: () => { throw new Error("ENOENT"); } };
  await assert.rejects(resolvePlan([missing]), /“gate”加载失败：ENOENT/);

  const duplicate: Planned<number>[] = [
    { id: "a", enabled: true, load: () => 1 },
    { id: "a", enabled: false, load: () => 2 },
  ];
  await assert.rejects(resolvePlan(duplicate), /标识重复/);

  const off: Planned<number> = { id: "gate", enabled: false, load: () => { throw new Error("ENOENT"); } };
  assert.deepEqual(await resolvePlan([off]), { enabled: [], disabled: ["gate"] }, "停用的项不会被加载");
});

const skill = (name: string, description: string): SkillSummary => ({ name, description, path: `/skills/${name}/SKILL.md` });

test("技能预算：说明超长先截短，装不下的整条挤出，顺序不变", () => {
  const skills = [skill("a", "x".repeat(300)), skill("b", "查询销售额"), skill("c", "x".repeat(50)), skill("d", "多余")];
  const result = budgetSkills(skills, { maxItems: 2, maxDescriptionChars: 100, maxTotalChars: 200 });
  assert.deepEqual(result.included.map((item) => item.name), ["a", "b"]);
  assert.equal(result.truncated, 1);
  assert.equal(result.dropped, 2);
  assert.equal(result.included[0]?.description.length, 100);
  assert.ok(result.included[0]?.description.endsWith("…"));
  assert.ok(result.totalChars <= 200);
  assert.equal(skills[0]?.description.length, 300, "不改动传入的技能");

  const total = budgetSkills([skill("a", "一".repeat(60)), skill("b", "一".repeat(60))], { maxItems: 30, maxDescriptionChars: 240, maxTotalChars: 100 });
  assert.deepEqual(total.included.map((item) => item.name), ["a"], "总长不够时后来者被挤出");
});

test("缺省预算：三十条、每条二百四十字、合计八千字", () => {
  assert.deepEqual(DEFAULT_SKILL_BUDGET, { maxItems: 30, maxDescriptionChars: 240, maxTotalChars: 8000 });
  const many = Array.from({ length: 40 }, (_, index) => skill(`s${index}`, `技能 ${index}`));
  const result = budgetSkills(many);
  assert.equal(result.included.length, 30);
  assert.equal(result.dropped, 10);
});

test("技能清单进提示词：只有名字、路径与说明；没有技能时没有这一段", () => {
  assert.equal(skillsSection([]), "");
  const section = skillsSection([skill("sales", "回答销售额相关的问题")]);
  assert.match(section, /^<available_skills>\n[\s\S]*\n<\/available_skills>$/);
  assert.match(section, /- sales: \/skills\/sales\/SKILL\.md\n  回答销售额相关的问题/);
});
