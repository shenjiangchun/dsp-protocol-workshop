/**
 * 内存版端口与存储的工厂。本机开发、测试、演示用；联调时换成平台适配器，领域代码不变。
 * 数据都在进程内存里，进程重启即丢失。限流、缓存、产物库都接受注入的时钟，测试里可以拨快。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { DspError } from "../../core/errors.ts";
import type { Caller, FileRef } from "../../core/types.ts";
import type {
  ArtifactStore,
  Authenticator,
  CachePort,
  DownloadLink,
  JobRecord,
  JobStore,
  RateDecision,
  RateLimiter,
  ScheduleLease,
  ScheduledJob,
  SchedulerPort,
} from "../ports.ts";
import type { SessionPort } from "../session.ts";
import { SESSION_COOKIE, presentedToken } from "../ports.ts";
import { createRecorder } from "../../monitor/recorder.ts";
import type { Recorder } from "../../monitor/types.ts";
import { createMemoryMonitorStore } from "../../monitor/store.ts";
import type { MemoryMonitorStore } from "../../monitor/store.ts";
import { createMemoryRegistryStore } from "../../registry/store.ts";
import type { RegistryStore } from "../../registry/types.ts";

/** 时钟：返回当前时间。 */
export type Clock = () => Date;

export { createMemoryRegistryStore } from "../../registry/store.ts";
export { createMemoryMonitorStore, createRecorder } from "../../monitor/index.ts";

// ───────────── 缓存 ─────────────

export interface MemoryCache extends CachePort {
  clear(): void;
  /** 没有过期的条目数。 */
  size(): number;
}

export function createMemoryCache(options: { now?: Clock } = {}): MemoryCache {
  const now = options.now ?? (() => new Date());
  const entries = new Map<string, { value: unknown; expiresAt: number }>();

  const live = (key: string): { value: unknown } | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= now().getTime()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    async get<T>(key: string): Promise<T | undefined> {
      return live(key)?.value as T | undefined;
    },
    async set(key, value, ttlMs) {
      entries.set(key, { value, expiresAt: now().getTime() + Math.max(0, ttlMs) });
    },
    clear() {
      entries.clear();
    },
    size() {
      const at = now().getTime();
      for (const [key, entry] of entries) if (entry.expiresAt <= at) entries.delete(key);
      return entries.size;
    },
  };
}

// ───────────── 限流：令牌桶 ─────────────

export interface TokenBucketRateLimiter extends RateLimiter {
  /** 清空全部桶。 */
  reset(): void;
}

/** 每个键一个桶：容量是 limit.count，按 limit.count / limit.windowMs 的速度补充。 */
export function createTokenBucketRateLimiter(options: { now?: () => number } = {}): TokenBucketRateLimiter {
  const now = options.now ?? Date.now;
  const buckets = new Map<string, { tokens: number; last: number }>();

  return {
    hit(key, limit): RateDecision {
      const at = now();
      if (!(limit.count > 0) || !(limit.windowMs > 0)) return { allowed: true, remaining: Number.MAX_SAFE_INTEGER };
      const bucket = buckets.get(key);
      const refilled = bucket === undefined ? limit.count : Math.min(limit.count, bucket.tokens + ((at - bucket.last) / limit.windowMs) * limit.count);
      if (refilled >= 1) {
        const tokens = refilled - 1;
        buckets.set(key, { tokens, last: at });
        return { allowed: true, remaining: Math.floor(tokens) };
      }
      buckets.set(key, { tokens: refilled, last: at });
      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, Math.ceil(((1 - refilled) / limit.count) * limit.windowMs)) };
    },
    reset() {
      buckets.clear();
    },
  };
}

// ───────────── 入站鉴权 ─────────────

export interface FakeUser {
  token: string;
  roles: string[];
  isAdmin: boolean;
}

/** 用户标识到用户信息的表。键是调用者标识。 */
export type FakeUsers = Record<string, FakeUser>;

// 令牌怎么出示（会话 Cookie dsp_session、Authorization: Bearer）是契约的一部分，定义在 ports.ts；这里再导出，老的使用方不用改
export { SESSION_COOKIE, presentedToken } from "../ports.ts";

function digest(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

/** 常量时间比较，不因长度不同而提前返回。 */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * 按 `Cookie: <cookieName>=令牌` 或 `Authorization: Bearer 令牌` 识别调用者。Cookie 名可以换（宿主契约 DSP_SESSION_COOKIE）。
 * 返回的调用者把出示的令牌放在 credentials[cookieName] 里，供 Cookie 透传的假实现使用；它绝不进日志与轨迹。
 */
export function createAuthenticator(users: FakeUsers, cookieName: string = SESSION_COOKIE): Authenticator {
  return {
    async authenticate(input) {
      if (input.scheme !== "sso") return null;
      const token = presentedToken(input, cookieName);
      if (token === undefined) return null;
      for (const [id, user] of Object.entries(users)) {
        if (!safeEqual(token, user.token)) continue;
        return { id, roles: [...user.roles], isAdmin: user.isAdmin, credentials: { [cookieName]: user.token } };
      }
      return null;
    },
  };
}

/**
 * 控制台会话（SessionPort）的演示实现：按令牌认人（与上面的鉴权器认同一批人）、按账号名登录。
 * 内网的单点登录实现见 intranet/auth.ts（只认 Cookie，不发 Cookie）。
 */
export function createFakeSession(authenticator: Authenticator, users: FakeUsers): SessionPort {
  return {
    async currentUser(input) {
      const caller = await authenticator.authenticate(input);
      return caller === null ? null : { id: caller.id, roles: caller.roles, isAdmin: caller.isAdmin };
    },
    async login(input) {
      if (input.account === undefined) return null;
      const user = users[input.account];
      if (user === undefined) return null;
      return { user: { id: input.account, roles: [...user.roles], isAdmin: user.isAdmin }, token: user.token };
    },
    async logout() {
      // 演示会话不保留服务端状态：Cookie 一清就登出了
    },
  };
}

/** 不看凭据、总是认作给定调用者的鉴权器。演示与测试用。 */
export function createStaticAuthenticator(caller: Caller): Authenticator {
  const fixed: Caller = { ...caller, roles: [...caller.roles] };
  return {
    async authenticate(input) {
      return input.scheme === "sso" ? fixed : null;
    },
  };
}

// ───────────── 产物库 ─────────────

export interface MemoryArtifactStore extends ArtifactStore {
  size(): number;
  has(handle: string): boolean;
}

function byteLength(content: string | Uint8Array): number {
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

export function createMemoryArtifactStore(options: { now?: Clock } = {}): MemoryArtifactStore {
  const now = options.now ?? (() => new Date());
  const files = new Map<string, { name: string; media: string; content: string | Uint8Array; expiresAt: number }>();
  const links = new Map<string, DownloadLink>();
  const at = (): number => now().getTime();

  return {
    async put(req): Promise<FileRef> {
      const handle = randomBytes(16).toString("hex");
      files.set(handle, { name: req.name, media: req.media, content: req.content, expiresAt: at() + Math.max(0, req.ttlMs) });
      return { handle, name: req.name, media: req.media, size: byteLength(req.content) };
    },
    async get(ref) {
      const file = files.get(ref.handle);
      if (file === undefined || file.expiresAt <= at()) {
        throw new DspError({ code: "NOT_FOUND", message: `产物「${ref.name}」不存在或已过期`, hint: "重新生成文件" });
      }
      return file.content;
    },
    size() {
      return files.size;
    },
    has(handle) {
      return files.has(handle);
    },
    // 内存实现：登记跟着进程走，接口形状与目录实现一致
    links: {
      async put(link) {
        links.set(link.handle, link);
      },
      async active(nowMs) {
        return [...links.values()].filter((link) => link.expiresAt > nowMs);
      },
    },
  };
}

// ───────────── 调度 ─────────────

/** 不触发的调度器：登记与取消都记下来，方便断言。 */
export interface NullScheduler extends SchedulerPort {
  jobIds(): string[];
}

export function createNullScheduler(): NullScheduler {
  const jobs = new Map<string, ScheduledJob>();
  return {
    schedule(job) {
      jobs.set(job.id, job);
    },
    cancel(id) {
      jobs.delete(id);
    },
    list: () => [...jobs.keys()],
    jobIds() {
      return [...jobs.keys()];
    },
  };
}

/** 定时触发租约的内存实现：一个进程里的几个运行期共用它，就是一个集群。 */
export function createMemoryScheduleLease(now: () => number = Date.now): ScheduleLease {
  const held = new Map<string, number>();
  return {
    async acquire(key, _holder, ttlMs) {
      const at = now();
      if ((held.get(key) ?? 0) > at) return false;
      held.set(key, at + ttlMs);
      return true;
    },
  };
}

// ───────────── 凑齐一组假端口 ─────────────

export interface FakeRuntimePortsOptions {
  /** 可登录的用户。默认只有一个管理员 demo（令牌 demo-token）。 */
  users?: FakeUsers;
  /** 给出时不看凭据，一律认作这个调用者。 */
  caller?: Caller;
  /** 会话 Cookie 名（宿主契约 DSP_SESSION_COOKIE）；默认 dsp_session。 */
  cookieName?: string;
  now?: Clock;
}

export interface FakeRuntimePorts {
  registryStore: RegistryStore;
  monitorStore: MemoryMonitorStore;
  cache: MemoryCache;
  rateLimiter: TokenBucketRateLimiter;
  authenticator: Authenticator;
  /** 控制台会话（SessionPort）：演示账号，按令牌认人、按账号名登录。 */
  session: SessionPort;
  artifacts: MemoryArtifactStore;
  scheduler: NullScheduler;
  /** 建在 monitorStore 上的记录器：给网关记调用，给注册表写审计。 */
  recorder: Recorder;
  /** 异步任务的内存保管处（进程内）。 */
  jobStore: JobStore;
}

/** 异步任务的内存保管处：只在本进程内，重启就没了（MySQL 实现才跨重启）。 */
export function createMemoryJobStore(): JobStore {
  const jobs = new Map<string, JobRecord>();
  return {
    async put(job) {
      jobs.set(job.jobId, { ...job });
    },
    async get(jobId) {
      const job = jobs.get(jobId);
      return job === undefined ? undefined : { ...job };
    },
    async update(jobId, patch) {
      const job = jobs.get(jobId);
      if (job !== undefined) jobs.set(jobId, { ...job, ...patch });
    },
    async listRunning() {
      return [...jobs.values()].filter((job) => job.status === "running").map((job) => ({ ...job }));
    },
  };
}

/** 演示用的默认用户：管理员 demo，令牌 demo-token。 */
export const DEMO_USERS: FakeUsers = { demo: { token: "demo-token", roles: [], isAdmin: true } };

export function createFakeRuntimePorts(options: FakeRuntimePortsOptions = {}): FakeRuntimePorts {
  const now = options.now ?? (() => new Date());
  const monitorStore: MemoryMonitorStore = createMemoryMonitorStore();
  const users = options.users ?? DEMO_USERS;
  const authenticator = options.caller === undefined ? createAuthenticator(users, options.cookieName) : createStaticAuthenticator(options.caller);
  return {
    registryStore: createMemoryRegistryStore(),
    monitorStore,
    cache: createMemoryCache({ now }),
    rateLimiter: createTokenBucketRateLimiter({ now: () => now().getTime() }),
    authenticator,
    session: createFakeSession(authenticator, users),
    artifacts: createMemoryArtifactStore({ now }),
    scheduler: createNullScheduler(),
    recorder: createRecorder({ store: monitorStore, now }),
    jobStore: createMemoryJobStore(),
  };
}
