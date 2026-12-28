// 平台自有的失败规则：接在缺省规则之前（createFailureClassifier）。
// 平台现有的判定只看状态码与消息文字（dataAgent/retry/errorClassifier.ts、retry/modelCallError.ts），
// 网关的原始错误体还没有拿到（资料 B5 无法本地自证），拿到之后再往这里加。

import type { FailureRule } from "../recovery/classify.ts";

export const PLATFORM_FAILURE_RULES: readonly FailureRule[] = [
  // 与平台现有判定同义：429 且带 quota 或 exceeded 字样，不是限流，是额度用完，原样重试没有意义。
  { kind: "quota_exhausted", test: /\b429\b[\s\S]*(quota|exceeded)|(quota|exceeded)[\s\S]*\b429\b/i },
  // 平台的重试净错误码：ECONNRESET、ETIMEDOUT、ENOTFOUND。
  { kind: "transport", test: /\bECONNRESET\b|\bENOTFOUND\b/i },
];
