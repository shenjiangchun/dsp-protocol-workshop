// 运行注册表：进程内全部运行态的唯一存放处。
import { CommandError } from "../command/types.ts";
import type { Subject } from "../command/types.ts";

export interface RunHandle {
  runId: string;
  sessionId: string;
  commandId: string;
  subject: Subject;
  /** 所属会话的中止代数。代数推进后，这个运行迟到的任何回写都必须被拒绝。 */
  generation: number;
  startedAt: number;
}

export class RunRegistry {
  private readonly bySession = new Map<string, RunHandle>();
  private readonly generations = new Map<string, number>();
  private readonly finished = new Map<string, RunHandle>();

  /** 登记一个新运行。同一会话同一时刻最多一个运行，已有活动运行时抛 SESSION_BUSY。 */
  begin(input: { runId: string; sessionId: string; commandId: string; subject: Subject; now?: number }): RunHandle {
    if (this.bySession.has(input.sessionId)) {
      throw new CommandError("SESSION_BUSY", `会话 ${input.sessionId} 已有正在进行的运行`);
    }
    const handle: RunHandle = {
      runId: input.runId,
      sessionId: input.sessionId,
      commandId: input.commandId,
      subject: input.subject,
      generation: this.generationOf(input.sessionId),
      startedAt: input.now ?? Date.now(),
    };
    this.bySession.set(input.sessionId, handle);
    return handle;
  }

  /** 结算一个运行。返回被结算的句柄；它已不存在或已被取代时返回 undefined。 */
  finish(runId: string): RunHandle | undefined {
    const handle = this.findByRunId(runId);
    if (!handle) return undefined;
    this.bySession.delete(handle.sessionId);
    this.finished.set(runId, handle);
    return handle;
  }

  activeOf(sessionId: string): RunHandle | undefined {
    return this.bySession.get(sessionId);
  }

  get(runId: string): RunHandle | undefined {
    return this.findByRunId(runId) ?? this.finished.get(runId);
  }

  /** 这个运行是否仍是其会话的当前运行，且代数一致。 */
  isCurrent(runId: string): boolean {
    const handle = this.findByRunId(runId);
    return handle !== undefined && handle.generation === this.generationOf(handle.sessionId);
  }

  generationOf(sessionId: string): number {
    return this.generations.get(sessionId) ?? 0;
  }

  /**
   * 中止会话的当前运行并推进代数。返回新的代数。
   * 推进之后，旧运行即便稍后落定，isCurrent 也会返回 false。
   */
  abortGeneration(sessionId: string): number {
    const next = this.generationOf(sessionId) + 1;
    this.generations.set(sessionId, next);
    const active = this.bySession.get(sessionId);
    if (active) {
      this.bySession.delete(sessionId);
      this.finished.set(active.runId, active);
    }
    return next;
  }

  /** 结束全部活动运行并返回它们。调用方负责把对应的命令标记为中断。 */
  releaseAll(): RunHandle[] {
    const active = [...this.bySession.values()];
    for (const handle of active) {
      this.generations.set(handle.sessionId, this.generationOf(handle.sessionId) + 1);
      this.finished.set(handle.runId, handle);
    }
    this.bySession.clear();
    return active;
  }

  size(): number {
    return this.bySession.size;
  }

  private findByRunId(runId: string): RunHandle | undefined {
    for (const handle of this.bySession.values()) {
      if (handle.runId === runId) return handle;
    }
    return undefined;
  }
}
