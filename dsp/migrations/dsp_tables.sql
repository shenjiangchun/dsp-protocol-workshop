-- 协议化数据服务的建表语句。由 scripts/ddl.ts 生成，不要手改；改表先改 src/platform/mysql/ddl.ts 再重新生成。
-- 都是 IF NOT EXISTS，可以重复执行。放到平台的建表流程里按环境执行对应的一段。
-- 与平台范式的差别：JSON 存成 TEXT（应用层校验）；主键用业务键；时间列带毫秒（DATETIME(3)）。

-- ───────── 生产（表名后缀 _prod）─────────
CREATE TABLE IF NOT EXISTS data_agent_dsp_service_prod (
  id VARCHAR(128) NOT NULL COMMENT '服务标识（协议 id）',
  name VARCHAR(255) NOT NULL COMMENT '服务名称',
  revision INT NOT NULL DEFAULT 0 COMMENT '修订号，条件写入用',
  enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否启用',
  active_version INT DEFAULT NULL COMMENT '当前生效版本号，从未激活为空',
  record_json MEDIUMTEXT NOT NULL COMMENT '服务记录全文（JSON）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='数据服务'

CREATE TABLE IF NOT EXISTS data_agent_dsp_version_prod (
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号，只增',
  state VARCHAR(16) NOT NULL COMMENT 'draft / active / retired',
  activatable TINYINT(1) NOT NULL DEFAULT 0 COMMENT '零编译错误且允许激活',
  content_hash VARCHAR(64) NOT NULL COMMENT '协议内容哈希，评审绑定它',
  record_json MEDIUMTEXT NOT NULL COMMENT '版本记录全文（JSON，不含编译计划）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (service_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='数据服务版本'

CREATE TABLE IF NOT EXISTS data_agent_dsp_call_prod (
  run_id VARCHAR(64) NOT NULL COMMENT '运行号',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号',
  trigger_kind VARCHAR(16) NOT NULL COMMENT '触发方式',
  caller_id VARCHAR(64) NOT NULL COMMENT '调用者标识',
  status VARCHAR(16) NOT NULL COMMENT 'ok / error / cancelled',
  error_code VARCHAR(64) DEFAULT NULL COMMENT '出错时的错误码',
  started_at_text VARCHAR(40) NOT NULL COMMENT '开始时间，ISO 文本',
  started_at_ms BIGINT NOT NULL COMMENT '开始时间的毫秒数，比较与排序用',
  ended_at_text VARCHAR(40) NOT NULL COMMENT '结束时间，ISO 文本',
  elapsed_ms INT NOT NULL COMMENT '耗时毫秒',
  cached TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否命中结果缓存',
  caller_service_id VARCHAR(128) DEFAULT NULL COMMENT '被嵌套调用时的调用方服务',
  db_calls INT NOT NULL DEFAULT 0 COMMENT '查库次数',
  http_calls INT NOT NULL DEFAULT 0 COMMENT '出站次数',
  steps_json TEXT NOT NULL COMMENT '每步的运行信息（JSON），不含任何原始行',
  started_at DATETIME(3) NOT NULL COMMENT '开始时间，供运维查询',
  ended_at DATETIME(3) NOT NULL COMMENT '结束时间，供运维查询',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (run_id),
  KEY idx_call_started (started_at_ms),
  KEY idx_call_service (service_id, started_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='对外调用的记录'

CREATE TABLE IF NOT EXISTS data_agent_dsp_audit_prod (
  id VARCHAR(64) NOT NULL COMMENT 'ULID',
  seq BIGINT NOT NULL AUTO_INCREMENT COMMENT '写入顺序',
  type VARCHAR(16) NOT NULL COMMENT 'save / activate / upgrade / rollback / disable / enable',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  actor_id VARCHAR(64) NOT NULL COMMENT '操作人',
  version INT DEFAULT NULL COMMENT '版本号',
  at_text VARCHAR(40) NOT NULL COMMENT '发生时间，ISO 文本',
  at_ms BIGINT NOT NULL COMMENT '发生时间的毫秒数',
  detail_json TEXT COMMENT '诊断数据（JSON），不含凭据',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_audit_seq (seq),
  KEY idx_audit_service (service_id, at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='审计事件，只追加'

CREATE TABLE IF NOT EXISTS data_agent_dsp_schedule_lease_prod (
  lease_key VARCHAR(191) NOT NULL COMMENT '任务号加计划触发的时刻（毫秒时间戳）',
  holder VARCHAR(64) NOT NULL COMMENT '拿到这一次触发的节点与凭据',
  expires_at_ms BIGINT NOT NULL COMMENT '租约的过期时间，毫秒时间戳；之后这一行可以被改写',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (lease_key),
  KEY idx_lease_expiry (expires_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='定时触发的租约'

CREATE TABLE IF NOT EXISTS data_agent_dsp_job_prod (
  job_id VARCHAR(64) NOT NULL COMMENT '任务号',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号',
  caller_id VARCHAR(64) NOT NULL COMMENT '发起者标识',
  status VARCHAR(16) NOT NULL COMMENT 'running / ok / error / interrupted',
  has_write TINYINT(1) NOT NULL DEFAULT 0 COMMENT '含写操作：重启不自动重跑',
  inputs_json MEDIUMTEXT NOT NULL COMMENT '校验后的入参（JSON）',
  created_at_text VARCHAR(40) NOT NULL COMMENT '创建时间，ISO 文本',
  started_at_text VARCHAR(40) DEFAULT NULL COMMENT '开始执行时间，ISO 文本',
  ended_at_text VARCHAR(40) DEFAULT NULL COMMENT '结束时间，ISO 文本',
  error_json TEXT DEFAULT NULL COMMENT '出错信息（JSON）',
  result_json TEXT DEFAULT NULL COMMENT '成功结果摘要（JSON）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (job_id),
  KEY idx_job_status (status, created_at_text)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='异步任务'

-- ───────── UAT（表名后缀 _uat）─────────
CREATE TABLE IF NOT EXISTS data_agent_dsp_service_uat (
  id VARCHAR(128) NOT NULL COMMENT '服务标识（协议 id）',
  name VARCHAR(255) NOT NULL COMMENT '服务名称',
  revision INT NOT NULL DEFAULT 0 COMMENT '修订号，条件写入用',
  enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否启用',
  active_version INT DEFAULT NULL COMMENT '当前生效版本号，从未激活为空',
  record_json MEDIUMTEXT NOT NULL COMMENT '服务记录全文（JSON）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='数据服务'

CREATE TABLE IF NOT EXISTS data_agent_dsp_version_uat (
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号，只增',
  state VARCHAR(16) NOT NULL COMMENT 'draft / active / retired',
  activatable TINYINT(1) NOT NULL DEFAULT 0 COMMENT '零编译错误且允许激活',
  content_hash VARCHAR(64) NOT NULL COMMENT '协议内容哈希，评审绑定它',
  record_json MEDIUMTEXT NOT NULL COMMENT '版本记录全文（JSON，不含编译计划）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (service_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='数据服务版本'

CREATE TABLE IF NOT EXISTS data_agent_dsp_call_uat (
  run_id VARCHAR(64) NOT NULL COMMENT '运行号',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号',
  trigger_kind VARCHAR(16) NOT NULL COMMENT '触发方式',
  caller_id VARCHAR(64) NOT NULL COMMENT '调用者标识',
  status VARCHAR(16) NOT NULL COMMENT 'ok / error / cancelled',
  error_code VARCHAR(64) DEFAULT NULL COMMENT '出错时的错误码',
  started_at_text VARCHAR(40) NOT NULL COMMENT '开始时间，ISO 文本',
  started_at_ms BIGINT NOT NULL COMMENT '开始时间的毫秒数，比较与排序用',
  ended_at_text VARCHAR(40) NOT NULL COMMENT '结束时间，ISO 文本',
  elapsed_ms INT NOT NULL COMMENT '耗时毫秒',
  cached TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否命中结果缓存',
  caller_service_id VARCHAR(128) DEFAULT NULL COMMENT '被嵌套调用时的调用方服务',
  db_calls INT NOT NULL DEFAULT 0 COMMENT '查库次数',
  http_calls INT NOT NULL DEFAULT 0 COMMENT '出站次数',
  steps_json TEXT NOT NULL COMMENT '每步的运行信息（JSON），不含任何原始行',
  started_at DATETIME(3) NOT NULL COMMENT '开始时间，供运维查询',
  ended_at DATETIME(3) NOT NULL COMMENT '结束时间，供运维查询',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (run_id),
  KEY idx_call_started (started_at_ms),
  KEY idx_call_service (service_id, started_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='对外调用的记录'

CREATE TABLE IF NOT EXISTS data_agent_dsp_audit_uat (
  id VARCHAR(64) NOT NULL COMMENT 'ULID',
  seq BIGINT NOT NULL AUTO_INCREMENT COMMENT '写入顺序',
  type VARCHAR(16) NOT NULL COMMENT 'save / activate / upgrade / rollback / disable / enable',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  actor_id VARCHAR(64) NOT NULL COMMENT '操作人',
  version INT DEFAULT NULL COMMENT '版本号',
  at_text VARCHAR(40) NOT NULL COMMENT '发生时间，ISO 文本',
  at_ms BIGINT NOT NULL COMMENT '发生时间的毫秒数',
  detail_json TEXT COMMENT '诊断数据（JSON），不含凭据',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_audit_seq (seq),
  KEY idx_audit_service (service_id, at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='审计事件，只追加'

CREATE TABLE IF NOT EXISTS data_agent_dsp_schedule_lease_uat (
  lease_key VARCHAR(191) NOT NULL COMMENT '任务号加计划触发的时刻（毫秒时间戳）',
  holder VARCHAR(64) NOT NULL COMMENT '拿到这一次触发的节点与凭据',
  expires_at_ms BIGINT NOT NULL COMMENT '租约的过期时间，毫秒时间戳；之后这一行可以被改写',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (lease_key),
  KEY idx_lease_expiry (expires_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='定时触发的租约'

CREATE TABLE IF NOT EXISTS data_agent_dsp_job_uat (
  job_id VARCHAR(64) NOT NULL COMMENT '任务号',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号',
  caller_id VARCHAR(64) NOT NULL COMMENT '发起者标识',
  status VARCHAR(16) NOT NULL COMMENT 'running / ok / error / interrupted',
  has_write TINYINT(1) NOT NULL DEFAULT 0 COMMENT '含写操作：重启不自动重跑',
  inputs_json MEDIUMTEXT NOT NULL COMMENT '校验后的入参（JSON）',
  created_at_text VARCHAR(40) NOT NULL COMMENT '创建时间，ISO 文本',
  started_at_text VARCHAR(40) DEFAULT NULL COMMENT '开始执行时间，ISO 文本',
  ended_at_text VARCHAR(40) DEFAULT NULL COMMENT '结束时间，ISO 文本',
  error_json TEXT DEFAULT NULL COMMENT '出错信息（JSON）',
  result_json TEXT DEFAULT NULL COMMENT '成功结果摘要（JSON）',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) DEFAULT NULL,
  PRIMARY KEY (job_id),
  KEY idx_job_status (status, created_at_text)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='异步任务'
