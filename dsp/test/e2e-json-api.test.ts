/**
 * 端到端：演示协议（真正的 XML）经真正的编译器保存、验收、激活，再经 HTTP、MCP、定时、调试四条入口调用。
 *
 * 数据源查询与数据权限是内存里的假端口，其余（注册表、网关、引擎、工具、验收、调度）都是真的。
 * HTTP 用例在本机 127.0.0.1 的临时端口上起服务，用完即关。
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { createDemoRuntime, DEMO_ACCOUNTS, DEMO_OWNER, DEMO_XML, deployDemos, startDemo } from "../src/adapters/demo.ts";
import type { DemoHandle } from "../src/adapters/demo.ts";
import type { Runtime } from "../src/adapters/runtime.ts";
import type { Principal } from "../src/core/types.ts";
import { ruleOf } from "../src/protocol/model.ts";

/** 两个演示协议的 XML：各大区销售汇总、调用它的各大区销售简报。 */
const [SUMMARY_XML = "", BRIEF_XML = ""] = DEMO_XML;
const SUMMARY = "sales.region.summary";
const BRIEF = "sales.region.brief";
const ALICE_COOKIE = { Cookie: "dsp_session=alice-token" };
const ATTAINMENT_12_MONTHS = 1.0886;

interface Item {
  region_code: string;
  amount: number;
  target: number;
  yoy: number;
  attainment: number;
}

const itemsOf = (body: string): Item[] => (JSON.parse(body) as { items: Item[] }).items;

/** alice 作为调用者：接口与 MCP 的身份。 */
const ALICE_CALLER: Principal = { kind: "caller", caller: { id: "alice", roles: [], isAdmin: true, credentials: {} } };

/** 某个输出（按引用名取）的表格行；取不到时断言失败。 */
function itemsOfProduct(outputs: Record<string, { value: unknown } | undefined>, ref: string): Item[] {
  const product = outputs[ref];
  assert.ok(product, `应有产物 ${ref}，实际有：${Object.keys(outputs).join(", ") || "无"}`);
  const table = product.value as { rows?: Item[] };
  assert.ok(Array.isArray(table.rows), `产物 ${ref} 应是表格`);
  return table.rows ?? [];
}

const opened: DemoHandle[] = [];

afterEach(async () => {
  for (const demo of opened.splice(0)) await demo.close();
});

/** 起一个只监听 127.0.0.1 临时端口的演示服务。 */
async function openDemo(): Promise<DemoHandle> {
  const demo = await startDemo({ port: 0 });
  opened.push(demo);
  return demo;
}

/** 一个装好演示协议、不起 HTTP 的运行期。 */
async function readyRuntime(): Promise<Runtime> {
  const runtime = createDemoRuntime();
  await deployDemos(runtime);
  return runtime;
}

describe("端到端：保存、验收与激活", () => {
  test("样例协议编译通过：没有问题，可以激活；密级是内部，创建人可自行激活", async () => {
    const runtime = createDemoRuntime();
    const saved = await runtime.save({ xml: SUMMARY_XML, actor: DEMO_OWNER });
    assert.equal(saved.serviceId, SUMMARY);
    assert.equal(saved.version, 1);
    assert.equal(saved.activatable, true);
    assert.deepEqual(saved.issues, []);
    const record = await runtime.registry.getVersion(SUMMARY, 1);
    assert.ok(record);
    assert.equal(record.state, "draft");
    assert.equal(record.plan?.facts.risk, "internal");
    assert.equal(record.plan?.facts.activation, "self");
    assert.equal(record.plan?.tests.length, 2);
  });

  test("激活时先跑验收用例；通过后生效，不写评审记录", async () => {
    const runtime = createDemoRuntime();
    const saved = await runtime.save({ xml: SUMMARY_XML, actor: DEMO_OWNER });
    const result = await runtime.activate(SUMMARY, saved.version, DEMO_OWNER);
    assert.equal(result.switched, true);
    const record = await runtime.registry.getVersion(SUMMARY, 1);
    assert.equal(record?.state, "active");
    assert.equal(record?.review, undefined);
  });

  test("验收用例不通过：不能激活，提示里列出失败的用例与原因", async () => {
    const runtime = createDemoRuntime();
    // 把“只看一个大区、近 6 个月：只有一行”改成要求两行。
    const xml = SUMMARY_XML.replace('rowsMin="1" rowsMax="1"', 'rowsMin="2" rowsMax="2"');
    const saved = await runtime.save({ xml, actor: DEMO_OWNER });
    assert.equal(saved.activatable, true, "验收是激活时才跑的");
    await assert.rejects(
      () => runtime.activate(SUMMARY, saved.version, DEMO_OWNER),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /验收用例未全部通过（2 个用例，1 个失败）/);
        const hint = (err as { hint?: string }).hint ?? "";
        assert.match(hint, /east-6-months：产物「summary」只有 1 行，期望至少 2 行/);
        return true;
      },
    );
    assert.equal((await runtime.registry.getVersion(SUMMARY, 1))?.state, "draft");
  });

  test("引用了没声明的入参：保存时就报 INPUT_REF，指出位置", async () => {
    const runtime = createDemoRuntime();
    const xml = SUMMARY_XML.replace("AND m.region_code = {{ inputs.region }}", "AND m.region_code = {{ inputs.regions }}");
    const saved = await runtime.save({ xml, actor: DEMO_OWNER });
    assert.equal(saved.activatable, false);
    const issue = saved.issues.find((candidate) => ruleOf(candidate) === "INPUT_REF");
    assert.ok(issue, `应有 INPUT_REF 问题，实际：${saved.issues.map((candidate) => candidate.message).join("；")}`);
    assert.equal(issue.path, "flow/step[@id='monthly']/sql");
    assert.match(issue.message, /inputs\.regions/);
  });
});

describe("端到端：HTTP 接口", () => {
  test("带入参：只看一个大区、近 6 个月，返回一行 JSON", async () => {
    const demo = await openDemo();
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary?months=6&region=east`, { headers: ALICE_COOKIE });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const items = itemsOf(await res.text());
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item);
    assert.equal(item.region_code, "east");
    // 达成率按统计期折算目标：看 6 个月与看 12 个月的结果应当接近，不该因为时间窗短就减半
    assert.ok(item.attainment > 0.8 && item.attainment < 1.3, `近 6 个月的达成率应与全年接近，实际 ${item.attainment}`);
  });

  test("默认入参：每个大区一行，按销售额从高到低，达成率在 1 附近", async () => {
    const demo = await openDemo();
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary`, { headers: ALICE_COOKIE });
    assert.equal(res.status, 200);
    const items = itemsOf(await res.text());
    assert.equal(items.length, 4);
    const amounts = items.map((item) => item.amount);
    assert.deepEqual(amounts, [...amounts].sort((a, b) => b - a));
    for (const item of items) {
      assert.ok(Math.abs(item.attainment - ATTAINMENT_12_MONTHS) < 0.001, `${item.region_code} 的达成率 ${item.attainment}`);
      assert.ok(item.yoy > 0 && item.yoy < 0.1, `同比 ${item.yoy}`);
    }
  });

  test("嵌套调用：简报服务调用已激活的汇总服务，取销售额前三的大区；被调服务单独记一条调用", async () => {
    const demo = await openDemo();
    const res = await fetch(`${demo.server.url}/v1/sales/region-brief`, { headers: ALICE_COOKIE });
    assert.equal(res.status, 200);
    const items = itemsOf(await res.text());
    assert.equal(items.length, 3);
    assert.deepEqual(items.map((item) => item.region_code), ["east", "south", "north"]);

    const calls = await demo.runtime.calls();
    const briefCall = calls.find((record) => record.serviceId === BRIEF && record.trigger === "api");
    assert.ok(briefCall);
    assert.equal(briefCall.dbCalls, 0, "简报服务自己不查库，查库发生在被调服务里");
    const nested = calls.find((record) => record.callerServiceId === BRIEF);
    assert.ok(nested, "被嵌套调用的服务应有自己的调用记录");
    assert.equal(nested.serviceId, SUMMARY);
    assert.equal(nested.version, 1);
    assert.equal(nested.trigger, "api");
    assert.equal(nested.callerId, "alice");
    assert.equal(nested.status, "ok");
    assert.equal(nested.dbCalls, 1, "同源关联并成一条 SQL（决策 D02）后汇总服务只查一次库");
    assert.equal(nested.runId, `${briefCall.runId}/1`);
  });

  test("入参越界：400，错误体带路径与取值范围", async () => {
    const demo = await openDemo();
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary?months=60`, { headers: ALICE_COOKIE });
    assert.equal(res.status, 400);
    const body = JSON.parse(await res.text()) as { error: { code: string; message: string; path: string } };
    assert.equal(body.error.code, "INPUT");
    assert.match(body.error.message, /months/);
    assert.equal(body.error.path, "inputs/param[@name='months']");
  });

  test("没带身份：401；bob 能调，写入他自己的调用记录", async () => {
    const demo = await openDemo();
    assert.equal((await fetch(`${demo.server.url}/v1/sales/region-summary`)).status, 401);
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary`, { headers: { Cookie: "dsp_session=bob-token" } });
    assert.equal(res.status, 200);
    assert.equal(itemsOf(await res.text()).length, 4);
    const record = (await demo.runtime.calls()).find((candidate) => candidate.serviceId === SUMMARY);
    assert.equal(record?.callerId, "bob");
    assert.equal(record?.trigger, "api");
  });

  test("停用后接口返回 409，不再执行", async () => {
    const demo = await openDemo();
    await demo.runtime.disable(SUMMARY, DEMO_OWNER);
    const res = await fetch(`${demo.server.url}/v1/sales/region-summary`, { headers: ALICE_COOKIE });
    assert.equal(res.status, 409);
    assert.match(await res.text(), /已禁用/);
    const failed = (await demo.runtime.calls()).find((record) => record.serviceId === SUMMARY);
    assert.equal(failed?.status, "error");
    assert.equal(failed?.errorCode, "CONFLICT");
  });
});

describe("端到端：MCP 工具、定时、调试", () => {
  test("MCP：已激活且只读的服务生成一个工具，调用走同一条执行路径", async () => {
    const runtime = await readyRuntime();
    const tools = await runtime.mcpTools.describeTools();
    const tool = tools.find((candidate) => candidate.name === "sales_region_summary");
    assert.ok(tool);
    assert.equal(tool.annotations.readOnlyHint, true);
    const schema = tool.inputSchema as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(schema.properties).sort(), ["months", "region"]);

    const invoked = await runtime.mcpTools.invoke("sales_region_summary", { months: 6, region: "east" }, ALICE_CALLER);
    const items = (invoked.structuredContent as { items: Item[] }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.region_code, "east");
    assert.equal(invoked.content[0]?.type, "text");
    assert.equal(typeof invoked._meta.runId, "string");
    assert.equal(invoked._meta.truncated, false);
    const record = (await runtime.calls()).find((candidate) => candidate.runId === invoked._meta.runId);
    assert.equal(record?.trigger, "mcp");
    assert.equal(record?.callerId, "alice");
  });

  test("MCP：入参不合法与工具不存在，都是带说明的异常", async () => {
    const runtime = await readyRuntime();
    await assert.rejects(() => runtime.mcpTools.invoke("sales_region_summary", { months: 0 }, ALICE_CALLER), /取值范围/);
    await assert.rejects(() => runtime.mcpTools.invoke("no_such_tool", {}, ALICE_CALLER), /不存在或没有资格/);
    await assert.rejects(
      () => runtime.mcpTools.invoke("sales_region_summary", {}, { kind: "owner", ownerId: "alice" }),
      /调用者身份/,
    );
  });

  test("定时：按 expose 里的入参跑当前生效版本，调用记录的触发方式是 schedule", async () => {
    const runtime = await readyRuntime();
    const run = await runtime.runScheduled(BRIEF, 0);
    assert.equal(run.status, "ok");
    assert.deepEqual(run.inputs, { months: 3 });
    assert.equal(itemsOfProduct(run.outputs, "top").length, 3);
    const record = (await runtime.calls()).find((candidate) => candidate.runId === run.runId);
    assert.equal(record?.trigger, "schedule");
    assert.equal(record?.callerId, DEMO_OWNER.id);
    // 被它调用的汇总服务也记一条，触发方式跟着调用方。
    const nested = (await runtime.calls()).find((candidate) => candidate.runId === `${run.runId}/1`);
    assert.equal(nested?.serviceId, SUMMARY);
    assert.equal(nested?.trigger, "schedule");
    assert.equal(nested?.callerServiceId, BRIEF);
  });

  test("调试运行：改过的协议不入库就能跑；有编译错误时给出全部问题；不记调用", async () => {
    const runtime = await readyRuntime();
    const debug = await runtime.runDebug({ xml: BRIEF_XML.replace('<limit count="3"/>', '<limit count="2"/>'), inputs: { months: 6 } });
    assert.equal(debug.protocolId, BRIEF);
    assert.equal(debug.status, "ok");
    assert.equal(debug.inputs.months, 6);
    assert.equal(itemsOfProduct(debug.outputs, "top").length, 2);
    assert.ok(!(await runtime.calls()).some((record) => record.trigger === "debug"));
    assert.ok(!(await runtime.calls()).some((record) => record.runId.endsWith("/1")), "调试里的嵌套调用也不记");
    assert.equal((await runtime.registry.listVersions(BRIEF)).length, 1);

    const broken = await runtime.runDebug({ xml: SUMMARY_XML.replace('from="monthly"', 'from="monthly,nope"') });
    assert.equal(broken.status, "invalid");
    assert.ok(broken.issues.length > 0);
    assert.ok(broken.issues.every((issue) => issue.message.length > 0));
  });

  test("统计：接口、MCP、定时的调用都计入，嵌套调用的也算在被调服务名下", async () => {
    const demo = await openDemo();
    await fetch(`${demo.server.url}/v1/sales/region-summary`, { headers: ALICE_COOKIE });
    await demo.runtime.mcpTools.invoke("sales_region_summary", {}, ALICE_CALLER);
    await demo.runtime.runScheduled(BRIEF, 0);
    const to = new Date();
    const stats = await demo.runtime.stats({ from: new Date(to.getTime() - 60_000).toISOString(), to: to.toISOString() });
    assert.equal(stats.calls, 4, "接口 1、MCP 1、定时 1，加上简报服务嵌套调用的汇总服务 1 次");
    const byService = Object.fromEntries(stats.byService.map((entry) => [entry.serviceId, entry]));
    assert.equal(byService[BRIEF]?.calls, 1);
    assert.equal(byService[SUMMARY]?.calls, 3);
  });
});

describe("端到端：演示账号", () => {
  test("演示只认两个账号，令牌是明显的假值", () => {
    assert.deepEqual(Object.keys(DEMO_ACCOUNTS).sort(), ["alice", "bob"]);
    assert.ok(Object.values(DEMO_ACCOUNTS).every((account) => /^[a-z]+-token$/.test(account.token)));
  });
});
