/**
 * 路由：从注册表取全部服务的生效版本，收集它们的 api 暴露，按方法与路径模式匹配。
 * 路径里的 `{入参名}` 匹配一段。已禁用的服务也在路由表里，命中后由处理流程报 CONFLICT。
 */
import type { ExposePlan, Plan } from "../protocol/plan.ts";
import type { ServiceRecord } from "../registry/types.ts";
import type { ServiceSource } from "./types.ts";

export type ApiExposePlan = Extract<ExposePlan, { kind: "api" }>;

export interface CompiledPattern {
  raw: string;
  segments: string[];
  params: string[];
}

export interface ApiRoute {
  serviceId: string;
  serviceName: string;
  version: number;
  enabled: boolean;
  method: string;
  expose: ApiExposePlan;
  plan: Plan;
  pattern: CompiledPattern;
}

export interface RouteMatch {
  route: ApiRoute;
  /** 路径参数，按入参名。 */
  params: Record<string, string>;
  /** 路径匹配但方法不对时，列出这个路径支持的方法。 */
  methodMismatch?: string[];
  /** 多个服务声明了同一个方法与路径时，列出这些服务的标识。 */
  conflicts?: string[];
}

const PARAM = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** 去掉查询串与片段，去掉末尾的斜杠，保证以斜杠开头。 */
export function normalizePath(path: string): string {
  const clean = (path.split("?", 1)[0] ?? path).split("#", 1)[0] ?? path;
  const trimmed = clean.length > 1 && clean.endsWith("/") ? clean.slice(0, -1) : clean;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/** 路径模式里绑定的入参名。 */
export function pathParamNames(pattern: string): string[] {
  return compilePath(pattern).params;
}

export function compilePath(pattern: string): CompiledPattern {
  const raw = normalizePath(pattern);
  const segments = raw === "/" ? [] : raw.slice(1).split("/");
  return {
    raw,
    segments,
    params: segments.filter((segment) => PARAM.test(segment)).map((segment) => segment.slice(1, -1)),
  };
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** 匹配一个路径。不匹配返回 undefined。路径段里的百分号编码会被解码。 */
export function matchPath(pattern: CompiledPattern, path: string): Record<string, string> | undefined {
  const raw = normalizePath(path);
  const segments = raw === "/" ? [] : raw.slice(1).split("/");
  if (segments.length !== pattern.segments.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const expected = pattern.segments[i];
    const actual = decodeSegment(segments[i] ?? "");
    if (expected === undefined || actual === undefined || actual === "") return undefined;
    if (PARAM.test(expected)) {
      params[expected.slice(1, -1)] = actual;
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return params;
}

/** 从全部服务的生效版本里收集 api 暴露。 */
export async function buildRoutes(source: ServiceSource, services?: ServiceRecord[]): Promise<ApiRoute[]> {
  const list = services ?? (await source.listServices());
  const routes: ApiRoute[] = [];
  for (const service of list) {
    if (service.activeVersion === undefined) continue;
    const record = await source.getVersion(service.id, service.activeVersion);
    const plan = record?.plan;
    if (record === undefined || plan === undefined) continue;
    for (const expose of plan.expose) {
      if (expose.kind !== "api") continue;
      routes.push({
        serviceId: service.id,
        serviceName: service.name,
        version: record.version,
        enabled: service.enabled,
        method: expose.method.toUpperCase(),
        expose,
        plan,
        pattern: compilePath(expose.path),
      });
    }
  }
  return routes.sort((a, b) => a.serviceId.localeCompare(b.serviceId) || a.expose.path.localeCompare(b.expose.path));
}

/** 按方法与路径找一个路由。 */
export function matchRoute(routes: readonly ApiRoute[], method: string, path: string): RouteMatch | undefined {
  const wanted = method.trim().toUpperCase();
  const hits: Array<{ route: ApiRoute; params: Record<string, string> }> = [];
  for (const route of routes) {
    const params = matchPath(route.pattern, path);
    if (params !== undefined) hits.push({ route, params });
  }
  const first = hits[0];
  if (first === undefined) return undefined;
  const byMethod = hits.filter((hit) => hit.route.method === wanted);
  if (byMethod.length === 0) {
    const allowed = [...new Set(hits.map((hit) => hit.route.method))].sort();
    return { route: first.route, params: first.params, methodMismatch: allowed };
  }
  const chosen = byMethod[0];
  if (chosen === undefined) return undefined;
  const services = [...new Set(byMethod.map((hit) => hit.route.serviceId))];
  return services.length > 1
    ? { route: chosen.route, params: chosen.params, conflicts: services }
    : { route: chosen.route, params: chosen.params };
}

/**
 * 路由表缓存：服务的修订号、生效版本、启用状态都没变时直接复用，变了才重新收集。
 */
export class RouteCache {
  private signature = "";
  private routes: ApiRoute[] = [];

  async load(source: ServiceSource): Promise<ApiRoute[]> {
    const services = await source.listServices();
    const signature = services
      .map((service) => `${service.id}:${service.revision}:${service.activeVersion ?? "-"}:${service.enabled ? 1 : 0}`)
      .sort()
      .join("|");
    if (signature !== this.signature) {
      this.routes = await buildRoutes(source, services);
      this.signature = signature;
    }
    return this.routes;
  }

  /** 清空缓存，下次一定重新收集。 */
  clear(): void {
    this.signature = "";
    this.routes = [];
  }
}
