// 评估口（决策 D49）：/console/api/assess 的统计与调用记录联动。
import assert from "node:assert/strict";
import test from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { AssessStats } from "../src/adapters/console/assess.ts";

test("评估口：脚本占比、formula 超限率、同源未合并告警数（决策 D49）", async () => {
  const handle = await startConsole({ history: false, port: 0 });
  try {
    const get = async (): Promise<AssessStats> => {
      const res = await fetch(`${handle.url}/console/api/assess`, { headers: { Cookie: "dsp_session=alice-token" } });
      assert.equal(res.status, 200);
      return (await res.json()) as AssessStats;
    };
    // 没有调用记录时：formula 两项为 0；演示服务都生效且不含脚本
    const fresh = await get();
    assert.ok(fresh.activeServices >= 2, "演示服务已种入并生效");
    assert.equal(fresh.scriptServices, 0);
    assert.equal(fresh.scriptShare, 0);
    assert.equal(fresh.formulaExecutions, 0);
    assert.equal(fresh.formulaTruncatedRate, 0);
    // 演示的「各大区销售汇总」在 formula 里关联同一数据源的两张表 → 同源告警至少一条（决策 D02）
    assert.ok(fresh.sameSourceWarnings >= 1, `演示服务应有同源告警，实际 ${fresh.sameSourceWarnings}`);

    // 触发一次真实调用：汇总服务里有 formula 步骤，执行次数上账、没被截断
    const call = await fetch(`${handle.url}/v1/sales/region-summary?months=3`, { headers: { Cookie: "dsp_session=alice-token" } });
    assert.equal(call.status, 200);
    const after = await get();
    assert.ok(after.formulaExecutions >= 1, `调用后 formula 执行次数应上账，实际 ${after.formulaExecutions}`);
    assert.equal(after.formulaTruncated, 0, "演示数据量小，不会被截断");
    assert.equal(after.formulaTruncatedRate, 0);
  } finally {
    await handle.close();
  }
});
