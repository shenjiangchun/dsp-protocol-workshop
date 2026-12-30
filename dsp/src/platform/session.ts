/**
 * 控制台会话（宿主契约）：登录、当前用户、登出。与 ports.ts 一样是协议平台的实现可以直接引用的契约文件。
 *
 * 控制台页面只认这个端口，演示账号与平台单点登录是同一种东西的两个实现：
 *   · 本机（platform/local/memory-ports.ts）：演示账号——按令牌认人、按账号名登录；
 *   · 内网（platform/intranet/auth.ts）：平台单点登录——只认 Cookie，不发 Cookie，登录与登出在平台的单点登录里完成。
 */
import type { AuthenticatorInput } from "./ports.ts";

export interface SessionUser {
  id: string;
  /** 显示名；没有时页面显示账号标识。 */
  name?: string;
  /** 头衔（如「数据分析师」）；没有时页面不显示头衔。 */
  title?: string;
  roles: readonly string[];
  isAdmin: boolean;
}

/** 控制台登录的入参：演示账号要一个 account 标识；单点登录实现用不上。 */
export interface SessionLoginInput {
  headers: Record<string, string>;
  cookies: Record<string, string>;
  account?: string;
}

export interface SessionPort {
  /** 从请求认出当前用户；认不出返回 null。 */
  currentUser(input: AuthenticatorInput): Promise<SessionUser | null>;
  /** 登录：返回用户与要下发的会话令牌。单点登录实现可以没有（平台自己发 Cookie）。 */
  login?(input: SessionLoginInput): Promise<{ user: SessionUser; token: string } | null>;
  /** 登出。单点登录实现可以没有（平台清会话）。 */
  logout?(input: AuthenticatorInput): Promise<void>;
}

// ───────────── 宿主契约的网络判断（与 ports.ts 同级的纯函数） ─────────────

/** 一个 IPv4 地址（可带 /前缀 的 CIDR）或 IPv6 地址（::1 这类精确写法）。 */
function parseIpEntry(entry: string): { kind: "v4"; base: number; prefix: number } | { kind: "v6"; exact: string } | undefined {
  const text = entry.trim();
  if (text.includes(":")) return { kind: "v6", exact: text };
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(text);
  if (match === null) return undefined;
  const octets = match.slice(1, 5).map((part) => Number(part ?? ""));
  if (octets.some((octet) => octet > 255)) return undefined;
  const prefix = match[5] === undefined ? 32 : Number(match[5]);
  if (prefix > 32) return undefined;
  const base = ((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
  return { kind: "v4", base: base >>> 0, prefix };
}

/**
 * 判断来源地址在不在可信反代清单里（宿主契约 DSP_TRUSTED_PROXIES：IP 或 CIDR 列表）。
 * 只有来源可信才采信转发头（X-Forwarded-Proto 等）、放开 MCP 的回环检查。
 */
export function isTrustedProxy(remoteAddress: string | undefined, trustedProxies: readonly string[]): boolean {
  if (remoteAddress === undefined || remoteAddress === "") return false;
  const entries = trustedProxies.map(parseIpEntry).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  for (const entry of entries) {
    if (entry.kind === "v6") {
      if (remoteAddress === entry.exact || remoteAddress.startsWith(entry.exact)) return true;
      continue;
    }
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(remoteAddress);
    if (match === null) continue;
    const octets = match.slice(1, 5).map((part) => Number(part ?? ""));
    if (octets.some((octet) => octet > 255)) continue;
    const value = (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>> 0;
    const mask = entry.prefix === 0 ? 0 : (0xffffffff << (32 - entry.prefix)) >>> 0;
    if ((value & mask) === (entry.base & mask)) return true;
  }
  return false;
}

/** 请求是否走 HTTPS：可信反代声明的 X-Forwarded-Proto=https（不可信来源的转发头不采信）。 */
export function isSecureRequest(input: { headers: Record<string, string> }, remoteAddress: string | undefined, trustedProxies: readonly string[]): boolean {
  const proto = Object.entries(input.headers).find(([name]) => name.toLowerCase() === "x-forwarded-proto")?.[1];
  if (proto !== undefined && isTrustedProxy(remoteAddress, trustedProxies)) return proto.split(",")[0]?.trim() === "https";
  return false;
}
