// 审阅控制器：一次工具调用从“需要审阅”到“放行”的全部生命周期。
// 照 Piora 的 ToolReviewController，它自己的注释说得很准：控制器拥有授权的生命周期，审阅方手里不握任何可执行的回调。
// 不变的几条：
// - 先落审计记录，再放行。审计写不下来就拒绝（fail closed）。
// - 同一次运行里的同一次调用只审一次；重放直接拒绝。
// - 审阅期间权限、授权或操作本身变了，这次审阅作废重来；最多重试三次，免得一个请求被反复变更拖住。
// - 模型审阅有超时，并且与中止信号赛跑：无视中止信号的提供方不能把门一直占着。
// - 模型拒绝就停掉整个运行，之后的调用一律拒绝，直到新一轮带着用户的授权开始。
// 审计落在哪个存储、人工确认走哪个通道，都由接入方通过 ReviewDependencies 提供。

import { createHash, randomUUID } from "node:crypto";
import { needsApproval, type ToolDescriptor, type ToolPermissionState } from "./policy.ts";
import { currentRunScope } from "../run/scope.ts";

/** 缺省的主体来源：当前运行作用域。 */
export const scopeSubject = (): { subjectId: string } | undefined => currentRunScope()?.subject;

export const TOOL_REVIEW_POLICY_VERSION = 1;
/** 操作被作废之后最多重审几次。 */
export const MAX_INVALIDATION_RETRIES = 3;
export const REVIEW_LIMITS = { timeoutMs: 30_000, maxContextChars: 24_000 } as const;

export type ReviewStatus =
  | "needs_user"
  | "reviewing"
  | "approved"
  | "denied"
  | "cancelled"
  | "invalidated"
  | "failed"
  | "executing"
  | "completed"
  | "interrupted";

export interface ReviewDecision {
  decision: "allow" | "deny";
  risk?: "low" | "medium" | "high";
  reason: string;
  question?: string;
}

export interface ReviewRecord {
  id: string;
  sessionId: string;
  runId: string;
  toolCallId: string;
  toolName: string;
  /** 被审的那一次操作、当时的权限与授权的指纹。 */
  fingerprint: string;
  status: ReviewStatus;
  reason: string;
  decidedBy?: "model" | "human";
  /** 发起这一轮的主体，写进审计用；系统命令没有。 */
  subjectId?: string;
  startedAt: number;
  updatedAt: number;
  /** 模型审阅用了多久。 */
  durationMs?: number;
}

/** 一次调用的证据：它要做什么（给审阅方看的上下文），以及用来比对“审阅期间有没有变”的指纹。 */
export interface ReviewEvidence {
  fingerprint: string;
  context: unknown;
}

/** 宿主登记的授权：这一轮是谁、凭什么发起的。 */
export interface Authorization {
  source: "user" | "api" | "system";
  text: string;
}

export interface ReviewDependencies {
  sessionId: string;
  /** 审阅模型。没有配置时一律转人工。 */
  reviewer?: (input: { context: string; signal: AbortSignal }) => Promise<ReviewDecision>;
  timeoutMs?: number;
  /** 人工确认通道。 */
  ask: (message: string, signal: AbortSignal) => Promise<"once" | "full" | "deny">;
  /** 审计记录。放行之前必须先写成功；抛错即拒绝。 */
  persist: (record: ReviewRecord) => void | Promise<void>;
  emit?: (record: ReviewRecord) => void;
  /** 审阅拒绝时停止运行。 */
  stop: (detail: string) => void;
  /** 这一轮是谁发起的，写进审计用。缺省取当前运行作用域里的主体；不在运行之内就不写。 */
  subjectOf?: () => { subjectId: string } | undefined;
  now?: () => number;
}

export interface AuthorizeInput {
  name: string;
  tool?: ToolDescriptor;
  args: unknown;
  toolCallId: string;
  runId: string;
  read(): ToolPermissionState;
  /** 这次调用所属的运行是否仍然有效（没有被取消、取代或停止）。 */
  active(): boolean;
  evidence(input: { name: string; tool?: ToolDescriptor; args: unknown; runId: string }, signal: AbortSignal): Promise<ReviewEvidence>;
  /** 人工回答“以后都允许”时调用。 */
  grantFull?(): void;
}

/** 稳定的序列化：键按字典序，undefined 的字段不参与。指纹只认内容，不认书写顺序。 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function hashOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export class ReviewController {
  private readonly deps: ReviewDependencies;
  private readonly records = new Map<string, ReviewRecord>();
  private readonly attempts = new Set<AbortController>();
  private readonly seenCalls = new Set<string>();
  private authorizations: Authorization[] = [];
  private authorizationRevision = 0;
  private paused = false;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(deps: ReviewDependencies) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? REVIEW_LIMITS.timeoutMs;
  }

  /** 模型拒绝之后为 true：之后的调用一律拒绝，直到新一轮带着用户的授权开始。 */
  get stopped(): boolean {
    return this.paused;
  }

  list(): ReviewRecord[] {
    return [...this.records.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id)).slice(-100);
  }

  /**
   * 只有宿主可以登记授权：不要从对话记录的角色标签里推断授权。
   * 新的一轮清空上一轮的授权与去重记录；后来的用户更正覆盖早先的范围，按顺序保留。
   */
  admit(input: Authorization, newRun: boolean): void {
    this.invalidate();
    this.authorizationRevision += 1;
    if (newRun) {
      this.authorizations = [];
      this.seenCalls.clear();
      if (input.source === "user") this.paused = false;
    }
    this.authorizations.push(input);
  }

  /** 让进行中的审阅全部作废。 */
  invalidate(): void {
    for (const controller of this.attempts) controller.abort();
  }

  /** 运行被取消或中断：没结束的审阅标记为取消，执行中的标记为中断。审计写不下来也不能妨碍取消。 */
  cancel(): void {
    this.invalidate();
    for (const record of this.records.values()) {
      try {
        if (record.status === "reviewing" || record.status === "needs_user" || record.status === "approved") this.update(record, "cancelled", "操作已取消。");
        else if (record.status === "executing") this.update(record, "interrupted", "执行被中断；重试之前请先确认已经产生的效果。");
      } catch {
        // 审计写失败绝不能阻止取消。
      }
    }
  }

  /** 工具执行完了。执行已经发生，审计写失败不能让工具报错、引来一次重试。 */
  finish(toolCallId: string, isError: boolean): void {
    for (const record of this.records.values()) {
      if (record.toolCallId === toolCallId && record.status === "executing") {
        try {
          this.update(record, isError ? "failed" : "completed", record.reason);
        } catch {
          // 同上。
        }
      }
    }
  }

  /** 审一次调用。返回 true 才可以执行。 */
  async authorize(input: AuthorizeInput): Promise<boolean> {
    if (!input.active() || this.paused) return false;
    const callKey = `${input.runId}:${input.toolCallId}`;
    if (this.seenCalls.has(callKey)) return false;
    this.seenCalls.add(callKey);

    for (let attempt = 0; attempt < MAX_INVALIDATION_RETRIES && input.active() && !this.paused; attempt += 1) {
      const controller = new AbortController();
      this.attempts.add(controller);
      let record: ReviewRecord | undefined;
      try {
        const alive = (): boolean => input.active() && !this.paused;
        const before = input.read();
        if (before.mode === "full") return alive();
        const authRevision = this.authorizationRevision;
        const evidence = await input.evidence({ name: input.name, tool: input.tool, args: input.args, runId: input.runId }, controller.signal);
        if (controller.signal.aborted || before.revision !== input.read().revision || authRevision !== this.authorizationRevision) continue;
        if (!needsApproval(before, input.tool, input.args)) return alive();

        const subject = this.deps.subjectOf?.();
        record = {
          id: randomUUID(),
          sessionId: this.deps.sessionId,
          ...(subject ? { subjectId: subject.subjectId } : {}),
          runId: input.runId,
          toolCallId: input.toolCallId,
          toolName: input.name,
          fingerprint: hashOf({ operation: evidence.fingerprint, runId: input.runId, callId: input.toolCallId, revision: before.revision, authRevision, policy: TOOL_REVIEW_POLICY_VERSION }),
          status: "needs_user",
          reason: "",
          startedAt: this.now(),
          updatedAt: this.now(),
        };
        let allowed = false;
        let manualReason = this.manualReasonFor(before.mode, evidence.context);

        if (before.mode === "review" && !manualReason && this.deps.reviewer) {
          const reviewer = this.deps.reviewer;
          record.decidedBy = "model";
          this.update(record, "reviewing", "正在用这一轮开始时选定的模型审阅这次操作。");
          const started = this.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          try {
            // 与中止信号赛跑：无视中止信号的提供方不能把门一直占着。
            const result = await Promise.race([
              reviewer({ context: JSON.stringify({ authorization: this.authorizations, operation: evidence.context }), signal: controller.signal }),
              new Promise<never>((_, reject) => {
                onAbort = () => reject(new Error("审阅已取消"));
                controller.signal.addEventListener("abort", onAbort, { once: true });
                timer = setTimeout(() => {
                  reject(new Error("审阅超时"));
                  controller.abort();
                }, this.timeoutMs);
              }),
            ]);
            if (!alive()) return false;
            if (authRevision !== this.authorizationRevision) {
              this.update(record, "invalidated", "用户授权已变化。");
              return false;
            }
            const current = input.read();
            if (controller.signal.aborted || current.mode !== before.mode || current.revision !== before.revision) {
              this.update(record, "invalidated", "权限或授权已变化。");
              continue;
            }
            const verified = await input.evidence({ name: input.name, tool: input.tool, args: input.args, runId: input.runId }, controller.signal);
            if (!alive()) return false;
            if (controller.signal.aborted || input.read().revision !== before.revision || authRevision !== this.authorizationRevision) {
              this.update(record, "invalidated", "权限或授权已变化。");
              continue;
            }
            if (verified.fingerprint !== evidence.fingerprint) {
              this.update(record, "invalidated", "操作或证据已变化，需要重新决定。");
              continue;
            }
            record.durationMs = this.now() - started;
            if (result.decision === "deny") {
              this.paused = true;
              try {
                this.update(record, "denied", result.reason);
              } finally {
                this.cancel();
                this.deps.stop(result.reason);
              }
              return false;
            }
            allowed = result.decision === "allow";
            manualReason = [result.reason, result.question].filter(Boolean).join("\n");
          } catch {
            if (!alive()) return false;
            if (authRevision !== this.authorizationRevision || input.read().revision !== before.revision) {
              this.update(record, "invalidated", "授权或权限已变化。");
              continue;
            }
            manualReason = "自动审阅失败或超时。操作尚未执行；请人工确认。";
            record.decidedBy = undefined;
            this.update(record, "failed", manualReason);
            // 超时会中止审阅模型，但转人工之后要有自己的一根活的信号。
            this.attempts.delete(controller);
          } finally {
            if (timer) clearTimeout(timer);
            if (onAbort) controller.signal.removeEventListener("abort", onAbort);
            record.durationMs = this.now() - started;
          }
        }

        if (!alive()) return false;
        if (!allowed) {
          const manual = new AbortController();
          this.attempts.add(manual);
          try {
            this.update(record, "needs_user", manualReason || "请确认这次操作、它的对象和效果。");
            // 人工确认看到的是完整的操作，不藏起任何一部分。
            const decision = await this.deps.ask(`${record.reason}\n\n${canonicalJson(evidence.context)}`, manual.signal);
            if (!alive()) {
              this.update(record, "cancelled", "操作已取消。");
              return false;
            }
            if (manual.signal.aborted || authRevision !== this.authorizationRevision || input.read().revision !== before.revision) {
              this.update(record, "invalidated", "授权或权限已变化。");
              continue;
            }
            if (decision === "deny") {
              this.update(record, "cancelled", "用户拒绝了这次操作，或者取消了确认。");
              return false;
            }
            const verified = await input.evidence({ name: input.name, tool: input.tool, args: input.args, runId: input.runId }, manual.signal);
            if (!alive()) {
              this.update(record, "cancelled", "操作已取消。");
              return false;
            }
            if (manual.signal.aborted || authRevision !== this.authorizationRevision || input.read().revision !== before.revision) {
              this.update(record, "invalidated", "授权或权限已变化。");
              continue;
            }
            if (verified.fingerprint !== evidence.fingerprint) {
              this.update(record, "invalidated", "操作或证据已变化。");
              continue;
            }
            record.decidedBy = "human";
            if (decision === "full") input.grantFull?.();
          } finally {
            this.attempts.delete(manual);
          }
        }

        const current = input.read();
        if (!alive() || authRevision !== this.authorizationRevision) {
          this.update(record, "cancelled", "操作已取消。");
          return false;
        }
        if (current.revision !== before.revision && current.mode !== "full") {
          this.update(record, "invalidated", "权限已变化。");
          continue;
        }
        this.update(record, "approved", manualReason || record.reason);
        this.update(record, "executing", manualReason || record.reason);
        return true;
      } catch {
        if (record) {
          // 审计或证据环节失败：绝不因此放行，也不把原始错误暴露出去。
          try {
            this.update(record, "failed", "授权无法被记录或验证，操作被阻止。");
          } catch {
            // 落不下审计就只有拒绝。
          }
        }
        return false;
      } finally {
        this.attempts.delete(controller);
      }
    }
    return false;
  }

  /** review 模式下哪些情况必须直接转人工。返回 undefined 表示可以交给审阅模型。 */
  private manualReasonFor(mode: ToolPermissionState["mode"], context: unknown): string | undefined {
    if (mode !== "review") return undefined;
    if (this.authorizations.length === 0 || this.authorizations.some((item) => item.source !== "user")) {
      return "这一轮的输入没有直接的、宿主确认的用户授权。请人工确认这次操作。";
    }
    if (JSON.stringify({ authorization: this.authorizations, operation: context }).length > REVIEW_LIMITS.maxContextChars) {
      return "操作与授权超出了审阅预算。请人工确认。";
    }
    if (!this.deps.reviewer) return "没有配置审阅模型。请人工确认。";
    return undefined;
  }

  private update(record: ReviewRecord, status: ReviewStatus, reason: string): void {
    record.status = status;
    record.reason = reason.slice(0, 1600);
    record.updatedAt = Math.max(this.now(), record.updatedAt + 1);
    // 放行任何可执行的权限之前先落审计。
    this.deps.persist(record);
    this.records.set(record.id, record);
    this.deps.emit?.({ ...record });
  }
}
