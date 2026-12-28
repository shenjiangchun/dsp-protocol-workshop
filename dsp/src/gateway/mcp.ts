/**
 * MCP：为有资格的服务生成工具描述（名字、说明、入参结构、输出结构、只读标注），
 * 并把工具调用分发到与接口相同的执行路径，运行信息放在 _meta。
 *
 * 资格：服务已启用、有 mcp 暴露、协议事实允许（facts.mcpEligible：只读的 sql、formula、expr、render；
 * 含脚本、Cookie 透传、大模型、写操作、密钥凭据的服务不可）。
 */
import { DspError } from "../core/errors.ts";
import type { Caller, JsonValue, Principal } from "../core/types.ts";
import type { InputParamPlan, Plan } from "../protocol/plan.ts";
import type { ExposePlan } from "../protocol/plan.ts";
import { describeProduct } from "../runtime-contract.ts";
import type { CallRecord } from "../runtime-contract.ts";
import { deliver } from "./deliver.ts";
import type { Gateway } from "./handler.ts";
import { DEFAULT_STRING_MAX, parseBounds } from "./inputs.ts";

export type McpExposePlan = Extract<ExposePlan, { kind: "mcp" }>;

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonValue;
  outputSchema?: JsonValue;
  annotations: { readOnlyHint: true };
}

export interface McpInvokeResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  _meta: { runId: string; elapsedMs: number; truncated: boolean };
}

interface EligibleTool {
  serviceId: string;
  serviceName: string;
  version: number;
  plan: Plan;
  expose: McpExposePlan;
}

const DATERANGE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}\\s*,\\s*\\d{4}-\\d{2}-\\d{2}$|^last_\\d+_(days|months)$";
const FILE_SCHEMA: JsonValue = {
  type: "object",
  properties: {
    handle: { type: "string" },
    url: { type: "string" },
    name: { type: "string" },
    media: { type: "string" },
    size: { type: "number" },
    expiresAt: { type: "string" },
  },
};

function isRequired(param: InputParamPlan): boolean {
  return param.required && (param.defaultValue === undefined || param.defaultValue === "");
}

function scalarSchema(param: InputParamPlan, candidates: readonly string[] | undefined): Record<string, JsonValue> {
  const schema: Record<string, JsonValue> = {};
  const notes: string[] = [];
  switch (param.type) {
    case "integer":
      schema.type = "integer";
      break;
    case "number":
      schema.type = "number";
      break;
    case "boolean":
      schema.type = "boolean";
      break;
    case "date":
      schema.type = "string";
      schema.format = "date";
      break;
    case "daterange":
      schema.type = "string";
      schema.pattern = DATERANGE_PATTERN;
      notes.push("日期范围：YYYY-MM-DD,YYYY-MM-DD、last_N_days 或 last_N_months");
      break;
    default:
      schema.type = "string";
  }
  const { lo, hi } = parseBounds(param.range);
  if (param.type === "integer" || param.type === "number") {
    if (lo !== undefined) schema.minimum = lo;
    if (hi !== undefined) schema.maximum = hi;
  } else if (schema.type === "string") {
    schema.maxLength = hi ?? DEFAULT_STRING_MAX;
    if (lo !== undefined) schema.minLength = lo;
  }
  if (param.type === "enum" && candidates !== undefined) schema.enum = [...candidates];
  if (param.label !== undefined) notes.unshift(param.label);
  if (notes.length > 0) schema.description = notes.join("；");
  if (param.defaultValue !== undefined && param.defaultValue !== "") schema.default = param.defaultValue;
  return schema;
}

/** 由计划的 inputs 推出入参结构。candidates 是枚举入参的候选值。 */
export function inputSchemaOf(plan: Plan, candidates?: ReadonlyMap<string, readonly string[]>): JsonValue {
  const properties: Record<string, JsonValue> = {};
  for (const param of plan.inputs) {
    const scalar = scalarSchema(param, candidates?.get(param.name));
    properties[param.name] = param.multiple ? { type: "array", items: scalar } : scalar;
  }
  const required = plan.inputs.filter(isRequired).map((param) => param.name);
  return required.length > 0 ? { type: "object", properties, required } : { type: "object", properties };
}

/** 由 inline 输出推出输出结构。没有 inline 输出时返回 undefined。 */
export function outputSchemaOf(plan: Plan): JsonValue | undefined {
  const inline = plan.outputs.filter((output) => output.as === "inline");
  if (inline.length === 0) return undefined;
  const properties: Record<string, JsonValue> = {};
  for (const output of inline) {
    const shape = describeProduct(plan, output.from);
    properties[output.name] =
      shape.type === "table"
        ? { type: "array", items: { type: "object" } }
        : shape.type === "text"
          ? { type: "string" }
          : shape.type === "file"
            ? FILE_SCHEMA
            : {};
  }
  return { type: "object", properties };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class McpTools {
  private readonly gateway: Gateway;

  /** gateway 是与接口共用的执行路径。 */
  constructor(gateway: Gateway) {
    this.gateway = gateway;
  }

  /** 有资格的服务：已启用、有 mcp 暴露、协议事实允许。按服务标识排序后扫描，同名工具先到先得。 */
  private async eligible(): Promise<EligibleTool[]> {
    const source = this.gateway.source;
    const out: EligibleTool[] = [];
    const seen = new Set<string>();
    const services = [...(await source.listServices())].sort((a, b) => a.id.localeCompare(b.id));
    for (const service of services) {
      if (!service.enabled || service.activeVersion === undefined) continue;
      const record = await source.getVersion(service.id, service.activeVersion);
      const plan = record?.plan;
      if (record === undefined || plan === undefined || !plan.facts.mcpEligible) continue;
      for (const expose of plan.expose) {
        if (expose.kind !== "mcp" || seen.has(expose.tool)) continue;
        seen.add(expose.tool);
        out.push({ serviceId: service.id, serviceName: service.name, version: record.version, plan, expose });
      }
    }
    return out.sort((a, b) => a.expose.tool.localeCompare(b.expose.tool));
  }

  async describeTools(): Promise<McpToolDescriptor[]> {
    const tools = await this.eligible();
    const provider = this.gateway.enumValues;
    const candidates = new Map<string, readonly string[]>();
    if (provider !== undefined) {
      for (const tool of tools) {
        for (const param of tool.plan.inputs) {
          if (param.type !== "enum" || param.source === undefined || candidates.has(param.name)) continue;
          const values = await provider(param.source).catch(() => undefined);
          if (values !== undefined) candidates.set(param.name, [...values]);
        }
      }
    }
    return tools.map((tool) => {
      const descriptor: McpToolDescriptor = {
        name: tool.expose.tool,
        description: tool.expose.description ?? tool.serviceName,
        inputSchema: inputSchemaOf(tool.plan, candidates),
        annotations: { readOnlyHint: true },
      };
      const outputSchema = outputSchemaOf(tool.plan);
      if (outputSchema !== undefined) descriptor.outputSchema = outputSchema;
      return descriptor;
    });
  }

  /** 调用工具。走与接口相同的执行路径；运行信息放在 _meta。 */
  async invoke(toolName: string, args: Record<string, unknown>, principal: Principal): Promise<McpInvokeResult> {
    const tool = (await this.eligible()).find((candidate) => candidate.expose.tool === toolName);
    if (tool === undefined) {
      throw new DspError({
        code: "NOT_FOUND",
        message: `MCP 工具「${toolName}」不存在或没有资格`,
        hint: "只有已启用、有 mcp 暴露且只读的服务才会生成工具",
      });
    }
    if (principal.kind !== "caller") {
      throw new DspError({ code: "FORBIDDEN", message: "MCP 调用必须带调用者身份", hint: "每次 MCP 调用独立鉴权，由 MCP 适配器完成" });
    }
    const caller: Caller = principal.caller;
    const rawInputs = args ?? {};
    if (!isPlainObject(rawInputs)) {
      throw new DspError({ code: "INPUT", message: "工具入参必须是对象", hint: "入参放在 JSON 对象里，键是入参名" });
    }

    const started = this.gateway.now();
    const runId = this.gateway.newRunId();
    const note = (status: CallRecord["status"], steps: CallRecord["steps"], dbCalls: number, httpCalls: number, errorCode?: CallRecord["errorCode"]): void => {
      const ended = this.gateway.now();
      const record: CallRecord = {
        runId,
        serviceId: tool.serviceId,
        version: tool.version,
        trigger: "mcp",
        callerId: caller.id,
        status,
        startedAt: started.toISOString(),
        endedAt: ended.toISOString(),
        elapsedMs: ended.getTime() - started.getTime(),
        steps,
        dbCalls,
        httpCalls,
      };
      if (errorCode !== undefined) record.errorCode = errorCode;
      this.gateway.note(record);
    };

    try {
      const outcome = await this.gateway.run({
        serviceId: tool.serviceId,
        version: tool.version,
        plan: tool.plan,
        caller,
        rawInputs,
        trigger: "mcp",
        runId,
      });
      const delivered = await deliver({
        plan: tool.plan,
        outputs: outcome.outputs,
        artifacts: this.gateway.artifacts,
        files: this.gateway.files,
        ownerId: caller.id,
        now: () => this.gateway.now(),
        defaultTtlMs: this.gateway.downloadTtlMs,
        basePath: this.gateway.basePath ?? "",
      });
      const structured = delivered.kind === "json" && isPlainObject(delivered.value) ? delivered.value : {};
      const fresh = !outcome.cached;
      note("ok", fresh ? outcome.stepMeta : {}, fresh ? outcome.trace.dbCalls : 0, fresh ? outcome.trace.httpCalls : 0);
      return {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
        _meta: { runId, elapsedMs: outcome.elapsedMs, truncated: outcome.truncated },
      };
    } catch (err) {
      const code = err instanceof DspError ? err.code : "INTERNAL";
      note("error", {}, 0, 0, code);
      throw err;
    }
  }
}
