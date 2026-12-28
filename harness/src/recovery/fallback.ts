// 模型回退：一个模型或提供方不可用时，换一个继续把这一轮做完。
// 只对“换模型有意义”的失败启用（见 classify.ts）；拒绝、无效请求、内容拦截、上下文超限一律不回退。
// 最多切换 MAX_MODEL_FALLBACKS 次。候选的排序：同一个模型的别的提供方 → 别的提供方 → 同一提供方的别的模型。
// 请求已经发出去过的，用一条说明让模型接着做，不重发用户提示、不丢工具结果；还没发出去的，原样重来。
// 照 Piora 的 model-fallback。内核不认识 SDK 的会话与设置，候选、切换与说明都通过 FallbackHost 这个结构接口。

import { errorMessage, shouldFallback } from "./classify.ts";

export const MAX_MODEL_FALLBACKS = 3;

/** 候选模型的窗口必须比当前对话多出这么多 token，否则排除。 */
export const CONTEXT_MARGIN_TOKENS = 4_096;

export interface FallbackModel {
  provider: string;
  id: string;
  contextWindow: number;
  /** 支持的输入类型，例如 "text"、"image"。 */
  input: readonly string[];
}

export interface FallbackNotice {
  from: string;
  to: string;
  attempt: number;
  content: string;
}

export interface FallbackHost {
  /** 当前模型；每次切换之后重新读取。 */
  current(): FallbackModel | undefined;
  /** 此刻可用的候选，按目录顺序。每次切换之前重新读取。 */
  candidates(): Promise<FallbackModel[]>;
  /** 切换模型。模型不可用时抛错。 */
  switchTo(model: FallbackModel): Promise<void>;
  /** 当前对话已占用的 token 数。 */
  contextTokens?(): number | undefined;
  /** 对话里是否有图片：有图片时只考虑支持图片输入的候选。 */
  requiresImages?(): boolean;
  /** 写一条模型切换说明。triggerTurn 为 true 时顺带继续这一轮。 */
  sendNotice(notice: FallbackNotice, triggerTurn: boolean): Promise<void>;
}

export interface FallbackOptions {
  host: FallbackHost;
  /** 执行一次提示。模型请求确实开始之后调用 admitted。正常返回表示这一轮成功。 */
  run: (admitted: () => void) => Promise<void>;
  /**
   * 这一轮最新的失败：助手消息的错误说明或抛出的错误。
   * 每次失败必须返回一个新的对象（按身份判断是不是新失败）；没有失败返回 undefined。
   */
  failure: () => unknown;
  enabled?: () => boolean;
  /** 运行已不属于当前调用方（被取消、被取代）时抛错。 */
  assertActive?: () => void;
  maxSwitches?: number;
  onSwitch?: (from: string, to: string, attempt: number) => void;
}

export const modelKey = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

export function switchNotice(from: string, to: string): string {
  return `Model automatically switched: ${from} → ${to}. Continue the current task using the existing conversation and tool results. Check completed actions before taking further action; do not restart the task or repeat completed operations.`;
}

/** 请求还没发出去就失败时，只有凭据与模型缺失这类预检错误值得换模型重来。 */
const PREFLIGHT = /no api key|no model selected|authentication|invalid.{0,10}api.?key|model.{0,50}(not found|not available|does not exist)/i;

/** 与调用之前相同的值不算新的失败：避免把上一轮留下的错误当成本轮的。 */
function freshFailure(read: () => unknown, before: unknown): unknown {
  const after = read();
  return after === undefined || after === before ? undefined : after;
}

/** 候选排序：同一模型的别的提供方，然后别的提供方，最后同一提供方的别的模型。组内保持目录顺序。 */
export function rankCandidates(candidates: readonly FallbackModel[], current: FallbackModel | undefined): FallbackModel[] {
  const rank = (model: FallbackModel): number => (model.id === current?.id ? 0 : model.provider !== current?.provider ? 1 : 2);
  return [...candidates].sort((a, b) => rank(a) - rank(b));
}

/** 在恢复留在同一次运行里的前提下换模型继续：继续走 SDK 正常的智能体循环。 */
export async function runWithModelFallback(options: FallbackOptions): Promise<void> {
  const { host } = options;
  const assertActive = options.assertActive ?? ((): void => undefined);
  const enabled = options.enabled ?? ((): boolean => true);
  const maxSwitches = options.maxSwitches ?? MAX_MODEL_FALLBACKS;

  const attempted = new Set<string>();
  const starting = host.current();
  if (starting) attempted.add(modelKey(starting));
  let admitted = false;
  let switches = 0;
  let invoke = (): Promise<void> => options.run(() => {
    admitted = true;
  });

  for (;;) {
    assertActive();
    const before = options.failure();
    let failure: unknown;
    try {
      await invoke();
      assertActive();
      failure = freshFailure(options.failure, before);
      if (failure === undefined) return;
    } catch (error) {
      assertActive();
      // 抛出的是工具、扩展或预检的错误，不足以证明模型调用失败。
      failure = freshFailure(options.failure, before);
      if (failure === undefined) {
        if (admitted || !PREFLIGHT.test(errorMessage(error))) throw error;
        failure = error;
      }
    }
    if (!enabled() || !shouldFallback(failure) || switches >= maxSwitches) throw new Error(errorMessage(failure));

    // 每次切换都重新读取候选：两次尝试之间被停用的模型不能再从旧快照里选出来。
    const current = host.current();
    const contextTokens = host.contextTokens?.();
    const requiresImages = host.requiresImages?.();
    const candidates = rankCandidates(await host.candidates(), current);
    assertActive();
    let selected: FallbackModel | undefined;
    for (const candidate of candidates) {
      if (attempted.has(modelKey(candidate))) continue;
      if (requiresImages && !candidate.input.includes("image")) continue;
      if (contextTokens !== undefined && candidate.contextWindow <= contextTokens + CONTEXT_MARGIN_TOKENS) continue;
      if (switches >= maxSwitches) break;
      if (!enabled()) throw new Error(errorMessage(failure));
      attempted.add(modelKey(candidate));
      switches += 1;
      assertActive();
      try {
        await host.switchTo(candidate);
        assertActive();
        selected = candidate;
        break;
      } catch (error) {
        assertActive();
        if (!shouldFallback(error)) throw error;
      }
    }
    if (!selected) throw new Error(errorMessage(failure));

    const from = current ? modelKey(current) : "unavailable model";
    const to = modelKey(selected);
    options.onSwitch?.(from, to, switches);
    const notice: FallbackNotice = { from, to, attempt: switches, content: switchNotice(from, to) };
    if (admitted) {
      // 请求已经发出去过：用一条继续说明让模型接着做，不重发用户提示，也不丢掉工具结果。
      invoke = () => host.sendNotice(notice, true);
    } else {
      await host.sendNotice(notice, false);
      assertActive();
    }
  }
}
