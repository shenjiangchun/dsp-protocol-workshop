/**
 * 页面调用控制台接口的封装。路径都相对于 /console/api/；401 时跳到登录页。
 * 宿主前缀（DSP_BASE_PATH）由页面入口注入的 window.__DSP_BASE__ 给出，所有请求与下载地址都带上它。
 */
import type {
  ActionView, AuditRow, CallPage, ConversationTurn, ConverseView, DebugView, DatasourceView, Draft, ErrorBody, FinishView, McpCallView, MonitorView,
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

/** 宿主前缀（DSP_BASE_PATH）；没有前缀时是空串。 */
export function basePathOf(): string {
  return (window as unknown as { __DSP_BASE__?: string }).__DSP_BASE__ ?? "";
}

/** 给站内绝对路径（/console/…、/dsp/…）加上宿主前缀。 */
export function withBase(path: string): string {
  return `${basePathOf()}${path}`;
}

function queryOf(query: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== "") params.set(key, String(value));
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

async function request<T>(method: "GET" | "POST", path: string, query?: Record<string, string | number | undefined>, body?: unknown): Promise<T> {
  const response = await fetch(withBase(`/console/api/${path}${queryOf(query ?? {})}`), {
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
  rename: (id: string, name: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/rename`, undefined, { name }),
  deleteService: (id: string): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/delete`, undefined, {}),
  deleteVersion: (id: string, version: number): Promise<ActionView<unknown>> => request("POST", `services/${encodeURIComponent(id)}/versions/${version}/delete`, undefined, {}),
  deleteTest: (id: string, version: number, name: string): Promise<ActionView<{ version: number }>> => request("POST", `services/${encodeURIComponent(id)}/tests/delete`, undefined, { version, name }),
  renameTest: (id: string, version: number, name: string, newName?: string, newLabel?: string): Promise<ActionView<{ version: number }>> => request("POST", `services/${encodeURIComponent(id)}/tests/rename`, undefined, { version, name, newName, newLabel }),
  runSchedule: (id: string, index?: number): Promise<ActionView<{ status: string; message?: string }>> => request("POST", `services/${encodeURIComponent(id)}/run-schedule`, undefined, { index }),
  /** 试调用：query 是查询串里的入参；body 是请求体里的入参（文件入参给 { handle }），给非 GET 的接口用。 */
  call: (path: string, query: Record<string, string>, method = "GET", body?: unknown): Promise<TryCallView> => request("POST", "call", undefined, { path, query, method, body }),
  debug: (xml: string, inputs: Record<string, unknown>): Promise<DebugView> => request("POST", "debug", undefined, { xml, inputs }),
  preview: (xml: string): Promise<PreviewView> => request("POST", "preview", undefined, { xml }),
  converse: (message: string, draft: Draft): Promise<ConverseView> => request("POST", "agent/converse", undefined, { message, draft }),
  /** 建服务的会话记录（决策 D156）：新到旧；可按服务筛选。 */
  history: (serviceId?: string): Promise<{ turns: ConversationTurn[] }> => request("GET", "agent/history", { serviceId }),
  /**
   * 流式对话（SSE）：生成过程中持续回调 handlers，最后以最终视图 resolve。
   * 事件：stage { stage, round }、text { text }、artifact { round, xml }、result { …ConverseView }、error { code, message, hint }。
   */
  converseStream: async (
    message: string,
    draft: Draft,
    handlers: {
      onStage?: (stage: string, round: number) => void;
      onText?: (text: string) => void;
      onThinking?: (text: string) => void;
      onArtifact?: (round: number, xml?: string) => void;
      /** 取消当前生成：中止这次 HTTP 请求（服务端随后取消这条命令）。 */
      signal?: AbortSignal;
    },
  ): Promise<ConverseView> => {
    const response = await fetch(withBase("/console/api/agent/converse"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({ message, draft }),
      ...(handlers.signal === undefined ? {} : { signal: handlers.signal }),
    });
    if (!response.ok || !response.body) {
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      const error = (parsed as ErrorBody | null)?.error;
      throw new ApiError(response.status, error?.code ?? "INTERNAL", error?.message ?? `请求失败（HTTP ${response.status}）`, error?.hint);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: ConverseView | undefined;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let at: number;
      while ((at = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const event = /(?:^|\n)event: ([^\n]*)/.exec(frame)?.[1];
        const data = /(?:^|\n)data: ([^\n]*)/.exec(frame)?.[1];
        if (data === undefined) continue;
        let payload: unknown = null;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        if (event === "stage" && handlers.onStage !== undefined) {
          const stage = payload as { stage: string; round: number };
          handlers.onStage(stage.stage, stage.round);
        } else if (event === "text" && handlers.onText !== undefined) {
          handlers.onText(String((payload as { text: string }).text));
        } else if (event === "thinking" && handlers.onThinking !== undefined) {
          handlers.onThinking(String((payload as { text: string }).text));
        } else if (event === "artifact" && handlers.onArtifact !== undefined) {
          const artifact = payload as { round: number; xml?: string };
          handlers.onArtifact(artifact.round, artifact.xml);
        } else if (event === "result") {
          result = payload as ConverseView;
        } else if (event === "error") {
          const error = payload as { code: string; message: string; hint?: string };
          throw new ApiError(200, error.code ?? "INTERNAL", error.message ?? "对话失败", error.hint);
        }
      }
    }
    if (result === undefined) throw new ApiError(200, "INTERNAL", "对话流提前结束，没有拿到结果", "重试一次");
    return result;
  },
  finish: (xml: string, fixed?: unknown, note?: string, draft?: Draft): Promise<FinishView> => request("POST", "agent/finish", undefined, { xml, fixed, note, draft }),
  /** 取消当前登录人正在生成的那条对话（不带 commandId 时取消会话里全部未完成的）。 */
  cancel: (commandId?: string): Promise<{ ok: boolean; commandId?: string; message: string }> => request("POST", "agent/cancel", undefined, commandId === undefined ? {} : { commandId }),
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
