import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProtocolFacts } from "../src/protocol/plan.ts";
import { REVIEWER_ROLE, decide, secondPersonReasons } from "../src/registry/gate.ts";
import type { VersionRecord } from "../src/registry/types.ts";
import { ADMIN, ALICE, BOB, REVIEWER, actor, makeFacts, makePlan, makeVersion } from "./runtime-helpers.ts";

function version(facts: Partial<ProtocolFacts> = {}, createdBy = "alice"): VersionRecord {
  return makeVersion({ plan: makePlan({ facts: makeFacts(facts) }), createdBy });
}

function planOf(record: VersionRecord) {
  const plan = record.plan;
  assert.ok(plan);
  return plan;
}

describe("激活资格：协议本身不能激活", () => {
  test("含 effect=write：须第二人激活（决策 D132），不再是协议本身的问题", () => {
    const record = version({ hasWrite: true, activation: "second-person", activationReasons: ['含写操作（effect="write"）'] });
    const decision = decide(planOf(record), ALICE, record, { sandboxVerified: true });
    assert.equal(decision.allowed, false, "创建人自己激活不了");
    assert.equal(decision.needsSecondPerson, true);
    assert.match(secondPersonReasons(planOf(record).facts).join(), /写操作/);
  });

  test("协议事实标记为不可激活：不允许，原因取自 activationReasons", () => {
    const record = version({ activation: "forbidden", activationReasons: ["机密级协议不能对外暴露"] });
    const decision = decide(planOf(record), ADMIN, record, { sandboxVerified: true });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "SEMANTIC");
    assert.deepEqual(decision.reasons, ["机密级协议不能对外暴露"]);
  });

  test("协议事实标记为不可激活但没给原因：给出通用原因", () => {
    const record = version({ activation: "forbidden" });
    const decision = decide(planOf(record), ADMIN, record, { sandboxVerified: true });
    assert.equal(decision.allowed, false);
    assert.equal(decision.reasons.length, 1);
  });
});

describe("激活资格：脚本与沙箱", () => {
  test("含脚本且沙箱未通过隔离验证：不允许，错误说明原因", () => {
    const record = version({ usesScript: true });
    const decision = decide(planOf(record), ADMIN, record, { sandboxVerified: false });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "SEMANTIC");
    assert.match(decision.reasons.join(), /沙箱/);
    assert.match(decision.hint ?? "", /沙箱/);
  });

  test("含脚本且沙箱已通过：改为须第二人激活", () => {
    const record = version({ usesScript: true });
    const decision = decide(planOf(record), ADMIN, record, { sandboxVerified: true });
    assert.deepEqual(decision, { allowed: true, needsSecondPerson: true, reasons: [] });
  });
});

describe("激活资格：须第二人激活", () => {
  const cases: Array<[string, Partial<ProtocolFacts>, RegExp]> = [
    ["密级为机密", { risk: "confidential" }, /机密/],
    ["匿名访问", { anonymous: true }, /匿名/],
    ["脚本（沙箱已通过）", { usesScript: true }, /脚本/],
    ["密钥凭据", { usesSecretCred: true }, /密钥/],
    ["Cookie 透传", { usesCallerCred: true }, /Cookie/],
    ["大模型", { usesLlm: true }, /大模型/],
    ["数据源被标记强制评审（协议事实）", { activation: "second-person", activationReasons: ["数据源 dw 被标记为强制评审"] }, /强制评审/],
  ];

  for (const [name, facts, why] of cases) {
    test(`${name}：激活人不能是创建人，且必须是管理员或评审角色`, () => {
      const record = version(facts);
      const env = { sandboxVerified: true, ownerId: "alice" };

      const creator = decide(planOf(record), ALICE, record, env);
      assert.equal(creator.allowed, false);
      assert.equal(creator.needsSecondPerson, true);
      assert.equal(creator.code, "FORBIDDEN");
      assert.match(creator.reasons.join(), /创建人/);

      // 创建人即使是管理员也不能激活自己写的版本
      const creatorAdmin = decide(planOf(record), actor("alice", { isAdmin: true }), record, env);
      assert.equal(creatorAdmin.allowed, false);

      const nobody = decide(planOf(record), BOB, record, env);
      assert.equal(nobody.allowed, false);
      assert.equal(nobody.needsSecondPerson, true);
      assert.match(nobody.reasons.join(), new RegExp(REVIEWER_ROLE));
      // 提示里说明为什么要第二人
      assert.match(nobody.hint ?? "", why);

      const reviewer = decide(planOf(record), REVIEWER, record, env);
      assert.deepEqual(reviewer, { allowed: true, needsSecondPerson: true, reasons: [] });

      const admin = decide(planOf(record), ADMIN, record, env);
      assert.equal(admin.allowed, true);
      assert.equal(admin.needsSecondPerson, true);
    });
  }

  test("secondPersonReasons 列出全部原因并去重", () => {
    const reasons = secondPersonReasons(
      makeFacts({ risk: "confidential", usesLlm: true, usesScript: true, activation: "second-person", activationReasons: ["含大模型"] }),
    );
    assert.deepEqual(reasons, ["含大模型", "密级为机密", "含脚本"]);
  });
});

describe("激活资格：创建人可自行激活", () => {
  test("低敏、内部、秘密级，不含任何高风险能力：创建人可以激活，不需要第二人（D66）", () => {
    for (const risk of ["low", "internal", "secret"] as const) {
      const record = version({ risk });
      const decision = decide(planOf(record), ALICE, record, { sandboxVerified: false });
      assert.deepEqual(decision, { allowed: true, needsSecondPerson: false, reasons: [] });
    }
  });

  test("机密级即使协议事实没标，也须第二人激活", () => {
    const record = version({ risk: "confidential" });
    assert.equal(decide(planOf(record), ALICE, record, { sandboxVerified: false }).needsSecondPerson, true);
  });

  test("依赖调用者身份、结果不确定不影响激活资格", () => {
    const record = version({ dependsOnCaller: true, nondeterministic: true });
    const decision = decide(planOf(record), ALICE, record, { sandboxVerified: false });
    assert.equal(decision.allowed, true);
    assert.equal(decision.needsSecondPerson, false);
  });

  test("不是负责人也不是管理员：不允许，错误码 FORBIDDEN", () => {
    const record = version();
    const decision = decide(planOf(record), BOB, record, { sandboxVerified: false });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "FORBIDDEN");
    assert.match(decision.reasons.join(), /负责人或管理员/);
    // 管理员可以
    assert.equal(decide(planOf(record), ADMIN, record, { sandboxVerified: false }).allowed, true);
  });

  test("给出负责人时按负责人判定，而不是按创建人", () => {
    const record = version();
    const env = { sandboxVerified: false, ownerId: "carol" };
    assert.equal(decide(planOf(record), ALICE, record, env).allowed, false);
    assert.equal(decide(planOf(record), actor("carol"), record, env).allowed, true);
    assert.equal(decide(planOf(record), ADMIN, record, env).allowed, true);
  });

  test("没给负责人时退化为按创建人判定", () => {
    const record = version();
    assert.equal(decide(planOf(record), ALICE, record, { sandboxVerified: false }).allowed, true);
    assert.equal(decide(planOf(record), BOB, record, { sandboxVerified: false }).allowed, false);
  });
});
