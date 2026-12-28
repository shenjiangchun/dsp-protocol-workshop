/**
 * 控制台对话的执行方式。用户每发一句话就是一个命令。
 *
 * - 直接对话（createDirectDialogue）：当下就调用智能体。测试与不装内核的装配用。
 * - 经内核（createKernelDialogue）：命令先进内核的账本，再执行。于是有了四样东西：
 *   同一个请求号重发拿回同一个结果（幂等，模型不会被重复调用）；同一个会话里的话一句执行完再执行下一句（串行）；
 *   可以取消；进程重启后，运行中的命令被标成中断而不是重放。内核本身是 Keel（见 dialogue-keel.ts），这里只认一个很小的端口形状。
 *
 * 生成是单轮的：没有可以中途插入的“进行中的轮次”，所以转向（steer）在这里按排队处理，排在当前这句之后。
 */
import { DspError } from "../../core/errors.ts";

/** 交给内核的命令。 */
export interface KernelCommand {
  sessionId: string;
  content: string;
  idempotencyKey: string;
  subject: { subjectId: string; roles: string[]; tenantId?: string };
  delivery: "next_turn";
  source: "user";
  expiresAt: number;
  traceId?: string;
}

export interface KernelReceipt {
  commandId: string;
  status: string;
  queuePosition?: number;
  idempotent?: boolean;
}

export interface KernelCommandView {
  commandId: string;
  status: string;
  errorCode?: string;
  errorMessage?: string;
}

/** 内核要提供的最小表面；Keel 的 CommandRouter 与命令存储满足它。 */
export interface KernelPort {
  dispatch(command: KernelCommand): Promise<KernelReceipt>;
  cancel(sessionId: string, commandId?: string): Promise<unknown>;
  read(commandId: string): Promise<KernelCommandView | undefined>;
}

/** 到了终态就不再变化的命令状态。 */
const TERMINAL: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "expired", "interrupted"]);
const STATUS_TEXT: Readonly<Record<string, string>> = { failed: "执行失败", cancelled: "被取消", expired: "过期作废", interrupted: "被中断" };

type Run = (message: string, signal: AbortSignal) => Promise<unknown>;
type Outcome = { status: "completed"; value: unknown } | { status: "cancelled" } | { status: "failed"; error: unknown };

export interface DialogueRequest<T> {
  sessionId: string;
  subject: { subjectId: string; roles: readonly string[] };
  message: string;
  /** 客户端给的请求号：同一个号重发拿回同一个结果。不给就每次都是新命令。 */
  requestId?: string;
  /** 客户端断开时中止：这条命令被取消。 */
  signal?: AbortSignal;
  /** 真正执行：跑智能体。命令轮到时调用一次；同一个请求号重发不会再调用。 */
  run(message: string, signal: AbortSignal): Promise<T>;
}

export interface DialogueOutcome<T> {
  value: T;
  commandId: string;
  /** 这一次没有重新执行，而是拿回了原来的结果。 */
  replayed: boolean;
  /** 提交时排在它前面、还没执行的命令数。 */
  queuedAhead: number;
}

export interface Dialogue {
  converse<T>(req: DialogueRequest<T>): Promise<DialogueOutcome<T>>;
  /** 取消：给了命令号只取消那一条；不给就取消这个会话里全部没执行完的（正在执行的也停）。 */
  cancel(sessionId: string, commandId?: string): Promise<void>;
}

/** 一条命令的执行登记：提交之前就登记好，内核轮到它时按命令号或内容认领。 */
interface Pending {
  commandId?: string;
  content: string;
  run: Run;
  outcome?: Outcome;
  done: Promise<void>;
  resolve: () => void;
}

/**
 * 一个会话的执行接口（与内核的 AgentSessionLike 形状一致）：内核把命令交给 prompt，这里找到它的登记并执行。
 * 同一个会话同一时间只有一个运行；取消就是中止它的信号。
 */
export class DialogueSession {
  private active: { runId: string; controller: AbortController } | undefined;
  private readonly pending: Pending[] = [];

  isRunning(): boolean {
    return this.active !== undefined;
  }

  getActiveRunId(): string | undefined {
    return this.active?.runId;
  }

  /** 登记一条还没提交的命令。 */
  register(content: string, run: Run): Pending {
    let resolve: () => void = () => undefined;
    const done = new Promise<void>((settle) => {
      resolve = settle;
    });
    const entry: Pending = { content, run, done, resolve };
    this.pending.push(entry);
    return entry;
  }

  /** 提交之后回填命令号。 */
  claim(entry: Pending, commandId: string): void {
    entry.commandId = commandId;
  }

  async prompt(input: { content: string; commandId: string; runId: string; signal: AbortSignal }): Promise<{ kind: "completed" | "failed" | "cancelled" }> {
    const entry = this.pending.find((item) => item.commandId === input.commandId) ?? this.pending.find((item) => item.commandId === undefined && item.content === input.content);
    const controller = new AbortController();
    this.active = { runId: input.runId, controller };
    const onAbort = (): void => controller.abort();
    input.signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (input.signal.aborted) controller.abort();
      // 重启后从账本恢复出来的排队命令：提交它的请求已经不在了，执行了也没人能拿到结果
      if (entry === undefined) return { kind: "cancelled" };
      entry.commandId = input.commandId;
      if (controller.signal.aborted) {
        this.finish(entry, { status: "cancelled" });
        return { kind: "cancelled" };
      }
      try {
        const value = await entry.run(input.content, controller.signal);
        this.finish(entry, { status: "completed", value });
        return { kind: "completed" };
      } catch (err) {
        if (controller.signal.aborted) {
          this.finish(entry, { status: "cancelled" });
          return { kind: "cancelled" };
        }
        this.finish(entry, { status: "failed", error: err });
        return { kind: "failed" };
      }
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      this.active = undefined;
    }
  }

  /** 单轮生成没有进行中的轮次可以插入：内核里的转向由调用方按排队提交，这里不会被调到；留作形状完整。 */
  async steer(): Promise<"queued"> {
    return "queued";
  }

  async followUp(): Promise<"queued"> {
    return "queued";
  }

  async abort(): Promise<void> {
    this.active?.controller.abort();
  }

  private finish(entry: Pending, outcome: Outcome): void {
    if (entry.outcome !== undefined) return;
    entry.outcome = outcome;
    entry.resolve();
  }
}

/** 直接对话：没有账本，发一句跑一句。 */
export function createDirectDialogue(): Dialogue {
  return {
    async converse<T>(req: DialogueRequest<T>): Promise<DialogueOutcome<T>> {
      const controller = new AbortController();
      req.signal?.addEventListener("abort", () => controller.abort(), { once: true });
      if (req.signal?.aborted) controller.abort();
      return { value: await req.run(req.message, controller.signal), commandId: "", replayed: false, queuedAhead: 0 };
    },
    async cancel(): Promise<void> {
      // 直接对话没有账本可取消；客户端断开时运行自己会收到中止信号
    },
  };
}

export interface KernelDialogueOptions {
  port: KernelPort;
  sessionOf: (sessionId: string) => DialogueSession;
  now?: () => number;
  newId?: () => string;
  /** 排队中的命令多久没轮到就作废，默认 10 分钟。 */
  ttlMs?: number;
  /** 记住多少条已经结束的结果，供重发时拿回；默认 500。 */
  results?: number;
}

function describe(err: unknown): DspError {
  if (err instanceof DspError) return err;
  return new DspError({ code: "INTERNAL", message: `对话执行失败：${err instanceof Error ? err.message : String(err)}` }, { cause: err });
}

function noResult(record: KernelCommandView): DspError {
  const why = record.status === "interrupted" ? "上一次执行被中断了（进程在它完成之前停止）" : `已经${STATUS_TEXT[record.status] ?? record.status}`;
  return new DspError({ code: "CONFLICT", message: `这个请求${why}，不会再执行；这里也没有它的结果`, hint: "换一个请求号重发这句话", detail: { commandId: record.commandId, status: record.status } });
}

function outcomeOf<T>(outcome: Outcome | undefined, commandId: string, replayed: boolean, queuedAhead: number): DialogueOutcome<T> {
  if (outcome === undefined) throw new DspError({ code: "CONFLICT", message: "对话没有产生结果", hint: "重发这句话", detail: { commandId } });
  if (outcome.status === "completed") return { value: outcome.value as T, commandId, replayed, queuedAhead };
  if (outcome.status === "cancelled") throw new DspError({ code: "CONFLICT", message: "对话已被取消", hint: "需要的话重新发送", detail: { commandId } });
  throw describe(outcome.error);
}

/** 等一条命令有结果：本进程执行完的看登记；没经过本进程执行就到终态的（取消、过期、中断）按账本折算。 */
async function settled(port: KernelPort, entry: Pending, commandId: string): Promise<Outcome> {
  for (;;) {
    if (entry.outcome !== undefined) return entry.outcome;
    const record = await port.read(commandId);
    if (record !== undefined && TERMINAL.has(record.status)) {
      if (record.status === "cancelled") return { status: "cancelled" };
      return { status: "failed", error: noResult(record) };
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** 经内核的对话。 */
export function createKernelDialogue(options: KernelDialogueOptions): Dialogue {
  const now = options.now ?? ((): number => Date.now());
  const newId = options.newId ?? ((): string => crypto.randomUUID());
  const ttlMs = options.ttlMs ?? 600_000;
  const capacity = options.results ?? 500;
  /** 已经结束的结果：请求号 → 命令号与结果。重发时从这里拿。 */
  const finished = new Map<string, { commandId: string; outcome: Outcome }>();
  /** 正在执行的：请求号 → 它的登记。同一请求号并发重发时等它，不再提交第二次。 */
  const inflight = new Map<string, { entry: Pending; commandId: string }>();

  const remember = (key: string, commandId: string, outcome: Outcome): void => {
    finished.set(key, { commandId, outcome });
    if (finished.size > capacity) finished.delete(finished.keys().next().value ?? "");
  };

  return {
    async converse<T>(req: DialogueRequest<T>): Promise<DialogueOutcome<T>> {
      const key = req.requestId ?? newId();
      const earlier = finished.get(key);
      if (earlier !== undefined) return outcomeOf<T>(earlier.outcome, earlier.commandId, true, 0);
      const running = inflight.get(key);
      const session = options.sessionOf(req.sessionId);
      if (running !== undefined) {
        // 同一请求号的并发重发：原请求还在跑，等它的结果
        await running.entry.done;
        const found = finished.get(key);
        if (found !== undefined) return outcomeOf<T>(found.outcome, found.commandId, true, 0);
        return outcomeOf<T>(running.entry.outcome, running.commandId, true, 0);
      }
      // 先登记再提交：恢复出来的排队命令可能一提交就被执行
      const entry = session.register(req.message, req.run as Run);
      const ticket = { entry, commandId: "" };
      inflight.set(key, ticket);
      try {
        const receipt = await options.port.dispatch({
          sessionId: req.sessionId,
          content: req.message,
          idempotencyKey: key,
          subject: { subjectId: req.subject.subjectId, roles: [...req.subject.roles] },
          delivery: "next_turn",
          source: "user",
          expiresAt: now() + ttlMs,
        });
        ticket.commandId = receipt.commandId;
        session.claim(entry, receipt.commandId);
        const queuedAhead = Math.max(0, (receipt.queuePosition ?? 1) - 1);
        // 客户端断开：取消这条命令
        const onCancel = (): void => {
          void options.port.cancel(req.sessionId, receipt.commandId);
        };
        req.signal?.addEventListener("abort", onCancel, { once: true });
        let outcome: Outcome;
        try {
          if (req.signal?.aborted) onCancel();
          // 执行的结果从这里拿到；命令在账本里到了终态却没经过本进程的执行（取消、过期、中断）时，按账本折算
          outcome = await settled(options.port, entry, receipt.commandId);
        } finally {
          req.signal?.removeEventListener("abort", onCancel);
        }
        remember(key, receipt.commandId, outcome);
        return outcomeOf<T>(outcome, receipt.commandId, false, queuedAhead);
      } finally {
        inflight.delete(key);
      }
    },
    async cancel(sessionId: string, commandId?: string): Promise<void> {
      await options.port.cancel(sessionId, commandId);
    },
  };
}
