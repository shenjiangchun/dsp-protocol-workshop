/**
 * 内网对接 · 凭据端口（CredentialPort）。对接进度：未对接。
 *
 * 协议里 http 步骤用 ref 引用凭据（如 secret:ERP_API_KEY、caller:cookie），运行时经这里按引用取值。
 * 平台事实（资料 C）：服务之间以最终用户身份调用，靠单点登录 Cookie 透传——caller:cookie 这类引用的值就是调用者的凭据
 * （在 req.context.principal 的 credentials 里），由鉴权端口放进去的。
 *
 * 要做的事：按 ref 取凭据，装成 ResolvedCredential（cookie、header 或 bearer）返回；取不到返回 null。
 * 值只在内存里短暂存在，不进日志、轨迹与调用记录。
 * 校验环境里的凭据引用清单（credentialSources）在 semantics.ts 里拼，两处的 ref 要对得上。
 */
import type { CredentialPort } from "../ports.ts";
import { notConnected } from "./not-connected.ts";

export const CREDENTIAL_SPEC = { port: "凭据（CredentialPort）", file: "credentials.ts", todo: "按引用取凭据：调用者透传的 Cookie，或平台登记的服务凭据" } as const;

export function createIntranetCredentialPort(): CredentialPort {
  return notConnected<CredentialPort>(CREDENTIAL_SPEC);
}
