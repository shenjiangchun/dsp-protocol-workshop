// 引擎出口：执行入口 execute、上限 buildLimits、轨迹类型，以及引擎与工具之间的契约类型（types.ts）。
// 工具只依赖 ./types.ts；网关、注册表与监控从这里取 execute 与轨迹。

export * from "./types.ts";
export { SAMPLE_ROWS, execute } from "./executor.ts";
export type { ExecOptions, ExecResult } from "./executor.ts";
export { FEWER_STEPS_HINT, PUSH_DOWN_HINT, buildLimits, isTable } from "./limits.ts";
export type { RunStatus, RunTrace, TraceError, TracePrincipal } from "./trace.ts";
