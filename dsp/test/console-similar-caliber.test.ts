// 控制台上的重复识别与口径巡检（走真实的 HTTP 接口）：
//   /services/similar 的 GET 与 POST、完成（finish）响应里的 similar、服务详情里的 caliber（含注入语义平台后的核对）。
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startConsole } from "../src/adapters/console/index.ts";
import type { ConsoleHandle } from "../src/adapters/console/index.ts";
import { TEMPLATES } from "../src/adapters/console/agent/templates.ts";
import type { CaliberView, ServiceDetail, SimilarView } from "../src/adapters/console/types.ts";

interface Reply {
  status: number;
  body: unknown;
}

/** 各大区销售汇总的孪生：同样的表、接口、描述，只换标识。 */
function twinXml(id: string): string {
  return TEMPLATES.regionSummary.render(TEMPLATES.regionSummary.base).replace('id="sales.region.summary"', `id="${id}"`);
}

/** 在汇总协议里加一段语义绑定（放在 <inputs> 之后）。 */
function withSemantics(xml: string): string {
  return xml.replace("  <flow>", '  <semantics>\n    <binding kind="metric" ref="m.sales_amt" alias="amount" version="2"/>\n    <binding kind="dimension" ref="d.region_code" version="1"/>\n    <binding kind="term" ref="t.missing" version=""/>\n  </semantics>\n\n  <flow>');
}

describe("控制台：重复识别", () => {
  let handle: ConsoleHandle;
  let base: string;

  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: "dsp_session=alice-token", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };

  before(async () => {
    handle = await startConsole({ port: 0, history: false });
    base = handle.url;
  });
  after(async () => {
    await handle.close();
  });

  it("POST /services/similar：和已有服务查同样的表、走同一个接口的协议，列出的第一个就是它，并说明为什么像", async () => {
    const reply = await call("POST", "/console/api/services/similar", { xml: twinXml("sales.region.trend") });
    assert.equal(reply.status, 200);
    const similar = (reply.body as { similar: SimilarView[] }).similar;
    assert.equal(similar[0]?.serviceId, "sales.region.summary");
    assert.equal(similar[0]?.score, 1);
    assert.deepEqual([similar[0]?.name, similar[0]?.status, similar[0]?.version], ["各大区销售汇总", "active", 2]);
    assert.match(similar[0]?.reason ?? "", /接口相同：GET \/v1\/sales\/region-summary/);
    assert.match(similar[0]?.reason ?? "", /查同样的表：dw_sales\./);
    assert.ok(similar.every((item, index) => index === 0 || (similar[index - 1]?.score ?? 0) >= item.score), "按相似度从高到低");
  });

  it("GET /services/similar?xml=… 与 POST 等价；排在 /services/:id 之前，不会被当成服务标识；不带 xml 回 400；没登录回 401", async () => {
    const xml = twinXml("sales.region.trend");
    const viaGet = await call("GET", `/console/api/services/similar?xml=${encodeURIComponent(xml)}`);
    assert.equal(viaGet.status, 200);
    assert.equal(((viaGet.body as { similar: SimilarView[] }).similar[0]?.serviceId), "sales.region.summary");
    const missing = await call("GET", "/console/api/services/similar");
    assert.equal(missing.status, 400);
    assert.match((missing.body as { error: { message: string; hint: string } }).error.message, /没有给协议内容/);
    const empty = await call("POST", "/console/api/services/similar", { xml: "  " });
    assert.equal(empty.status, 400);
    const broken = await call("POST", "/console/api/services/similar", { xml: "<protocol" });
    assert.equal(broken.status, 200);
    assert.deepEqual((broken.body as { similar: unknown[] }).similar, [], "解析不出来的协议没有候选");
    const anonymous = await fetch(`${base}/console/api/services/similar?xml=x`);
    assert.equal(anonymous.status, 401);
    // 与已有服务毫无关系的协议：空列表，不报错
    const fresh = twinXml("crm.activity.summary").replace(/<api [^>]*\/>\s*/g, "").replace(/<mcp [^>]*\/>\s*/g, "").replace('datasource="dw_sales"', 'datasource="ods_crm"').replace("dws_sales_region_monthly", "ods_crm_activity").replace("dim_sales_target", "ods_crm_activity2");
    const none = await call("POST", "/console/api/services/similar", { xml: fresh });
    assert.equal(none.status, 200);
    assert.deepEqual((none.body as { similar: SimilarView[] }).similar.map((item) => item.serviceId), ["sales.region.summary"], "换了表和接口，但描述、标识主干还是像");
  });

  it("完成（finish）新建服务时，响应里带保存前算出的相似服务；同接口的孪生被暴露冲突拒绝", async () => {
    // 决策 D185：和已有生效服务同接口/同 MCP 工具名的协议保存即被拒绝
    const clash = await call("POST", "/console/api/agent/finish", { xml: twinXml("sales.region.trend"), note: "孪生" });
    assert.equal(clash.status, 409);
    assert.match((clash.body as { error: { message: string } }).error.message, /接口 GET \/v1\/sales\/region-summary.*占用/);
    const distinct = twinXml("sales.region.trend").replace("/v1/sales/region-summary", "/v1/sales/region-trend").replace(/\s*<mcp[^>]*\/>/g, "");
    const finished = await call("POST", "/console/api/agent/finish", { xml: distinct, note: "相近" });
    assert.equal(finished.status, 200);
    const view = finished.body as { mode: string; serviceId: string; similar?: SimilarView[] };
    assert.equal(view.mode, "create");
    assert.equal(view.serviceId, "sales.region.trend");
    assert.ok(view.similar !== undefined, "新建时带 similar");
    assert.equal(view.similar?.[0]?.serviceId, "sales.region.summary");
    assert.ok((view.similar?.[0]?.score ?? 0) > 0, "相近服务仍有相似度");
    assert.ok((view.similar?.[0]?.reason ?? "").includes("查同样的表"), "仍指出查同样的表");
    assert.ok(view.similar?.every((item) => item.serviceId !== "sales.region.trend"), "不含刚保存的它自己");
    assert.ok(view.similar?.every((item, index) => index === 0 || (view.similar?.[index - 1]?.score ?? 0) >= item.score), "按相似度从高到低");
    // 升级：同一个标识，similar 不带
    const converse = (await call("POST", "/console/api/agent/converse", { message: "修改各大区销售汇总：加 5 分钟缓存", draft: { mods: {} } })).body as { xml: string };
    const upgrade = await call("POST", "/console/api/agent/finish", { xml: converse.xml, note: "缓存" });
    assert.equal((upgrade.body as { mode: string }).mode, "upgrade");
    assert.equal((upgrade.body as { similar?: unknown }).similar, undefined);
    // 升级之后再看那个孪生草稿：汇总的候选还在，孪生自己（已存在）不被当成候选
    const again = await call("POST", "/console/api/services/similar", { xml: twinXml("sales.region.trend") });
    const againList = (again.body as { similar: SimilarView[] }).similar;
    assert.equal(againList[0]?.serviceId, "sales.region.summary");
    assert.ok(againList.every((item) => item.serviceId !== "sales.region.trend"));
  });
});

describe("控制台：口径指纹与漂移巡检", () => {
  let handle: ConsoleHandle;
  let base: string;
  const asked: string[] = [];

  const call = async (method: string, path: string, body?: unknown): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: "dsp_session=alice-token", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const detail = async (path: string): Promise<ServiceDetail> => (await call("GET", path)).body as ServiceDetail;

  before(async () => {
    handle = await startConsole({
      port: 0,
      history: false,
      // 语义平台的替身：销售额指标已经更新到版本 3，大区定义还是版本 1，术语在平台上没有
      definitions: {
        current: async (binding) => {
          asked.push(binding.ref);
          if (binding.ref === "m.sales_amt") return { version: "3", fingerprint: "fff3" };
          if (binding.ref === "d.region_code") return { version: "1", fingerprint: "aaa1" };
          return undefined;
        },
      },
    });
    base = handle.url;
  });
  after(async () => {
    await handle.close();
  });

  it("生效版本：指纹、引用的表列，与上一个激活过的版本逐条比较（v2 比 v1 多读一张表）", async () => {
    const view = await detail("/console/api/services/sales.region.summary");
    const caliber: CaliberView = view.caliber;
    assert.equal(caliber.version, 2);
    assert.match(caliber.fingerprint, /^[0-9a-f]{12}$/);
    assert.deepEqual(caliber.bindings, []);
    assert.deepEqual(caliber.tables.map((table) => [table.datasource, table.table, table.columns]), [
      ["dw_sales", "dim_sales_target", ["region_code", "target_amt", "year"]],
      ["dw_sales", "dws_sales_region_monthly", ["month", "region_code", "sales_amt"]],
    ]);
    assert.deepEqual(caliber.baseline && [caliber.baseline.version, caliber.baseline.state, caliber.baseline.relation], [1, "retired", "previous-activated"]);
    assert.deepEqual(caliber.changes, [{ kind: "table-added", text: "新增读表 dw_sales.dim_sales_target" }]);
    assert.equal(caliber.semantics, true);
    assert.match(caliber.note, /与上一个激活过的版本 v1 相比有 1 处变化/);
    assert.deepEqual(caliber.history.map((item) => item.version), [2, 1]);
    assert.notEqual(caliber.history[0]?.fingerprint, caliber.history[1]?.fingerprint);
    assert.deepEqual([...asked].sort(), [], "v2 没有语义绑定，不去问平台");
  });

  it("草稿：与当前生效版本比；接了语义平台时逐个核对引用的定义", async () => {
    const saved = await call("POST", "/console/api/agent/finish", { xml: withSemantics(TEMPLATES.regionSummary.render(TEMPLATES.regionSummary.base)), note: "加语义绑定" });
    assert.equal(saved.status, 200);
    assert.equal((saved.body as { version: number; issues: unknown[] }).issues.length, 0);
    asked.length = 0;
    const view = await detail("/console/api/services/sales.region.summary?version=3");
    const caliber = view.caliber;
    assert.equal(caliber.version, 3);
    assert.deepEqual(caliber.baseline && [caliber.baseline.version, caliber.baseline.state, caliber.baseline.relation], [2, "active", "active"]);
    assert.deepEqual(caliber.changes.map((change) => change.kind), ["binding-added", "binding-added", "binding-added"], "表列没变，只多了三个绑定");
    assert.deepEqual(caliber.bindings.map((binding) => [binding.kind, binding.ref, binding.alias, binding.version, binding.platform?.state, binding.platform?.version]), [
      ["dimension", "d.region_code", undefined, "1", "same", "1"],
      ["metric", "m.sales_amt", "amount", "2", "changed", "3"],
      // version="" 读出来是没有版本：平台上也没有这个定义
      ["term", "t.missing", undefined, undefined, "missing", undefined],
    ]);
    assert.equal(caliber.bindings[1]?.platform?.fingerprint, "fff3");
    assert.equal(caliber.bindings[2]?.platform?.problem, "平台上没有这个定义");
    assert.deepEqual([...asked].sort(), ["d.region_code", "m.sales_amt", "t.missing"]);
    assert.match(caliber.note, /与当前生效版本 v2 相比有 3 处变化/);
    assert.match(caliber.note, /已接语义平台/);
    assert.deepEqual(caliber.history.map((item) => item.version), [3, 2, 1]);
  });

  it("没接语义平台：面板写明只比较版本之间；从未激活过的服务没有可对照的版本", async () => {
    const plain = await startConsole({ port: 0, history: false });
    try {
      const response = await fetch(`${plain.url}/console/api/services/customer.contact.detail`, { headers: { cookie: "dsp_session=alice-token" } });
      const caliber = ((await response.json()) as ServiceDetail).caliber;
      assert.equal(caliber.semantics, false);
      assert.match(caliber.note, /没有接语义平台，只比较版本之间/);
      assert.equal(caliber.baseline, undefined);
      assert.deepEqual(caliber.changes, []);
      assert.match(caliber.note, /这是第一个版本/);
      assert.deepEqual(caliber.tables.map((table) => table.table), ["dwd_customer_contact"]);
      const summary = ((await (await fetch(`${plain.url}/console/api/services/sales.region.summary`, { headers: { cookie: "dsp_session=alice-token" } })).json()) as ServiceDetail).caliber;
      assert.equal(summary.bindings.every((binding) => binding.platform === undefined), true);
      assert.match(summary.note, /没有接语义平台，只比较版本之间/);
    } finally {
      await plain.close();
    }
  });
});
