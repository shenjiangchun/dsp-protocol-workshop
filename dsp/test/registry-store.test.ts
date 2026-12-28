import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createMemoryRegistryStore } from "../src/registry/store.ts";
import type { RegistryStore, ServiceRecord, VersionRecord } from "../src/registry/types.ts";
import { expectDspError, makeService, makeVersion } from "./runtime-helpers.ts";

async function seeded(): Promise<RegistryStore> {
  const store = createMemoryRegistryStore();
  assert.equal(await store.putService(makeService({ revision: 0 }), 0), true);
  return store;
}

const draft = (version: number, xml = `v${version}`): VersionRecord =>
  makeVersion({ version, xml, contentHash: `hash-${xml}`, plan: undefined });

describe("注册表存储：服务记录", () => {
  test("新建：条件为 0，写入后修订号为 1", async () => {
    const store = await seeded();
    const service = await store.getService("demo");
    assert.equal(service?.revision, 1);
    assert.equal(service?.ownerId, "alice");
  });

  test("已存在时再用条件 0 写入返回 false，内容不变", async () => {
    const store = await seeded();
    assert.equal(await store.putService(makeService({ ownerId: "mallory", revision: 0 }), 0), false);
    assert.equal((await store.getService("demo"))?.ownerId, "alice");
  });

  test("不存在的服务用非零条件写入返回 false", async () => {
    const store = createMemoryRegistryStore();
    assert.equal(await store.putService(makeService({ id: "ghost", revision: 3 }), 3), false);
    assert.equal(await store.getService("ghost"), undefined);
  });

  test("修订号相符才能写入，写入后加一；拿旧修订号再写返回 false", async () => {
    const store = await seeded();
    const first = await store.getService("demo");
    assert.ok(first);
    assert.equal(await store.putService({ ...first, name: "改名" }, first.revision), true);
    const second = await store.getService("demo");
    assert.equal(second?.name, "改名");
    assert.equal(second?.revision, 2);
    assert.equal(await store.putService({ ...first, name: "迟到写入" }, first.revision), false);
    assert.equal((await store.getService("demo"))?.name, "改名");
  });

  test("记录自带的修订号与条件不一致时抛 CONFLICT", async () => {
    const store = await seeded();
    await expectDspError(() => store.putService(makeService({ revision: 5 }), 1), "CONFLICT", /修订号/);
  });

  test("读出的是副本：改它不影响存储", async () => {
    const store = await seeded();
    const service = await store.getService("demo");
    assert.ok(service);
    service.name = "偷改";
    service.alias.stable = 9;
    assert.equal((await store.getService("demo"))?.name, "演示服务");
    assert.deepEqual((await store.getService("demo"))?.alias, {});
  });

  test("listServices 列出全部服务", async () => {
    const store = await seeded();
    await store.putService(makeService({ id: "other", revision: 0 }), 0);
    assert.deepEqual((await store.listServices()).map((s) => s.id), ["demo", "other"]);
  });
});

describe("注册表存储：版本", () => {
  test("服务不存在时不能写入版本", async () => {
    const store = createMemoryRegistryStore();
    await expectDspError(() => store.putVersion(draft(1)), "NOT_FOUND", /不存在/);
  });

  test("版本号只能递增：插入比已有最大版本号小的版本被拒；已存在的草稿按覆盖处理", async () => {
    const store = await seeded();
    await store.putVersion(draft(1));
    await store.putVersion(draft(3));
    await expectDspError(() => store.putVersion(draft(2)), "CONFLICT", /只能递增/);
    assert.deepEqual((await store.listVersions("demo")).map((v) => v.version), [1, 3]);
  });

  test("新写入的版本必须是草稿", async () => {
    const store = await seeded();
    await expectDspError(() => store.putVersion({ ...draft(1), state: "active" }), "CONFLICT", /草稿/);
    await expectDspError(() => store.putVersion({ ...draft(1), state: "retired" }), "CONFLICT", /草稿/);
  });

  test("未激活的草稿可以被新草稿覆盖，版本号不变", async () => {
    const store = await seeded();
    await store.putVersion(draft(1, "旧内容"));
    await store.putVersion(draft(1, "新内容"));
    const versions = await store.listVersions("demo");
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.xml, "新内容");
    assert.equal(versions[0]?.state, "draft");
  });

  test("已激活过的版本不可变：改内容被拒，错误码 CONFLICT", async () => {
    const store = await seeded();
    await store.putVersion(draft(1));
    await store.putVersion({ ...draft(1), state: "active" });
    await expectDspError(() => store.putVersion({ ...draft(1, "改过的内容"), state: "active" }), "CONFLICT", /不可变/);
    await expectDspError(() => store.putVersion({ ...draft(1), state: "active", activatable: false }), "CONFLICT", /不可变/);
    await expectDspError(
      () => store.putVersion({ ...draft(1, "换内容与新哈希"), state: "retired", contentHash: "hash-换内容与新哈希" }),
      "CONFLICT",
      /不可变/,
    );
    assert.equal((await store.getVersion("demo", 1))?.xml, "v1");
    assert.equal((await store.getVersion("demo", 1))?.state, "active");
  });

  test("已激活过的版本不能改回草稿，也不能从未激活直接变成 retired", async () => {
    const store = await seeded();
    await store.putVersion(draft(1));
    await store.putVersion({ ...draft(1), state: "active" });
    await expectDspError(() => store.putVersion({ ...draft(1), state: "draft" }), "CONFLICT", /草稿/);
    await store.putVersion({ ...draft(1), state: "retired" });
    await store.putVersion(draft(2));
    await expectDspError(() => store.putVersion({ ...draft(2), state: "retired" }), "CONFLICT", /retired/);
  });

  test("只改状态、评审与待确认标记是允许的", async () => {
    const store = await seeded();
    const review = { reviewerId: "bob", contentHash: "hash-v1", at: "2026-12-02T00:00:00.000Z" };
    await store.putVersion(draft(1));
    await store.putVersion({ ...draft(1), state: "active" });
    await store.putVersion({ ...draft(1), state: "active", review });
    await store.putVersion({ ...draft(1), state: "retired", review });
    const record = await store.getVersion("demo", 1);
    assert.equal(record?.state, "retired");
    assert.deepEqual(record?.review, review);
  });

  test("同一时间只能有一个生效版本", async () => {
    const store = await seeded();
    await store.putVersion(draft(1));
    await store.putVersion({ ...draft(1), state: "active" });
    await store.putVersion(draft(2));
    await expectDspError(() => store.putVersion({ ...draft(2), state: "active" }), "CONFLICT", /生效版本 1/);
    await store.putVersion({ ...draft(1), state: "retired" });
    await store.putVersion({ ...draft(2), state: "active" });
    assert.equal((await store.getVersion("demo", 2))?.state, "active");
  });

  test("版本记录不合法时抛 INPUT", async () => {
    const store = await seeded();
    await expectDspError(() => store.putVersion(draft(0)), "INPUT");
    await expectDspError(() => store.putVersion({ ...draft(1), state: "删除" as VersionRecord["state"] }), "INPUT", /状态/);
  });

  test("读出的版本是副本", async () => {
    const store = await seeded();
    await store.putVersion(draft(1));
    const record = await store.getVersion("demo", 1);
    assert.ok(record);
    record.issues.push({ code: "SEMANTIC", message: "偷加" });
    assert.equal((await store.getVersion("demo", 1))?.issues.length, 0);
  });
});

describe("注册表存储：事务", () => {
  test("事务里抛错，之前的写入全部回滚", async () => {
    const store = await seeded();
    await store.transaction(async () => {
      await store.putVersion(draft(1));
      const service = await store.getService("demo");
      assert.ok(service);
      await store.putService({ ...service, name: "事务里改的" }, service.revision);
      // 事务内能看到未提交的写入
      assert.equal((await store.getVersion("demo", 1))?.version, 1);
      throw new Error("审计写入失败");
    }).catch(() => undefined);
    assert.equal(await store.getVersion("demo", 1), undefined);
    assert.equal((await store.getService("demo"))?.name, "演示服务");
  });

  test("事务成功时全部生效，返回回调的结果", async () => {
    const store = await seeded();
    const result = await store.transaction(async () => {
      await store.putVersion(draft(1));
      await store.putVersion(draft(2));
      return "完成";
    });
    assert.equal(result, "完成");
    assert.equal((await store.listVersions("demo")).length, 2);
  });

  test("事务把错误原样抛出", async () => {
    const store = await seeded();
    await assert.rejects(store.transaction(async () => Promise.reject(new RangeError("坏范围"))), /坏范围/);
  });

  test("嵌套事务并入了外层事务", async () => {
    const store = await seeded();
    await store.transaction(async () => {
      await store.transaction(async () => {
        await store.putVersion(draft(1));
      });
      throw new Error("外层失败");
    }).catch(() => undefined);
    assert.equal(await store.getVersion("demo", 1), undefined);
  });

  test("并发事务串行执行：十个事务各加一，没有丢失更新", async () => {
    const store = await seeded();
    await Promise.all(
      Array.from({ length: 10 }, () =>
        store.transaction(async () => {
          const service = await store.getService("demo");
          assert.ok(service);
          await new Promise((resolve) => setImmediate(resolve));
          await store.putService({ ...service, name: `第 ${service.revision} 次` }, service.revision);
        }),
      ),
    );
    assert.equal((await store.getService("demo"))?.revision, 11);
  });

  test("事务外的读写排在正在进行的事务之后", async () => {
    const store = await seeded();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tx = store.transaction(async () => {
      await gate;
      await store.putVersion(draft(1));
    });
    const outside = store.getVersion("demo", 1);
    release();
    await tx;
    assert.equal((await outside)?.version, 1);
  });
});
