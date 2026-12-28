/**
 * 网关：接口与 MCP 的入口。依赖方向：core、ports、protocol、registry 的类型 ← gateway。不依赖 engine 的实现。
 */
export type {
  CallRecorderPort,
  EnumValuesProvider,
  GatewayErrorBody,
  GatewayOptions,
  GatewayRequest,
  GatewayResponse,
  PlatformPolicy,
  RateLimit,
  RunOutcome,
  RunSpec,
  ServiceSource,
} from "./types.ts";
export {
  DEFAULT_ANONYMOUS_RATE,
  DEFAULT_DOWNLOAD_TTL_MS,
  ERROR_STATUS,
  errorResponse,
  FILES_PREFIX,
  GatewayError,
  HEADERS,
  JSON_MEDIA,
  toDspError,
} from "./types.ts";
export { Gateway } from "./handler.ts";
export { collectRawInputs } from "./collect.ts";
export { compilePath, matchPath, matchRoute, normalizePath, pathParamNames, RouteCache } from "./router.ts";
export type { ApiRoute, CompiledPattern, RouteMatch } from "./router.ts";
export { validateInputs } from "./inputs.ts";
export type { DateRange, ValidateOptions, ValidationOutcome } from "./inputs.ts";
export { McpTools, inputSchemaOf, outputSchemaOf } from "./mcp.ts";
export type { McpInvokeResult, McpToolDescriptor } from "./mcp.ts";
