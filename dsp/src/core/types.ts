/**
 * 运行期的共享类型。所有模块都可以依赖这里，这里不依赖任何模块。
 */

/** 产物类型：表格、JSON、文本、文件。 */
export type ProductType = "table" | "json" | "text" | "file";

/** 任意 JSON 值。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** 文件在产物库里的引用。文件内容不进内存产物，只在交付时读取。 */
export interface FileRef {
  handle: string;
  name: string;
  media: string;
  size: number;
}

/** 一个产物。表格的 value 是 Table，文本的 value 是 string，文件的 value 是 FileRef。 */
export interface Product {
  name: string;
  type: ProductType;
  media?: string;
  value: unknown;
}

/** 步骤的运行信息，由运行器内置。不靠脚本拼。 */
export interface StepMeta {
  status: "ok" | "skipped" | "failed";
  rows: number | null;
  truncated: boolean;
  elapsedMs: number;
  attempts: number;
}

/** 调用者。credentials 是调用者出示的凭据（如登录 Cookie），绝不进日志与轨迹。 */
export interface Caller {
  id: string;
  roles: readonly string[];
  isAdmin: boolean;
  credentials: Readonly<Record<string, string>>;
}

/** 运行身份。接口与 MCP 是调用者，定时是服务负责人。 */
export type Principal = { kind: "caller"; caller: Caller } | { kind: "owner"; ownerId: string };

/** 触发方式。 */
export type Trigger = "api" | "mcp" | "schedule" | "debug" | "async" | "event";

/** 一次执行受哪些上限约束。 */
export interface Limits {
  timeoutMs: number;
  maxRowsPerSource: number;
  maxRowsInMemory: number;
  maxCells: number;
  maxBytes: number;
  maxDbCalls: number;
  maxHttpCalls: number;
  maxNodes: number;
  maxConcurrency: number;
}

/** 平台治理层面的默认上限。协议声明只能更严。 */
export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  timeoutMs: 60_000,
  maxRowsPerSource: 10_000,
  maxRowsInMemory: 50_000,
  maxCells: 1_000_000,
  maxBytes: 64 * 1024 * 1024,
  maxDbCalls: 8,
  maxHttpCalls: 16,
  maxNodes: 40,
  maxConcurrency: 8,
});

/** 数据敏感级别，由低到高。未分级的数据源默认按秘密处理。 */
export type RiskLevel = "low" | "internal" | "secret" | "confidential";

export const RISK_ORDER: Readonly<Record<RiskLevel, number>> = Object.freeze({ low: 0, internal: 1, secret: 2, confidential: 3 });

/** 取两个密级里更高的一个。 */
export function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}
