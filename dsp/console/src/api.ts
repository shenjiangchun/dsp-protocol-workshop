/**
 * 页面调用控制台接口的封装。路径都相对于 /console/api/；401 时跳到登录页。
 */
import type {
  ActionView, AuditRow, CallPage, ConverseView, DebugView, DatasourceView, Draft, ErrorBody, FinishView, McpCallView, MonitorView,
  PreviewView, ServiceDetail, ServiceListItem, SessionView, SimilarView, TryCallView,
} from "../../src/adapters/console/types.ts";

export class ApiError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly status: number;

  constructor(status: number, code: string, message: string, hint?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

function queryOf(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

async function request<T>(method: "GET" | "POST", path: string, query?: Record<string, string | number | undefined>, body?: unknown): Promise<T> {
  const response = await fetch(`/console/api/${path}${queryOf(query ?? {})}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const error = (parsed as ErrorBody | null)?.error;
    throw new ApiError(response.status, error?.code ?? "INTERNAL", error?.message ?? `请求失败（HTTP ${response.status}）`, error?.hint);
  }
  return parsed as T;
}

export const api = {
  get: <T>(path: string, query?: Record<string, string | number | undefined>): Promise<T> => request<T>("GET", path, query),
  post: <T>(path: string, body?: unknown, query?: Record<string, string | number | undefined>): Promise<T> => request<T>("POST", path, query, body ?? {}),

  session: (): Promise<SessionView> => request<SessionView>("GET", "session"),
  login: (userId: string): Promise<{ user: SessionView["user"] }> => request("POST", "login", undefined, { userId }),
  logout: (): Promise<{ ok: true }> => request("POST", "logout", undefined, {}),
  datasources: (): Promise<{ datasources: DatasourceView[]; total: number }> => request("GET", "datasources"),
  services: (ds?: string): Promise<{ services: ServiceListItem[] }> => request("GET", "services", { ds }),
  service: (id: string, version?: number): Promise<ServiceDetail> => request("GET", `services/${encodeURIComponent(id)}`, { version }),
  activate: (id: string, version: number, acceptBreaking = false, expectedHash?: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/activate`, undefined, { version, acceptBreaking, expectedHash }),
  disable: (id: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/disable`, undefined, {}),
  enable: (id: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/enable`, undefined, {}),
  rollback: (id: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/rollback`, undefined, {}),
  runSchedule: (id: string, index?: number): Promise<ActionView<{ status: string; message?: string }>> => request("POST", `services/${encodeURIComponent(id)}/run-schedule`, undefined, { index }),
  /** 试调用：query 是查询串里的入参；body 是请求体里的入参（文件入参给 { handle }），给非 GET 的接口用。 */
  call: (path: string, query: Record<string, string>, method = "GET", body?: unknown): Promise<TryCallView> => request("POST", "call", undefined, { path, query, method, body }),
  debug: (xml: string, inputs: Record<string, unknown>): Promise<DebugView> => request("POST", "debug", undefined, { xml, inputs }),
  preview: (xml: string): Promise<PreviewView> => request("POST", "preview", undefined, { xml }),
  converse: (message: string, draft: Draft): Promise<ConverseView> => request("POST", "agent/converse", undefined, { message, draft }),
  finish: (xml: string, fixed?: unknown, note?: string, draft?: Draft): Promise<FinishView> => request("POST", "agent/finish", undefined, { xml, fixed, note, draft }),
  /** 和这段协议相似的已有服务（重复识别）。协议放请求体：查询串装不下几 KB 的协议。 */
  similar: (xml: string): Promise<{ similar: SimilarView[] }> => request("POST", "services/similar", undefined, { xml }),
  calls: (query: Record<string, string | number | undefined>): Promise<CallPage> => request("GET", "calls", query),
  monitor: (query: Record<string, string | number | undefined>): Promise<MonitorView> => request("GET", "monitor", query),
  audit: (query: Record<string, string | number | undefined>): Promise<{ audit: AuditRow[] }> => request("GET", "audit", query),
  mcpTools: (): Promise<{ tools: Array<{ name: string; description: string; serviceId: string; inputSchema: unknown }> }> => request("GET", "mcp/tools"),
  mcpCall: (tool: string, args: Record<string, unknown>): Promise<McpCallView> => request("POST", "mcp/call", undefined, { tool, args }),
};

/** 把接口抛出的错误变成一句话（带提示）。 */
export function describeError(err: unknown): { title: string; hint?: string; code: string } {
  if (err instanceof ApiError) return { title: err.message, hint: err.hint, code: err.code };
  return { title: err instanceof Error ? err.message : String(err), code: "UNKNOWN" };
}
