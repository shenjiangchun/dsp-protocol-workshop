/**
 * 控制台的总路由：页面、页面接口、MCP 入口自己处理，其余交给运行期的网关（数据服务的接口与文件下载）。
 *
 *   /                     → 跳到 /console/
 *   /console/…            → 页面（console/ 目录）与 /console/api/ 下的 JSON 接口
 *   /mcp                  → JSON-RPC 2.0（Streamable HTTP：POST 按 Accept 回 JSON 或 SSE，GET 开事件流）
 *   /demo-api/…           → 演示用的「外部系统接口」：给协议里的 http 步骤经真实出站客户端调用
 *   其余                  → runtime.gateway（/v1/… 的服务接口、/dsp/files/…）
 */
import type { GatewayLike } from "../http-server.ts";
import type { GatewayOutput } from "../../gateway/types.ts";
import type { GatewayRequest, GatewayResponse } from "../../gateway/types.ts";
import { JSON_MEDIA } from "../../gateway/types.ts";
import { handleApi } from "./api.ts";
import { authGuard } from "./auth-guard.ts";
import { handleDemoApi } from "./demo-api.ts";
import { handleMcp } from "./mcp-http.ts";
import type { McpTransportOptions } from "./mcp-http.ts";
import { serveFront } from "./static.ts";
import type { ConsoleState } from "./state.ts";

const page = (status: number, message: string): GatewayResponse => ({
  status,
  headers: { "Content-Type": JSON_MEDIA, "Cache-Control": "no-store" },
  body: JSON.stringify({ error: { code: status === 404 ? "NOT_FOUND" : "INPUT", message } }),
});

export interface ConsoleGatewayOptions {
  /** MCP 传输的选项（如事件流的保活间隔）；不给用默认值。 */
  mcp?: McpTransportOptions;
}

export function createConsoleGateway(state: ConsoleState, options: ConsoleGatewayOptions = {}): GatewayLike {
  return {
    async handle(req: GatewayRequest): Promise<GatewayOutput> {
      // 宿主前缀（DSP_BASE_PATH）：先剥掉，下游的路径判断全部按无前缀的写法
      const base = state.basePath;
      let path = req.path;
      if (base !== "") {
        if (path === base) path = "/";
        else if (path.startsWith(`${base}/`)) path = path.slice(base.length);
        else return page(404, `路径不存在：${req.path}`);
      }
      const request: GatewayRequest = path === req.path ? req : { ...req, path };
      const home = `${base}/console/`;
      if (path === "/") return { status: 302, headers: { Location: home }, body: "" };
      // 鉴权拦截器（决策 D179）：演示登录开关打开时跳过；其余按 Cookie 认人，认不出 401（页面与登录入口不拦）
      const guard = await authGuard(state, request);
      if (guard.deny !== undefined) return guard.deny;
      const authed: GatewayRequest = guard.caller === undefined ? request : { ...request, authCaller: guard.caller };
      if (path === "/console" || path.startsWith("/console/")) {
        if (path.startsWith("/console/api/") || path === "/console/api") return handleApi(state, authed);
        if (path === "/console" || path === "/console/") return (await serveFront("/console/", { basePath: base, mode: state.platform?.mode })) ?? page(500, "页面入口 index.html 不存在");
        if (path.startsWith("/console/static/")) return (await serveFront(path)) ?? page(404, `页面文件不存在：${path}`);
        return page(404, `路径不存在：${path}`);
      }
      if (path === "/mcp") {
        const cookieAuth = state.demoLogin === true ? undefined : state.cookieAuth;
        return handleMcp(state.runtime, authed, { ...options.mcp, trustProxy: state.trustProxy, trustedProxies: state.trustedProxies, ...(cookieAuth === undefined ? {} : { cookieAuth }) });
      }
      if (path.startsWith("/demo-api/")) return handleDemoApi(authed);
      return state.runtime.gateway.handle(authed);
    },
  };
}
