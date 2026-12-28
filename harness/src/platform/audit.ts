// 审计适配：门禁的审阅记录落到平台现有的审计日志表（资料 H1：data_agent_audit_logs_*）。
// 表的必填列只有 id、action、resource_type，其余可空；平台已有写失败兜底（auditFallbackWriter.ts）。
// 这里只做形状转换：谁来真正写库由接入方提供。

import type { ReviewRecord } from "../gate/review.ts";

/** 与平台 auditLogRepository.append 的入参同形。 */
export interface AuditLogInput {
  userId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  result?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  detail?: unknown;
}

export interface AuditLogAppender {
  append(input: AuditLogInput): Promise<void>;
}

export const REVIEW_RESOURCE_TYPE = "keel_tool_review";

/** 审阅记录的每一次状态变化写一行审计：先写下“已批准”，工具才被执行。 */
export function reviewAuditor(appender: AuditLogAppender): (record: ReviewRecord) => Promise<void> {
  return async (record) => {
    await appender.append({
      userId: record.subjectId ?? null,
      action: `keel.tool_review.${record.status}`,
      resourceType: REVIEW_RESOURCE_TYPE,
      resourceId: record.id,
      result: record.status,
      detail: record,
    });
  };
}
