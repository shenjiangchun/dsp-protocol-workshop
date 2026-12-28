-- Keel 命令账本的建表语句。
-- 放到 DB_scripts/VersionDB/<YYYYMM>/01_dev/01_SQL/01_mysql_ai_market/migrations/ 下，由 run-mysql-migrations.ts 执行。
-- 范式与 002_create_sessions_turns_messages.sql 一致：data_agent_<domain>_<env>、主键 VARCHAR(64)、
-- 时间戳 DATETIME(3)。这里是 _prod 名；UAT 只把后缀换成 _uat。
-- 没有租户列：平台没有租户概念，隔离靠主体与角色。已认证的主体存在 subject_json 里。
-- 凭据（例如浏览器的 Cookie）不在这里：它们只在内存里随运行传递。

CREATE TABLE IF NOT EXISTS data_agent_keel_commands_prod (
  id VARCHAR(64) PRIMARY KEY COMMENT '命令 ID',
  session_id VARCHAR(64) NOT NULL COMMENT '会话 ID',
  idempotency_key VARCHAR(256) NOT NULL COMMENT '幂等键：同一会话内唯一',
  subject_json JSON NOT NULL COMMENT '已认证的主体：subjectId、roles、可选的 tenantId',
  delivery VARCHAR(16) NOT NULL COMMENT '投递方式：next_turn / steer / follow_up',
  source VARCHAR(16) NOT NULL COMMENT '来源：user / api / system',
  trace_id VARCHAR(64) DEFAULT NULL COMMENT '追踪标识',
  content MEDIUMTEXT NOT NULL COMMENT '命令正文',
  status VARCHAR(16) NOT NULL COMMENT 'accepted / queued / dispatching / running / delivered / completed / failed / cancelled / expired / interrupted',
  revision INT NOT NULL DEFAULT 0 COMMENT '每次状态变化加一；条件写入用它防止并发改写',
  accepted_at BIGINT NOT NULL COMMENT '受理时间，毫秒时间戳',
  queued_at BIGINT DEFAULT NULL COMMENT '入队时间，毫秒时间戳',
  expires_at BIGINT DEFAULT NULL COMMENT '过期时间，毫秒时间戳；出队时已过期则不执行',
  run_id VARCHAR(64) DEFAULT NULL COMMENT '下一轮命令所属的运行',
  attached_run_id VARCHAR(64) DEFAULT NULL COMMENT '转向与跟进附着的运行',
  budget_json JSON DEFAULT NULL COMMENT '命令上的运行预算覆盖：maxTurns、maxTokens、maxDurationMs，没给的项不限',
  error_code VARCHAR(64) DEFAULT NULL,
  error_message TEXT,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_keel_command_key (session_id, idempotency_key),
  KEY idx_keel_command_session_status (session_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 事件流：状态变化与运行生命周期的事件先落盘再分发。游标在会话内连续递增。
-- 列名用 event_cursor 而不是 cursor：CURSOR 在 MySQL 里是保留字。
CREATE TABLE IF NOT EXISTS data_agent_keel_events_prod (
  session_id VARCHAR(64) NOT NULL COMMENT '会话 ID',
  event_cursor BIGINT NOT NULL COMMENT '会话内单调递增的游标，从 1 开始',
  event_json JSON NOT NULL COMMENT '事件全文',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (session_id, event_cursor)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 每个会话一行游标。写入事件之前先对这一行做 INSERT … ON DUPLICATE KEY UPDATE，
-- 行锁把同一会话的写入排成队，游标随事务提交或回滚，不留空洞。
-- 同一行上放着运行租约：多个进程共用一个账本时，一个会话同一时刻只由持有租约的节点执行。
-- 拿租约、续租、释放都先像分配游标那样 INSERT … ON DUPLICATE KEY UPDATE 改动这一行，拿到排他的记录锁，
-- 再读出租约、判定、写回，与上面的排队用的是同一把锁。lease_locks 只为那次改动而存在：会话还没有这一行时，
-- 单靠 SELECT … FOR UPDATE 只能锁间隙，两个节点会都读到“没有租约”。
-- lease_expires_at 是持有者节点的毫秒时钟：节点之间要对时，租约时长要远大于时钟偏差。
-- 已经建过表的环境补四列（老版本 MySQL 没有 ADD COLUMN IF NOT EXISTS，重复执行会报错，执行一次即可）：
--   ALTER TABLE data_agent_keel_cursors_prod
--     ADD COLUMN lease_locks BIGINT NOT NULL DEFAULT 0 COMMENT '每次操作租约加一，只为了拿到这一行的锁',
--     ADD COLUMN lease_holder VARCHAR(128) DEFAULT NULL COMMENT '运行租约的持有者：节点标识',
--     ADD COLUMN lease_command_id VARCHAR(64) DEFAULT NULL COMMENT '租约授予的命令',
--     ADD COLUMN lease_expires_at BIGINT DEFAULT NULL COMMENT '租约到期的毫秒时间戳；到期之后别的节点可以接管';
--   ALTER TABLE data_agent_keel_commands_prod ADD COLUMN budget_json JSON DEFAULT NULL;
CREATE TABLE IF NOT EXISTS data_agent_keel_cursors_prod (
  session_id VARCHAR(64) PRIMARY KEY COMMENT '会话 ID',
  last_cursor BIGINT NOT NULL DEFAULT 0 COMMENT '已经分配到的游标',
  lease_locks BIGINT NOT NULL DEFAULT 0 COMMENT '每次操作租约加一，只为了拿到这一行的锁',
  lease_holder VARCHAR(128) DEFAULT NULL COMMENT '运行租约的持有者：节点标识',
  lease_command_id VARCHAR(64) DEFAULT NULL COMMENT '租约授予的命令',
  lease_expires_at BIGINT DEFAULT NULL COMMENT '租约到期的毫秒时间戳；到期之后别的节点可以接管',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
