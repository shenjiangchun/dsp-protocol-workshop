// 测试用的假会话：记录收到的调用，由测试决定每次运行何时、以什么结果结束。
// 行为与真实包装层保持一致：运行结束时，没被消费的转向与跟进被丢弃。
import { currentRunScope, type RunScope } from "../src/run/scope.ts";
import type { AgentSessionLike, RunOutcome, SessionQueueInput, SessionRunInput, SteerDisposition } from "../src/session/session-like.ts";

interface PendingRun {
  input: SessionRunInput;
  settle: (outcome: RunOutcome) => void;
}

export class FakeSession implements AgentSessionLike {
  readonly prompts: SessionRunInput[] = [];
  readonly steers: SessionQueueInput[] = [];
  readonly followUps: SessionQueueInput[] = [];
  readonly aborts: string[] = [];
  readonly scopes: Array<RunScope | undefined> = [];
  /** 为 true 时 abort() 不结算运行，用来模拟“被中止后运行稍后才落定”。 */
  lateSettle = false;
  private readonly pending: PendingRun[] = [];
  private readonly dropped = new Set<SessionQueueInput>();
  private activeRunId: string | undefined;

  isRunning(): boolean {
    return this.activeRunId !== undefined;
  }

  getActiveRunId(): string | undefined {
    return this.activeRunId;
  }

  prompt(input: SessionRunInput): Promise<RunOutcome> {
    this.prompts.push(input);
    this.scopes.push(currentRunScope());
    this.activeRunId = input.runId;
    return new Promise<RunOutcome>((resolve) => {
      this.pending.push({ input, settle: resolve });
    });
  }

  steer(input: SessionQueueInput): Promise<SteerDisposition> {
    this.steers.push(input);
    return Promise.resolve("queued");
  }

  followUp(input: SessionQueueInput): Promise<SteerDisposition> {
    this.followUps.push(input);
    return Promise.resolve("queued");
  }

  async abort(reason: string): Promise<void> {
    this.aborts.push(reason);
    await this.discardQueued();
    if (!this.lateSettle) this.settleActive({ kind: "cancelled", errorCode: "CANCELLED", errorMessage: reason });
  }

  /** 会话把一条排队的转向或跟进注入对话。 */
  async consume(list: SessionQueueInput[], index = 0): Promise<void> {
    const item = list[index];
    if (!item) throw new Error("没有这一条排队的消息");
    this.dropped.add(item);
    await item.onConsumed();
  }

  /** 让第 index 次运行（从 0 开始）结束：先丢弃没被消费的转向，然后以给定结果结算。 */
  async finish(index: number, outcome: RunOutcome = { kind: "completed" }): Promise<void> {
    const run = this.pending[index];
    if (!run) throw new Error(`第 ${index} 次运行不存在`);
    if (run.input.runId === this.activeRunId) await this.discardQueued();
    run.settle(outcome);
    if (run.input.runId === this.activeRunId) this.activeRunId = undefined;
  }

  private settleActive(outcome: RunOutcome): void {
    const run = this.pending.find((item) => item.input.runId === this.activeRunId);
    if (!run) return;
    run.settle(outcome);
    this.activeRunId = undefined;
  }

  private async discardQueued(): Promise<void> {
    const waiting = [...this.steers, ...this.followUps].filter((item) => !this.dropped.has(item));
    for (const item of waiting) this.dropped.add(item);
    await Promise.all(waiting.map((item) => item.onCancelled()));
  }
}
