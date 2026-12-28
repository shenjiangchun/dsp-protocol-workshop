/**
 * 内网对接 · 数据权限（DataPermissionPort）。对接进度：未对接。
 *
 * 平台事实（资料 D、评估报告 P0-1）：平台鉴权是 SQL 重写，不是表级判定——
 *   POST /api/v1/auth/check_and_rewrite 入参 account_code + sql + datasource_id + param，出参含 auth_sql
 *   （AuthorizationService.rewrite_sql_with_dim_auth 注入 WITH ... WHERE col IN (...) 做行级/维度鉴权）。
 * 只有列密级（内部公开 / 秘密 / 机密，约 61% 为空），没有脱敏；没有租户，主体是 userId + roles + isAdmin（资料 C）。
 *
 * 要做的事：
 *   · authorizeSql（首选）：把 req.sql（已经渲染好的单条语句）、req.datasource、req.principal 交给
 *     check_and_rewrite；返回 { allowed: true, sql: auth_sql } 时，协议平台用重写后的语句执行（行级/维度条件在这里）；
 *     allowed: false 给 denyReason。授权服务不可用就抛错——内核会把错误归成 FORBIDDEN 拒绝执行（fail-closed）。
 *   · check（回退，表级）：按调用者逐表判断能不能读这些列（req.tables[i]），每表一条 PermissionDecision
 *     （table、allowed、reason）。内核只在 authorizeSql 不可用时走它；只实现 check 会静默丢行级权限，所以两个都要接，check 留作兜底。
 *   · 协议自身的密级规则（服务的 risk 不能低于列的密级）由内核在编译期算，这里只回答“这个人能不能读”。
 * 本机的演示实现是对所有人放行（adapters/console/demodata.ts）；intranet 模式下不装它。
 */
import type { DataPermissionPort } from "../ports.ts";
import { notConnected } from "./not-connected.ts";

export const PERMISSION_SPEC = { port: "数据权限（DataPermissionPort）", file: "permission.ts", todo: "authorizeSql 接 check_and_rewrite 的 auth_sql（行级/维度重写）；check 做表级兜底；拿不准时拒绝" } as const;

export function createIntranetPermissionPort(): DataPermissionPort {
  return notConnected<DataPermissionPort>(PERMISSION_SPEC);
}
