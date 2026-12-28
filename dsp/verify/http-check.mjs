// 直连本机实例核对接口：页面的 JSON 接口、对外的数据接口、MCP 入口、静态页面。
// 用法：node verify/http-check.mjs [http://127.0.0.1:8787]；每项结论追加到 verify/http-results.jsonl。
// 脚本后半段会新建一个服务、停用再启用、回退一次版本，所以要在刚启动的实例上跑，版本号的断言才成立。
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = process.argv[2] ?? process.env.DSP_BASE ?? "http://127.0.0.1:8787";
const OUT = fileURLToPath(new URL("./http-results.jsonl", import.meta.url));
const API = `${BASE}/console/api`;

const results = [];
let cookie = "";

function record(name, ok, detail = "") {
  results.push({ name, ok, detail });
  appendFileSync(OUT, `${JSON.stringify({ at: new Date().toISOString(), name, ok, detail })}\n`);
  console.log(`${ok ? "✔" : "✘"} ${name}${detail === "" ? "" : `  — ${detail}`}`);
}

async function call(method, path, body, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (cookie !== "" && !options.anonymous) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path.startsWith("http") ? path : `${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie !== null && options.keepCookie !== false) cookie = setCookie.split(";")[0];
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, text, json, headers: res.headers };
}

const expect = (name, condition, detail = "") => record(name, Boolean(condition), detail);
const api = (method, path, body, options) => call(method, `${API}${path}`, body, options);

// ── 页面与入口 ──
const root = await call("GET", "/", undefined, { anonymous: true, keepCookie: false });
expect("根路径跳到控制台", root.status === 302 && root.headers.get("location") === "/console/", `${root.status} → ${root.headers.get("location")}`);
const page = await call("GET", "/console/", undefined, { anonymous: true, keepCookie: false });
expect("控制台入口页", page.status === 200 && /<html[\s\S]*协议工坊/.test(page.text) && /text\/html/.test(page.headers.get("content-type") ?? ""), `${page.status}，${page.text.length} 字节`);
const script = await call("GET", "/console/static/src/main.ts", undefined, { anonymous: true, keepCookie: false });
expect("页面脚本（TypeScript 即时擦除类型后下发）", script.status === 200 && /javascript/.test(script.headers.get("content-type") ?? "") && !/:\s*string\b/.test(script.text.split("\n")[0] ?? ""), `${script.status} ${script.headers.get("content-type")}`);

// ── 会话 ──
const anonymous = await api("GET", "/session", undefined, { anonymous: true });
expect("会话：没登录时给出账号列表，登录人为空", anonymous.status === 200 && anonymous.json?.user === null && anonymous.json?.accounts?.length === 3, `${anonymous.status}，${anonymous.json?.accounts?.length} 个演示账号`);
const anonymousList = await api("GET", "/services", undefined, { anonymous: true });
expect("未登录：业务接口回 401", anonymousList.status === 401, String(anonymousList.status));
const nobody = await api("POST", "/login", { userId: "nobody" }, { anonymous: true });
expect("登录：不存在的账号 400", nobody.status === 400 && /没有这个演示账号/.test(nobody.json?.error?.message ?? ""), String(nobody.status));
const login = await api("POST", "/login", { userId: "alice" }, { anonymous: true });
expect("登录：alice 拿到会话 Cookie", login.status === 200 && login.json?.user?.id === "alice" && cookie.startsWith("dsp_session="), `${login.status}，Cookie ${cookie.split("=")[0]}`);
const session = await api("GET", "/session");
expect("会话：带 Cookie 能取到登录人", session.status === 200 && session.json?.user?.name === "李敏", `${session.status}，${session.json?.user?.name}`);

// ── 列表与详情 ──
const datasources = await api("GET", "/datasources");
const tables = datasources.json?.datasources?.map((ds) => `${ds.id}:${ds.tables?.length}`) ?? [];
expect("数据源：两个，五张表", datasources.status === 200 && datasources.json?.datasources?.length === 2 && datasources.json?.datasources?.reduce((sum, ds) => sum + (ds.tables?.length ?? 0), 0) === 5, `${datasources.status}，${tables.join("、")}`);
const services = await api("GET", "/services");
const list = services.json?.services ?? services.json?.items ?? [];
// 脚本后半段会新建一个服务，所以这里只要求演示的四个都在
expect("服务列表：四个演示服务都在", services.status === 200 && ["sales.region.summary", "sales.region.brief", "customer.sales.rank", "customer.contact.detail"].every((id) => list.some((item) => item.id === id)), `${services.status}，共 ${list.length} 个：${list.map((item) => `${item.id}(${item.status})`).join("、")}`);
// 只靠嵌套调用别的服务、自己不查库的服务（如简报）不算在任何数据源名下，只在“全部”里出现
const crm = await api("GET", "/services?ds=dw_sales");
const crmList = crm.json?.services ?? [];
const expected = list.filter((item) => item.datasources?.includes("dw_sales")).map((item) => item.id).sort();
expect("服务列表：按数据源筛选只留直接用到的", crm.status === 200 && crmList.length >= 1 && crmList.length < list.length && JSON.stringify(crmList.map((item) => item.id).sort()) === JSON.stringify(expected), crmList.map((item) => item.id).join("、"));
const detail = await api("GET", "/services/sales.region.summary?version=2");
expect("详情：两大区销售汇总有 v1（历史）与 v2（生效）", detail.status === 200 && detail.json?.service?.activeVersion === 2 && detail.json?.versions?.map((item) => item.version).join(",") === "2,1", `${detail.status}，v${detail.json?.versions?.map((item) => `${item.version}${item.state}`).join(" v")}`);
expect("详情：步骤、入参、暴露方式、验收用例、依赖方齐全", ["steps", "inputs", "expose", "tests"].every((key) => (detail.json?.[key]?.length ?? 0) > 0) && detail.json?.dependents?.some((dep) => dep.serviceId === "sales.region.brief") === true, `步骤 ${detail.json?.steps?.length}、入参 ${detail.json?.inputs?.length}、用例 ${detail.json?.tests?.length}、依赖方 ${detail.json?.dependents?.length}`);
const missing = await api("GET", "/services/no.such");
expect("详情：不存在的服务 404", missing.status === 404 && missing.json?.error?.code === "NOT_FOUND", String(missing.status));

// ── 预览与调试 ──
const xml = detail.json?.xml ?? "";
const preview = await api("POST", "/preview", { xml });
expect("预览：现有协议编译无问题", preview.status === 200 && preview.json?.issues?.length === 0 && preview.json?.steps?.length === 3, `${preview.status}，问题 ${preview.json?.issues?.length}，步骤 ${preview.json?.steps?.length}`);
const debug = await api("POST", "/debug", { xml, inputs: { months: 6, region: "east" } });
expect("调试：近 6 个月华东区运行成功，一行结果", debug.status === 200 && debug.json?.status === "ok" && debug.json?.outputs?.[0]?.rowCount === 1, `${debug.status}，${debug.json?.status}，${debug.json?.outputs?.map((item) => `${item.name} ${item.rowCount} 行`).join("，")}`);
const invalid = await api("POST", "/debug", { xml, inputs: { months: 60 } });
expect("调试：入参越界不运行，并回显提交的入参", invalid.status === 200 && invalid.json?.status === "invalid" && invalid.json?.inputs?.months === 60 && /1 到 24/.test(invalid.json?.issues?.[0]?.hint ?? ""), `${invalid.json?.status}，${invalid.json?.issues?.[0]?.message}`);
// 把协议里对入参 months 的一处引用改成没声明的 month。演示协议的写法改过（相对时间、加法算式），按几种可能的写法找第一处能改的；
// 一种都找不到时照样记为未通过，并把情况写进结论，免得“没改坏”被当成“查不出”。
const REFERENCE_FORMS = ["inputs.months }}", "inputs.months + 12", "periodStart(\"month\", inputs.months)", "/ inputs.months,"];
const brokenForm = REFERENCE_FORMS.find((form) => xml.includes(form));
const broken = await api("POST", "/preview", { xml: brokenForm === undefined ? xml : xml.replace(brokenForm, brokenForm.replace("months", "month")) });
expect("预览：引用了没声明的入参，指出位置", brokenForm !== undefined && broken.json?.issues?.some((issue) => issue.code === "SEMANTIC" && /inputs\.month/.test(issue.message) && /flow\/step/.test(issue.path ?? "")) === true, `改的是「${brokenForm ?? "协议里没找到可改的入参引用"}」；${broken.json?.issues?.[0]?.message}（${broken.json?.issues?.[0]?.path}）`);

// ── 数据接口（网关） ──
const noAuth = await call("GET", "/v1/sales/region-summary", undefined, { anonymous: true });
expect("数据接口：没带身份 401", noAuth.status === 401, String(noAuth.status));
const full = await call("GET", "/v1/sales/region-summary");
const items = full.json?.items ?? [];
expect("数据接口：默认入参返回四大区，按销售额降序", full.status === 200 && items.length === 4 && items.every((item, index) => index === 0 || items[index - 1].amount >= item.amount) && /application\/json/.test(full.headers.get("content-type") ?? ""), `${full.status}，${items.map((item) => `${item.region_code}:${item.attainment}`).join(" ")}`);
const east = await call("GET", "/v1/sales/region-summary?months=6&region=east");
expect("数据接口：近 6 个月华东区一行", east.status === 200 && east.json?.items?.length === 1 && east.json?.items?.[0]?.region_code === "east" && east.headers.get("x-dsp-run-id") !== null, `${east.status}，运行号响应头 ${east.headers.get("x-dsp-run-id") === null ? "缺失" : "有"}`);
const badInput = await call("GET", "/v1/sales/region-summary?months=60");
expect("数据接口：入参越界 400，带路径", badInput.status === 400 && badInput.json?.error?.code === "INPUT" && /months/.test(badInput.json?.error?.path ?? ""), `${badInput.status}，${badInput.json?.error?.path}`);
const noRoute = await call("GET", "/v1/no/such");
expect("数据接口：没登记的路径 404", noRoute.status === 404, String(noRoute.status));
const brief = await call("GET", "/v1/sales/region-brief");
expect("数据接口：简报嵌套调用汇总，取前三", brief.status === 200 && brief.json?.items?.length === 3, `${brief.status}，${brief.json?.items?.map((item) => item.region_code).join("、")}`);

// ── MCP 入口 ──
const rpc = (message, options) => call("POST", "/mcp", message, options);
const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify", version: "1.0" } } });
expect("MCP：initialize 协商协议版本", init.status === 200 && init.json?.result?.protocolVersion === "2025-06-18" && init.json?.result?.capabilities?.tools !== undefined, `${init.status}，${init.json?.result?.protocolVersion}`);
const mcpAnonymous = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { anonymous: true });
expect("MCP：未登录 401", mcpAnonymous.status === 401, String(mcpAnonymous.status));
const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const tools = listed.json?.result?.tools ?? [];
expect("MCP：tools/list 列出有资格的只读服务", listed.status === 200 && tools.some((tool) => tool.name === "sales_region_summary") && tools.every((tool) => tool.annotations?.readOnlyHint === true), `${listed.status}，${tools.map((tool) => tool.name).join("、")}`);
const invoked = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 6, region: "east" } } });
expect("MCP：tools/call 与数据接口走同一条执行路径", invoked.status === 200 && invoked.json?.result?.content?.[0]?.type === "text" && invoked.json?.result?.structuredContent?.items?.length === 1 && typeof invoked.json?.result?._meta?.runId === "string", `${invoked.status}，运行号 ${invoked.json?.result?._meta?.runId ?? "缺失"}`);
const badCall = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sales_region_summary", arguments: { months: 0 } } });
expect("MCP：入参不合法，返回带说明的错误", badCall.json?.error !== undefined || badCall.json?.result?.isError === true, (badCall.json?.error?.message ?? badCall.json?.result?.content?.[0]?.text ?? "").slice(0, 60));
const unknownTool = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
expect("MCP：工具不存在，返回错误", unknownTool.json?.error !== undefined || unknownTool.json?.result?.isError === true, (unknownTool.json?.error?.message ?? "").slice(0, 60));
const unknownMethod = await rpc({ jsonrpc: "2.0", id: 6, method: "no/such" });
expect("MCP：未知方法 -32601", unknownMethod.json?.error?.code === -32601, String(unknownMethod.json?.error?.code));
const getMcp = await call("GET", "/mcp");
expect("MCP：GET 405", getMcp.status === 405, String(getMcp.status));
const batch = await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
expect("MCP：批量请求 400", batch.status === 400 && /批量/.test(batch.json?.error?.message ?? ""), `${batch.status}，${batch.json?.error?.message}`);
const note = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
expect("MCP：通知 202", note.status === 202, String(note.status));

// ── 创建到停用的整条链路（经接口） ──
const converse = await api("POST", "/agent/converse", { message: "客户活动汇总，统计最近 90 天", draft: { mods: {} } });
expect("智能体：一句话生成能编译的协议", converse.status === 200 && typeof converse.json?.xml === "string" && converse.json?.preview?.issues?.length === 0 && /离线规则版/.test(converse.json?.reply ?? ""), `${converse.json?.mode}，${converse.json?.preview?.steps?.length} 步`);
const finish = await api("POST", "/agent/finish", { xml: converse.json?.xml, fixed: { inputs: { days: 30 }, label: "近 30 天", rowsMin: 1, rowsMax: 500 }, draft: converse.json?.draft });
expect("完成：保存为新服务 v1", finish.status === 200 && finish.json?.serviceId === "crm.activity.summary" && finish.json?.version === 1, `${finish.status}，v${finish.json?.version}`);
const activated = await api("POST", "/services/crm.activity.summary/activate", { version: 1 });
expect("激活：验收用例通过后生效", activated.status === 200 && activated.json?.result?.switched === true, `${activated.status}，${activated.json?.message}`);
const newApi = await call("GET", "/v1/crm/activity-summary?days=60");
expect("数据接口：新建的服务立刻可以调", newApi.status === 200 && (newApi.json?.items?.length ?? 0) > 0, `${newApi.status}，${newApi.json?.items?.length} 行`);
const disabled = await api("POST", "/services/crm.activity.summary/disable", {});
const blocked = await call("GET", "/v1/crm/activity-summary?days=60");
expect("停用：接口回 409，不再执行", disabled.json?.result?.service?.enabled === false && blocked.status === 409 && /已禁用/.test(blocked.json?.error?.message ?? ""), `${blocked.status}，${blocked.json?.error?.message}`);
const enabled = await api("POST", "/services/crm.activity.summary/enable", {});
const again = await call("GET", "/v1/crm/activity-summary?days=60");
expect("启用：接口恢复 200", enabled.json?.result?.enabled === true && again.status === 200, String(again.status));
const schedule = await api("POST", "/services/sales.region.brief/run-schedule", {});
expect("定时：手动触发一次，运行成功", schedule.status === 200 && schedule.json?.result?.status === "ok", `${schedule.status}，${schedule.json?.message}`);
const rollback = await api("POST", "/services/sales.region.summary/rollback", {});
expect("回退：回到上一个兼容版本", rollback.status === 200 && rollback.json?.result?.version === 1, `${rollback.status}，${rollback.json?.message}`);
const logout = await api("POST", "/logout", {});
const afterLogout = await api("GET", "/services", undefined, { keepCookie: false });
expect("登出：会话失效，业务接口回 401", logout.status === 200 && afterLogout.status === 401, String(afterLogout.status));

// ── 监控、调用记录、审计 ──
const relogin = await api("POST", "/login", { userId: "bob" }, { anonymous: true });
const monitor = await api("GET", "/monitor?serviceId=sales.region.summary&range=7d");
expect("监控：按服务与时间范围统计，口径一致", relogin.status === 200 && monitor.json?.calls > 0 && monitor.json?.calls + monitor.json?.nestedCalls === (monitor.json?.byService?.[0]?.calls ?? -1), `${monitor.json?.calls} 对外 + ${monitor.json?.nestedCalls} 嵌套`);
const calls = await api("GET", "/calls?serviceId=sales.region.brief&limit=5");
expect("调用记录：带触发方式、步骤与嵌套说明", calls.json?.calls?.length > 0 && calls.json?.calls?.some((row) => row.steps?.length > 0) && /演示数据/.test(calls.json?.note ?? ""), `${calls.json?.calls?.length} 条`);
const audit = await api("GET", "/audit?limit=200");
expect("审计：刚才的激活、停用、启用、回退都有记录", ["activate", "disable", "enable", "rollback"].every((type) => audit.json?.audit?.some((event) => event.type === type)), `${audit.json?.audit?.length} 条`);
const forbidden = await api("POST", "/services/sales.region.brief/disable", {});
expect("权限：销售角色不能停用别人的服务 403", forbidden.status === 403, `${forbidden.status}，${forbidden.json?.error?.message}`);

const failed = results.filter((item) => !item.ok);
if (failed.length > 0) console.log("提示：版本号相关的几项只在刚启动的实例上成立；重启后再跑一遍。");
console.log(`\n${results.length - failed.length}/${results.length} 项通过${failed.length === 0 ? "" : `；未通过：${failed.map((item) => item.name).join("、")}`}`);
process.exit(failed.length === 0 ? 0 : 1);
