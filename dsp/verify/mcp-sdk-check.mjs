// 用官方 @modelcontextprotocol/sdk 的 Streamable HTTP 客户端连本机控制台的 /mcp：握手、列工具、调工具、断开。
import { appendFileSync, writeFileSync } from "node:fs";
const sdkRoot = "file:///C:/tmp/zc_mcp_sdk/node_modules/@modelcontextprotocol/sdk/dist/esm/";
const { Client } = await import(sdkRoot + "client/index.js");
const { StreamableHTTPClientTransport } = await import(sdkRoot + "client/streamableHttp.js");
const { startConsole } = await import("file:///C:/低代码agent数据服务/dsp/src/adapters/console/index.ts");

const results = [];
const record = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "✔" : "✘"} ${name}${detail ? "  — " + detail : ""}`); };
const handle = await startConsole({ history: false, port: 0 });
try {
  const transport = new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`), { requestInit: { headers: { Cookie: "dsp_session=alice-token" } } });
  const client = new Client({ name: "dsp-interop-check", version: "1.0.0" });
  const connected = await client.connect(transport).then(() => true, (err) => { record("官方 SDK 握手（initialize）", false, String(err)); return false; });
  if (connected) {
    const version = client.getServerVersion();
    record("官方 SDK 握手（initialize）", true, `服务端 ${version?.name} ${version?.version}，协议 ${transport.protocolVersion ?? "?"}`);
    const tools = await client.listTools().then((r) => r.tools, (err) => { record("tools/list", false, String(err)); return []; });
    if (tools.length > 0) record("tools/list", tools.some((t) => t.name === "customer_sales_rank"), `${tools.length} 个工具：${tools.map((t) => t.name).join("、")}`);
    const called = await client.callTool({ name: "customer_sales_rank", arguments: { topN: 3 } }).then((r) => r, (err) => err);
    const text = typeof called === "object" && called !== null && "content" in called ? JSON.stringify(called.content).slice(0, 300) : String(called);
    record("tools/call customer_sales_rank topN=3", !(called instanceof Error) && !called?.isError, text);
    const second = await client.callTool({ name: "sales_region_summary", arguments: { region: "east", months: 6 } }).then((r) => r, (err) => err);
    record("tools/call 第二个工具", !(second instanceof Error) && !second?.isError, JSON.stringify(second?.content ?? second).slice(0, 200));
    const bad = await client.callTool({ name: "no_such_tool", arguments: {} }).then((r) => r, (err) => err);
    record("调用不存在的工具：按 JSON-RPC 错误返回", bad instanceof Error || bad?.isError === true, (bad instanceof Error ? bad.message : JSON.stringify(bad.content)).slice(0, 200));
  }
  // 未登录
  await transport.close();
  await client.close();
  // 未登录：握手就要 401
  const anon = new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`));
  const anonClient = new Client({ name: "anon", version: "1.0.0" });
  const anonError = await anonClient.connect(anon).then(() => "", (err) => String(err));
  record("未登录的客户端握不上手", anonError.includes("未登录"), anonError.slice(0, 120));
} finally {
  await handle.close();
}
writeFileSync("C:/低代码agent数据服务/dsp/verify/mcp-sdk-results.json", JSON.stringify({ at: new Date().toISOString(), sdk: "1.32.3", results }, null, 2));
console.log(`\n官方 SDK 互通：${results.filter((r) => r.ok).length}/${results.length} 项通过`);
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
