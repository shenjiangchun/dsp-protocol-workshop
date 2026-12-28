// MCP 桥接：把下游 MCP 服务上的工具变成内核认识的平台工具。
// 语义资产的检索工具都在语义管理平台的 MCP 服务上（资料 F 组）。
// 过一道桥、不直接交给 SDK 的原因：门禁与能力集要看到同一张工具表，工具要声明自己的效果，
// 调用时还要带上运行作用域里的东西（例如单点登录 Cookie 的透传，资料 C2）。
// 这些工具全是检索，没有副作用，所以效果一律是 read；不在已知清单里的 MCP 工具不桥接——效果不明的工具不能默认放行。

import type { CallToolResult, McpFetch, McpTransport } from "@earendil-works/pi-mcp";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { PlatformTool } from "../pi/tools.ts";
import { currentRunScope, type RunScope } from "../run/scope.ts";

/**
 * 已知的只读检索工具（资料 F5）。平台新增检索工具时在这里登记；
 * 有副作用的 MCP 工具（写入、发布、激活）不登记，它们要各自写成带效果声明的平台工具。
 */
export const READONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "term_search",
  "metric_search",
  "table_metadata_retrieval",
  "field_metadata_retrieval",
  "enum_search",
  "universal_retrieval",
  "graph_term_indicator_search",
]);

export type McpServerSpec =
  | { id: string; transport: "streamable-http"; url: string; headers?: Record<string, string> }
  | { id: string; transport: "stdio"; command: string; args?: readonly string[]; cwd?: string; env?: Record<string, string> };

export interface McpBridgeOptions {
  /** 每次请求附加的头，从运行作用域里取。不在任何运行之内时不附加。 */
  headersFor?: (scope: RunScope) => Record<string, string> | undefined;
  requestTimeoutMs?: number;
  /** 自定义 fetch：测试或走代理时用。 */
  fetch?: McpFetch;
}

/** 把运行作用域里的委托凭据变成请求头：单点登录 Cookie 原样透传，与平台 MCP 网关的做法一致。 */
export const delegationHeaders = (scope: RunScope): Record<string, string> | undefined => {
  const cookie = scope.delegation?.cookie;
  return cookie ? { Cookie: cookie } : undefined;
};

export class McpBridge {
  private readonly options: McpBridgeOptions;
  private readonly clients = new Map<string, McpClient>();

  constructor(options: McpBridgeOptions = {}) {
    this.options = options;
  }

  /** 连上全部服务。任何一个连不上就抛错：少了一个服务就不该带着不全的工具开工。 */
  async connect(servers: readonly McpServerSpec[], transportFor?: (spec: McpServerSpec) => McpTransport): Promise<void> {
    for (const spec of servers) {
      const client = new McpClient({ name: "keel", version: "0.1.0", requestTimeoutMs: this.options.requestTimeoutMs });
      await client.connect(transportFor ? transportFor(spec) : this.openTransport(spec));
      this.clients.set(spec.id, client);
    }
  }

  /** 列出各服务上已知的只读检索工具，变成平台工具。重名的工具先连上的那个说了算。 */
  async tools(): Promise<PlatformTool[]> {
    const tools: PlatformTool[] = [];
    const seen = new Set<string>();
    for (const client of this.clients.values()) {
      for (const tool of await client.listTools()) {
        if (!READONLY_MCP_TOOLS.has(tool.name) || seen.has(tool.name)) continue;
        seen.add(tool.name);
        tools.push(this.asPlatformTool(client, tool));
      }
    }
    return tools;
  }

  async close(): Promise<void> {
    for (const client of this.clients.values()) await client.close().catch(() => undefined);
    this.clients.clear();
  }

  private openTransport(spec: McpServerSpec): McpTransport {
    if (spec.transport === "stdio") {
      return new StdioTransport({ command: spec.command, args: spec.args, cwd: spec.cwd, env: spec.env });
    }
    const delegate = this.options.fetch ?? ((input: string | URL, init?: RequestInit) => fetch(input, init));
    const headersFor = this.options.headersFor;
    return new StreamableHttpTransport({
      url: spec.url,
      headers: spec.headers,
      // 请求头按当时的运行解析：同一个连接服务多个运行，各带各的身份。
      fetch: (input, init) => {
        const scope = currentRunScope();
        const extra = scope && headersFor ? headersFor(scope) : undefined;
        if (!extra) return delegate(input, init);
        const headers = new Headers(init?.headers);
        for (const [name, value] of Object.entries(extra)) headers.set(name, value);
        return delegate(input, { ...init, headers });
      },
    });
  }

  private asPlatformTool(client: McpClient, tool: { name: string; title?: string; description?: string; inputSchema: Record<string, unknown> }): PlatformTool {
    const timeoutMs = this.options.requestTimeoutMs;
    return {
      descriptor: { name: tool.name, effect: "read" },
      label: tool.title ?? tool.name,
      description: tool.description ?? tool.name,
      // MCP 的参数模式本来就是 JSON Schema，SDK 的校验认任何 JSON Schema。
      parameters: tool.inputSchema as PlatformTool["parameters"],
      execute: async (args, { signal }) => {
        const result = await callSafely(client, tool.name, args, signal, timeoutMs);
        const text = result.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text)
          .join("\n");
        if (result.isError) return { content: [{ type: "text", text }], isError: true, details: {} };
        return text;
      },
    };
  }
}

/** 下游报错也让模型看到：工具错误作为结果交回，模型能换办法；传输层的失败原样抛出。 */
async function callSafely(client: McpClient, name: string, args: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number | undefined): Promise<CallToolResult> {
  try {
    return await client.callTool(name, args, { signal: signal ?? undefined, timeoutMs });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `工具 ${name} 调用失败：${message}` }], isError: true };
  }
}

/** 语义工具在平台上的落点（资料 E1、F5）。“没有”的两项如实写明：平台没有现成入口。 */
export const SEMANTIC_TOOL_SOURCES: ReadonlyArray<{ tool: string; status: "有" | "部分" | "没有"; entry: string; note: string }> = [
  { tool: "term_search", status: "有", entry: "知识库 MCP term_search", note: "" },
  { tool: "metric_search", status: "有", entry: "知识库 MCP metric_search", note: "带计算式、关联表与业务域" },
  { tool: "table_metadata_retrieval", status: "有", entry: "知识库 MCP table_metadata_retrieval", note: "" },
  { tool: "field_metadata_retrieval", status: "有", entry: "知识库 MCP field_metadata_retrieval", note: "字段、注释、密级" },
  { tool: "enum_search", status: "部分", entry: "知识库 MCP enum_search", note: "只有枚举值，不是数据的样例值" },
  { tool: "universal_retrieval", status: "有", entry: "知识库 MCP universal_retrieval", note: "统一检索入口，支持分页" },
  { tool: "graph_term_indicator_search", status: "部分", entry: "图谱 MCP graph_term_indicator_search", note: "术语与指标的图谱关系；列级 JOINABLE 边没有专门入口" },
  { tool: "find_join_path", status: "没有", entry: "", note: "JOINABLE 边在 ukf_edge_t 里，没有 MCP 或 HTTP 入口" },
  { tool: "compile_metric", status: "没有", entry: "", note: "没有指标到 SQL 的编译器，只有 metric_card.example_sql" },
  { tool: "explain_sql", status: "没有", entry: "", note: "两个仓库都没有 EXPLAIN" },
  { tool: "list_datasources", status: "有", entry: "TS connections.ts / listEnabled()", note: "" },
  { tool: "dry_run_sql", status: "有", entry: "TS dataSourceService.queryReadOnly", note: "只读事务，一万行、六十秒上限，超限静默截断" },
];
