/**
 * 网关的处理流程：路由匹配 → 取生效版本的计划 → 入站鉴权 → 入参校验 → 限流 → 缓存 → 执行 → 交付 → 记录调用。
 * 接口（handle）与 MCP（经 run）共用同一条执行路径。每次调用，不论成败，都向监控追加一条记录。
 */
import { randomUUID } from "node:crypto";
import { DspError } from "../core/errors.ts";
import type { Issue } from "../core/errors.ts";
import type { Caller, Trigger } from "../core/types.ts";
import type { ArtifactStore } from "../platform/ports.ts";
import { hashText, jsonDetail } from "../runtime-contract.ts";
import type { CallRecord } from "../runtime-contract.ts";
import { FileRegistry, contentDisposition, deliver } from "./deliver.ts";
import type { Delivered } from "./deliver.ts";
import { validateInputs } from "./inputs.ts";
import { acceptUpload, fileContextOf, UPLOAD_PATH } from "./upload.ts";
import { RouteCache, matchRoute, normalizePath } from "./router.ts";
import { canonical, collectRawInputs, decodePathSegment } from "./collect.ts";
import type { ApiRoute, RouteMatch } from "./router.ts";
import { ANONYMOUS_ID, DEFAULT_ANONYMOUS_RATE, DEFAULT_DOWNLOAD_TTL_MS, FILES_PREFIX, HEADERS, JSON_MEDIA } from "./types.ts";
import { errorResponse, GatewayError, isErrorCode, isRunOutcome, toDspError } from "./types.ts";
import { enqueueJob, jobStatusOf, recoverJobs as recoverJobsFrom } from "./async-jobs.ts";
import type { AsyncJobsGateway } from "./async-jobs.ts";
import { streamApi } from "./stream.ts";
import { handleEvent } from "./events.ts";
import type { EnumValuesProvider, GatewayOptions, GatewayOutput, GatewayRequest, GatewayResponse, RunFacts, RunOutcome, RunSpec, ServiceSource } from "./types.ts";

const NO_FACTS: RunFacts = { steps: {}, dbCalls: 0, httpCalls: 0 };
/** 一次接口请求的调用记录回调：runId、触发方式、结局与运行事实。 */
type RequestNote = (runId: string, trigger: Trigger, status: "ok" | "error", facts: RunFacts & { errorCode?: CallRecord["errorCode"]; cached?: boolean }) => void;

const DAY_STAMPS = new Map<string, Intl.DateTimeFormat>();

/** 某个时区里的当天，写成 YYYY-MM-DD。时区不合法时退到 UTC 的日期（编译期已经校验过，这里只是兜底）。 */
function dayStamp(now: Date, timeZone: string): string {
  let format = DAY_STAMPS.get(timeZone);
  try {
    if (format === undefined) {
      format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
      DAY_STAMPS.set(timeZone, format);
    }
    return format.format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

const ANONYMOUS: Caller = Object.freeze({
  id: ANONYMOUS_ID,
  roles: Object.freeze([]),
  isAdmin: false,
  credentials: Object.freeze({}),
});

function inputError(issues: readonly Issue[]): DspError {
  const first = issues[0];
  const hints = issues.flatMap((issue) => (issue.hint === undefined ? [] : [issue.hint]));
  return new DspError({
    code: "INPUT",
    message: issues.map((issue) => issue.message).join("；"),
    hint: hints.length === 0 ? undefined : hints.join("；"),
    path: first?.path,
    detail: jsonDetail({ issues: issues.map((issue) => ({ message: issue.message, path: issue.path ?? null })) }),
  });
}

export class Gateway {
  private readonly options: GatewayOptions;
  private readonly routes = new RouteCache();
  private readonly fileRegistry: FileRegistry;

  constructor(options: GatewayOptions) {
    this.options = options;
    this.fileRegistry = new FileRegistry(options.artifacts.links, this.now());
  }

  /** 产物库里文件的拥有者登记。 */
  get files(): FileRegistry {
    return this.fileRegistry;
  }

  get artifacts(): ArtifactStore {
    return this.options.artifacts;
  }

  /** 注册表来源。MCP 用它找有资格的服务。 */
  get source(): ServiceSource {
    return this.options.registry;
  }

  /** 枚举候选值提供者。 */
  get enumValues(): EnumValuesProvider | undefined {
    return this.options.enumValues;
  }

  get downloadTtlMs(): number {
    return this.options.downloadTtlMs ?? DEFAULT_DOWNLOAD_TTL_MS;
  }

  /** 反向代理给的前缀（宿主契约 DSP_BASE_PATH）；空串表示没有。 */
  get basePath(): string {
    return this.options.basePath ?? "";
  }

  now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  newRunId(): string {
    return (this.options.runId ?? randomUUID)();
  }

  /** 向监控追加一条调用记录。尽力而为，记录器出错不影响请求。 */
  note(record: CallRecord): void {
    if (this.options.recorder === undefined) return;
    try {
      this.options.recorder.record(record);
    } catch {
      // 记录调用是尽力而为。
    }
  }

  // ───────────── 接口入口 ─────────────

  async handle(req: GatewayRequest): Promise<GatewayOutput> {
    const method = req.method.trim().toUpperCase();
    const path = normalizePath(req.path);
    try {
      // 旧的下载链接装回内存表之后再处理请求，重启后紧接着来的下载不会误判成失效
      await this.fileRegistry.ready;
      if (method === "GET" && (path === FILES_PREFIX.slice(0, -1) || path.startsWith(FILES_PREFIX))) {
        return await this.serveFile(req, decodePathSegment(path.slice(FILES_PREFIX.length)));
      }
      if (method === "POST" && path === UPLOAD_PATH) {
        if (this.options.files === undefined) throw new DspError({ code: "INPUT", message: "文件入参未启用", hint: "装配时接上文件解析端口（GatewayOptions.files）" });
        return await acceptUpload({ req, auth: this.options.auth, artifacts: this.options.artifacts, files: this.fileRegistry, options: this.options.files, now: this.now() });
      }
      if (method === "GET" && path.startsWith("/dsp/jobs/")) {
        return await this.jobStatus(req, decodePathSegment(path.slice("/dsp/jobs/".length)) ?? "");
      }
      if (method === "POST" && path.startsWith("/dsp/events/")) {
        return await handleEvent(this.asyncGateway(), req, decodePathSegment(path.slice("/dsp/events/".length)) ?? "");
      }
      const matched = matchRoute(await this.routes.load(this.options.registry), method, path);
      if (matched === undefined) {
        throw new DspError({
          code: "NOT_FOUND",
          message: `接口不存在：${method} ${path}`,
          hint: "检查方法与路径是否与协议 expose 里声明的一致",
        });
      }
      if (matched.methodMismatch !== undefined) {
        return errorResponse(
          new DspError({
            code: "NOT_FOUND",
            message: `接口不支持方法 ${method}：${path}`,
            hint: `这个路径支持的方法：${matched.methodMismatch.join("、")}`,
          }),
          undefined,
          { Allow: matched.methodMismatch.join(", ") },
        );
      }
      if (matched.conflicts !== undefined) {
        throw new DspError({
          code: "CONFLICT",
          message: `多个服务声明了同一个接口 ${method} ${path}：${matched.conflicts.join("、")}`,
          hint: "停用或删除其中一个服务，或把它的接口路径改掉",
          detail: jsonDetail({ services: matched.conflicts }),
        });
      }
      return await this.serveApi(req, matched);
    } catch (err) {
      return errorResponse(toDspError(err));
    }
  }

  private async serveApi(req: GatewayRequest, matched: RouteMatch): Promise<GatewayOutput> {
    const { route, params } = matched;
    const started = this.now();
    const runId = this.newRunId();
    const headers: Record<string, string> = {};
    let caller: Caller | undefined;
    const note: RequestNote = (recordRunId, trigger, status, facts) => {
      const ended = this.now();
      const record: CallRecord = {
        runId: recordRunId,
        serviceId: route.serviceId,
        version: route.version,
        trigger,
        callerId: caller?.id ?? "",
        status,
        startedAt: started.toISOString(),
        endedAt: ended.toISOString(),
        elapsedMs: ended.getTime() - started.getTime(),
        steps: facts.steps,
        dbCalls: facts.dbCalls,
        httpCalls: facts.httpCalls,
      };
      if (facts.errorCode !== undefined) record.errorCode = facts.errorCode;
      if (facts.cached === true) record.cached = true;
      this.note(record);
    };

    try {
      if (!route.enabled) {
        throw new DspError({ code: "CONFLICT", message: `服务「${route.serviceName}」已禁用`, hint: "由服务负责人启用后再调用" });
      }
      caller = await this.authenticate(req, route);
      // Prefer: respond-async → 202 加任务号，执行在后台进行（决策 D132）
      const wantsAsync = (req.headers["prefer"] ?? "").toLowerCase().split(",").some((item) => item.trim() === "respond-async");
      if (wantsAsync) {
        if (this.options.jobStore === undefined) {
          throw new DspError({ code: "INPUT", message: "平台没有接异步任务存储，不支持 Prefer: respond-async", hint: "去掉 Prefer 头改成同步调用，或等平台接上任务存储" });
        }
        return await this.enqueue(matched, req, caller, headers, note);
      }
      // Accept: text/event-stream → SSE 逐步推执行事件（决策 D137，实现在 stream.ts）
      if ((req.headers["accept"] ?? "").toLowerCase().includes("text/event-stream")) {
        return streamApi({
          now: () => this.now(), newRunId: () => this.newRunId(), run: (spec) => this.run(spec),
          anonymousRate: () => this.options.policy.anonymousRate,
        }, matched, collectRawInputs(req, params, route.method), caller, headers, note);
      }
      const outcome = await this.run({
        serviceId: route.serviceId,
        version: route.version,
        plan: route.plan,
        caller,
        rawInputs: collectRawInputs(req, params, route.method),
        trigger: "api",
        runId,
        signal: req.signal,
        rate: route.expose.rate ?? (caller.id === ANONYMOUS_ID ? (this.options.policy.anonymousRate ?? DEFAULT_ANONYMOUS_RATE) : undefined),
        headers,
      });
      const delivered = await deliver({
        plan: route.plan,
        outputs: outcome.outputs,
        returns: route.expose.returns,
        artifacts: this.options.artifacts,
        files: this.fileRegistry,
        ownerId: caller.id,
        now: () => this.now(),
        defaultTtlMs: this.downloadTtlMs,
        basePath: this.options.basePath ?? "",
      });
      const response = this.toResponse(delivered, outcome, headers);
      const fresh = !outcome.cached;
      note(runId, "api", "ok", { steps: fresh ? outcome.stepMeta : {}, dbCalls: fresh ? outcome.trace.dbCalls : 0, httpCalls: fresh ? outcome.trace.httpCalls : 0, cached: outcome.cached });
      return response;
    } catch (err) {
      const dsp = toDspError(err);
      note(runId, "api", "error", { ...(dsp instanceof GatewayError ? (dsp.facts ?? NO_FACTS) : NO_FACTS), errorCode: dsp.code });
      return errorResponse(dsp, runId, headers);
    }
  }

  /** SSE 流式输出在 stream.ts（决策 D137）。 */

  /** 异步调用：校验过身份后先记任务，再在后台执行；发起方马上拿到 202 与任务号。实现在 async-jobs.ts。 */
  private async enqueue(matched: RouteMatch, req: GatewayRequest, caller: Caller, headers: Record<string, string>, note: RequestNote): Promise<GatewayResponse> {
    return enqueueJob(this.asyncGateway(), matched, collectRawInputs(req, matched.params, matched.route.method), caller, headers, note);
  }

  /** 任务状态：发起者与管理员可见。实现在 async-jobs.ts。 */
  private async jobStatus(req: GatewayRequest, jobId: string): Promise<GatewayResponse> {
    return jobStatusOf(this.asyncGateway(), req, jobId);
  }

  /** 重启对账（决策 D132）：running 的纯读任务重跑，含写操作的标 interrupted。实现在 async-jobs.ts。 */
  async recoverJobs(): Promise<number> {
    return recoverJobsFrom(this.asyncGateway());
  }

  private asyncGateway(): AsyncJobsGateway {
    return { options: this.options, now: () => this.now(), newRunId: () => this.newRunId(), run: (spec) => this.run(spec), note: (record) => this.note(record) };
  }  /** 入站鉴权：auth="sso" 经端口；auth="none" 要平台策略打开且协议事实允许匿名。 */
  private async authenticate(req: GatewayRequest, route: ApiRoute): Promise<Caller> {
    const scheme = route.expose.auth;
    if (scheme === "sso") {
      // 鉴权拦截器已经认过人（决策 D179）：直接复用，不再重复调鉴权端口
      if (req.authCaller !== undefined) { this.checkScopes(req.authCaller, route.expose.scopes); return req.authCaller; }
      let caller: Caller | null;
      try {
        caller = await this.options.auth.authenticate({ scheme: "sso", headers: req.headers, cookies: req.cookies });
      } catch (err) {
        throw new DspError({ code: "AUTH", message: "鉴权服务不可用", hint: "稍后重试；持续失败时联系平台管理员" }, { cause: err });
      }
      if (caller === null) {
        throw new DspError({ code: "AUTH", message: "未登录或登录已失效", hint: "先完成单点登录，再带上登录 Cookie 或 Authorization: Bearer 令牌" });
      }
      this.checkScopes(caller, route.expose.scopes);
      return caller;
    }
    if (scheme === "none") {
      if (!this.options.policy.anonymousAllowed) {
        throw new DspError({ code: "AUTH", message: "平台未开放匿名访问", hint: "匿名访问是全局开关，默认关闭；请带上登录信息" });
      }
      if (!route.plan.facts.anonymous) {
        throw new DspError({ code: "AUTH", message: "协议没有声明匿名访问", hint: "只有声明了匿名入站且满足条件的接口才能匿名调用" });
      }
      this.checkScopes(ANONYMOUS, route.expose.scopes);
      return ANONYMOUS;
    }
    throw new DspError({ code: "AUTH", message: `不支持的入站鉴权方式「${scheme}」`, hint: "第一版只支持 sso 与 none" });
  }

  private checkScopes(caller: Caller, scopes: readonly string[] | undefined): void {
    if (scopes === undefined || scopes.length === 0 || caller.isAdmin) return;
    if (!scopes.some((scope) => caller.roles.includes(scope))) {
      throw new DspError({ code: "FORBIDDEN", message: `缺少所需的权限范围：${scopes.join("、")}`, hint: "联系管理员授予相应角色" });
    }
  }

  // ───────────── 接口与 MCP 共用的执行路径 ─────────────

  /** 入参校验 → 限流 → 缓存 → 执行。失败时抛 DspError（带步骤运行信息），成功返回运行结果。 */
  async run(spec: RunSpec): Promise<RunOutcome> {
    const started = this.now();
    const runId = spec.runId ?? this.newRunId();
    const validation = await validateInputs(spec.plan.inputs, spec.rawInputs, {
      enumValues: this.options.enumValues,
      now: () => this.now(),
      timeZone: spec.plan.policies.tz,
      files: fileContextOf(this.options.files, this.fileRegistry, this.options.artifacts, spec, () => this.now()),
    });
    if (!validation.ok) throw inputError(validation.issues);

    if (spec.rate !== undefined) this.hitRate(spec);

    const cacheKey = this.cacheKeyFor(spec, validation.values);
    if (cacheKey !== undefined) {
      const hit = await this.cacheLookup(cacheKey);
      if (hit !== undefined) return { ...hit, runId, elapsedMs: this.elapsedSince(started), cached: true };
    }

    let result;
    try {
      result = await this.options.executor({
        plan: spec.plan,
        inputs: validation.values,
        principal: { kind: "caller", caller: spec.caller },
        trigger: spec.trigger,
        runId,
        requestId: spec.requestId ?? runId,
        signal: spec.signal,
        debug: false,
        onEvent: spec.onEvent,
        // 接口与 MCP 调用放行写步骤：能不能激活（含写须第二人）在注册表闸门把关
        allowWrites: true,
      });
    } catch (err) {
      throw new GatewayError(toDspError(err).toIssue(), undefined, err);
    }
    const facts: RunFacts = {
      steps: result.stepMeta ?? {},
      dbCalls: result.trace.dbCalls ?? 0,
      httpCalls: result.trace.httpCalls ?? 0,
    };
    if (result.trace.status !== "ok") {
      const error = result.trace.error;
      throw new GatewayError(
        {
          code: isErrorCode(error?.code) ? error.code : "INTERNAL",
          message: error?.message ?? `执行没有成功结束（${result.trace.status}）`,
          hint: error?.hint,
          path: error?.path,
          stepId: error?.stepId,
        },
        facts,
      );
    }

    const outcome: RunOutcome = {
      runId,
      elapsedMs: this.elapsedSince(started),
      truncated: Object.values(facts.steps).some((meta) => meta.truncated),
      cached: false,
      inputs: validation.values,
      outputs: result.outputs ?? {},
      stepMeta: facts.steps,
      trace: result.trace,
    };
    if (cacheKey !== undefined) {
      const ttlMs = spec.plan.policies.cacheTtlMs ?? 0;
      await this.options.cache.set(cacheKey, outcome, ttlMs).catch(() => undefined);
    }
    return outcome;
  }

  /** 限流键是“服务:调用者”。超过时报 RATE，带上应等待的时间。 */
  private hitRate(spec: RunSpec): void {
    const limit = spec.rate;
    if (limit === undefined) return;
    const decision = this.options.rateLimiter.hit(`${spec.serviceId}:${spec.caller.id}`, limit);
    if (spec.headers !== undefined) spec.headers[HEADERS.rateRemaining] = String(decision.remaining);
    if (decision.allowed) return;
    const retryAfterMs = decision.retryAfterMs ?? limit.windowMs;
    const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    throw new DspError(
      {
        code: "RATE",
        message: `调用过于频繁：每 ${Math.max(1, Math.round(limit.windowMs / 1000))} 秒最多 ${limit.count} 次，请约 ${seconds} 秒后重试`,
        hint: `等待 ${seconds} 秒后重试`,
        detail: jsonDetail({ retryAfterMs }),
      },
      undefined,
    );
  }

  /** 只有协议声明了缓存时长、结果不依赖调用者身份、结果是确定的、没有写操作、且没有下载类输出时才缓存。 */
  private cacheKeyFor(spec: RunSpec, inputs: Record<string, unknown>): string | undefined {
    const ttlMs = spec.plan.policies.cacheTtlMs;
    if (ttlMs === undefined || ttlMs <= 0 || spec.plan.facts.dependsOnCaller || spec.plan.facts.nondeterministic || spec.plan.facts.hasWrite) return undefined;
    if (spec.plan.outputs.some((output) => output.as === "download")) return undefined;
    // 用了相对时间（近 N 个月）的协议：跨了日期，同样的入参结果就不同，缓存按协议时区里的当天分开
    const day = spec.plan.facts.relativePeriod === true ? `:${dayStamp(this.now(), spec.plan.policies.tz)}` : "";
    return `dsp:cache:${spec.serviceId}:${spec.version}:${hashText(canonical(inputs))}${day}`;
  }

  private async cacheLookup(key: string): Promise<RunOutcome | undefined> {
    try {
      const hit: unknown = await this.options.cache.get<unknown>(key);
      return isRunOutcome(hit) ? hit : undefined;
    } catch {
      return undefined;
    }
  }

  private elapsedSince(started: Date): number {
    return Math.max(0, this.now().getTime() - started.getTime());
  }

  private toResponse(delivered: Delivered, outcome: RunOutcome, extra: Record<string, string>): GatewayResponse {
    const headers: Record<string, string> = {
      ...extra,
      [HEADERS.runId]: outcome.runId,
      [HEADERS.elapsed]: String(outcome.elapsedMs),
      [HEADERS.truncated]: outcome.truncated ? "true" : "false",
    };
    if (outcome.cached) headers[HEADERS.cache] = "hit";
    if (delivered.kind === "json") {
      return { status: 200, headers: { ...headers, "Content-Type": JSON_MEDIA }, body: JSON.stringify(delivered.value) };
    }
    if (delivered.kind === "redirect") {
      const body = JSON.stringify({ handle: delivered.handle, url: delivered.location, name: delivered.name });
      return {
        status: 302,
        headers: { ...headers, Location: delivered.location, "Content-Type": JSON_MEDIA, "Cache-Control": "no-store" },
        body,
      };
    }
    const contentHeaders: Record<string, string> = { ...headers, "Content-Type": delivered.media };
    if (delivered.filename !== undefined) contentHeaders["Content-Disposition"] = contentDisposition("inline", delivered.filename);
    // HTML 第一版不含脚本，内容安全策略为 default-src 'none'。
    if (/^text\/html/i.test(delivered.media)) contentHeaders["Content-Security-Policy"] = "default-src 'none'";
    return { status: 200, headers: contentHeaders, body: delivered.body };
  }

  // ───────────── 下载 ─────────────

  /** 下载：GET /dsp/files/{handle}。先鉴权，再校验调用者是拥有者或管理员，最后读出字节。 */
  private async serveFile(req: GatewayRequest, handle: string | undefined): Promise<GatewayResponse> {
    if (handle === undefined || handle === "") {
      throw new DspError({ code: "NOT_FOUND", message: "文件不存在", hint: "先调用带下载输出的接口拿到下载地址" });
    }
    const started = this.now();
    const runId = this.newRunId();
    let caller: Caller | null = req.authCaller ?? null;
    if (caller === null) {
      try {
        caller = await this.options.auth.authenticate({ scheme: "sso", headers: req.headers, cookies: req.cookies });
      } catch (err) {
        throw new DspError({ code: "AUTH", message: "鉴权服务不可用", hint: "稍后重试" }, { cause: err });
      }
    }
    if (caller === null) throw new DspError({ code: "AUTH", message: "未登录或登录已失效", hint: "下载前先完成单点登录" });
    const owned = this.fileRegistry.lookup(handle, this.now());
    if (owned === undefined) {
      throw new DspError({ code: "NOT_FOUND", message: "文件不存在或下载链接已失效", hint: "重新调用接口获取新的下载地址" });
    }
    if (!caller.isAdmin && caller.id !== owned.ownerId) {
      throw new DspError({ code: "FORBIDDEN", message: "只有文件的拥有者或管理员可以下载", hint: "下载链接与用户绑定，不能转给他人" });
    }
    const body = await this.options.artifacts.get({ handle: owned.handle, name: owned.name, media: owned.media, size: owned.size });
    return {
      status: 200,
      headers: {
        "Content-Type": owned.media,
        "Content-Disposition": contentDisposition("attachment", owned.name),
        "Cache-Control": "private, no-store",
        [HEADERS.runId]: runId,
        [HEADERS.elapsed]: String(this.elapsedSince(started)),
      },
      body,
    };
  }
}

