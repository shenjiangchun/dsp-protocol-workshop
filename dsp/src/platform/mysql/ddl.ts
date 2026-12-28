/**
 * MySQL 存储的建表语句，按平台的建表范式写（资料 G 组）：
 * 表名 data_agent_<域名><后缀>，后缀 _prod / _uat 由 DEPLOY_ENV 决定；时间戳 DATETIME(3)；软删除 deleted_at；
 * InnoDB、utf8mb4。
 *
 * 与平台范式不同的三处，都是为了同一份语句既能进平台，也能在本机验到底：
 * - JSON 一律存成 TEXT：MySQL 5.5 没有 JSON 类型。校验在应用层做，不靠库。
 * - 时间的小数秒与默认值可以关掉（fractional=false 时是 DATETIME / CURRENT_TIMESTAMP）：
 *   DATETIME(3) 是 5.6 才有的写法。逻辑上的比较与排序不用这些列，用的是带毫秒的 ISO 文本列和毫秒数列。
 * - 主键用业务键（服务 id、服务 id 加版本号、运行号）：它们是天然键，不多造一列 ULID。
 */
export interface DspTables {
  service: string;
  version: string;
  call: string;
  audit: string;
  lease: string;
  job: string;
}

const DOMAIN = {
  service: "data_agent_dsp_service",
  version: "data_agent_dsp_version",
  call: "data_agent_dsp_call",
  audit: "data_agent_dsp_audit",
  lease: "data_agent_dsp_schedule_lease",
  job: "data_agent_dsp_job",
} as const;

/** 表名后缀：平台的 DEPLOY_ENV 决定 prod / uat；没设或是别的值按本机开发处理。 */
export function tableSuffix(env: NodeJS.ProcessEnv = process.env): string {
  const value = (env.DEPLOY_ENV ?? "").trim().toLowerCase();
  if (value === "prod") return "_prod";
  if (value === "uat") return "_uat";
  return "_dev";
}

export function dspTableNames(suffix: string = tableSuffix()): DspTables {
  if (!/^_[a-z0-9]+$/.test(suffix)) throw new RangeError(`表名后缀只能是下划线加小写字母数字，收到「${suffix}」`);
  return {
    service: `${DOMAIN.service}${suffix}`,
    version: `${DOMAIN.version}${suffix}`,
    call: `${DOMAIN.call}${suffix}`,
    audit: `${DOMAIN.audit}${suffix}`,
    lease: `${DOMAIN.lease}${suffix}`,
    job: `${DOMAIN.job}${suffix}`,
  };
}

export interface DdlOptions {
  /** 时间列带不带小数秒。目标库低于 5.6 时传 false。默认带。 */
  fractional?: boolean;
}

/**
 * 五张表的建表语句，都是 IF NOT EXISTS，可以重复执行。
 * 不带小数秒时（MySQL 5.5）时间列也不给默认值：那个版本的 DATETIME 不接受 CURRENT_TIMESTAMP 作默认值，
 * 时间一律由存储显式写入，不依赖库的默认值。
 */
export function dspDdl(tables: DspTables, options: DdlOptions = {}): string[] {
  const fractional = options.fractional !== false;
  const ts = fractional ? "DATETIME(3)" : "DATETIME";
  const now = fractional ? "CURRENT_TIMESTAMP(3)" : "CURRENT_TIMESTAMP";
  const tail = `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
  const stamps = fractional
    ? `
  created_at ${ts} NOT NULL DEFAULT ${now},
  updated_at ${ts} NOT NULL DEFAULT ${now} ON UPDATE ${now},
  deleted_at ${ts} DEFAULT NULL`
    : `
  created_at ${ts} NOT NULL,
  updated_at ${ts} NOT NULL,
  deleted_at ${ts} DEFAULT NULL`;
  const createdAt = fractional ? `created_at ${ts} NOT NULL DEFAULT ${now}` : `created_at ${ts} NOT NULL`;
  return [
    `CREATE TABLE IF NOT EXISTS ${tables.service} (
  id VARCHAR(128) NOT NULL COMMENT '服务标识（协议 id）',
  name VARCHAR(255) NOT NULL COMMENT '服务名称',
  revision INT NOT NULL DEFAULT 0 COMMENT '修订号，条件写入用',
  enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否启用',
  active_version INT DEFAULT NULL COMMENT '当前生效版本号，从未激活为空',
  record_json MEDIUMTEXT NOT NULL COMMENT '服务记录全文（JSON）',${stamps},
  PRIMARY KEY (id)
) ${tail} COMMENT='数据服务'`,
    `CREATE TABLE IF NOT EXISTS ${tables.version} (
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  version INT NOT NULL COMMENT '版本号，只增',
  state VARCHAR(16) NOT NULL COMMENT 'draft / active / retired',
  activatable TINYINT(1) NOT NULL DEFAULT 0 COMMENT '零编译错误且允许激活',
  content_hash VARCHAR(64) NOT NULL COMMENT '协议内容哈希，评审绑定它',
  record_json MEDIUMTEXT NOT NULL COMMENT '版本记录全文（JSON，不含编译计划）',${stamps},
  PRIMARY KEY (service_id, version)
) ${tail} COMMENT='数据服务版本'`,
    `CREATE TABLE IF NOT EXISTS ${tables.call} (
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
  started_at ${ts} NOT NULL COMMENT '开始时间，供运维查询',
  ended_at ${ts} NOT NULL COMMENT '结束时间，供运维查询',
  ${createdAt},
  deleted_at ${ts} DEFAULT NULL,
  PRIMARY KEY (run_id),
  KEY idx_call_started (started_at_ms),
  KEY idx_call_service (service_id, started_at_ms)
) ${tail} COMMENT='对外调用的记录'`,
    `CREATE TABLE IF NOT EXISTS ${tables.audit} (
  id VARCHAR(64) NOT NULL COMMENT 'ULID',
  seq BIGINT NOT NULL AUTO_INCREMENT COMMENT '写入顺序',
  type VARCHAR(16) NOT NULL COMMENT 'save / activate / upgrade / rollback / disable / enable',
  service_id VARCHAR(128) NOT NULL COMMENT '服务标识',
  actor_id VARCHAR(64) NOT NULL COMMENT '操作人',
  version INT DEFAULT NULL COMMENT '版本号',
  at_text VARCHAR(40) NOT NULL COMMENT '发生时间，ISO 文本',
  at_ms BIGINT NOT NULL COMMENT '发生时间的毫秒数',
  detail_json TEXT COMMENT '诊断数据（JSON），不含凭据',
  ${createdAt},
  deleted_at ${ts} DEFAULT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_audit_seq (seq),
  KEY idx_audit_service (service_id, at_ms)
) ${tail} COMMENT='审计事件，只追加'`,
    // 定时触发的租约：键是「任务号@计划触发的时刻」，同一次触发全集群只有一个节点拿得到。过期的行只为清理留着。
    `CREATE TABLE IF NOT EXISTS ${tables.lease} (
  lease_key VARCHAR(191) NOT NULL COMMENT '任务号加计划触发的时刻（毫秒时间戳）',
  holder VARCHAR(64) NOT NULL COMMENT '拿到这一次触发的节点与凭据',
  expires_at_ms BIGINT NOT NULL COMMENT '租约的过期时间，毫秒时间戳；之后这一行可以被改写',
  ${createdAt},
  PRIMARY KEY (lease_key),
  KEY idx_lease_expiry (expires_at_ms)
) ${tail} COMMENT='定时触发的租约'`,
    // 异步任务（Prefer: respond-async）：重启后 running 的任务由启动对账处理（纯读重跑，含写的标中断）。
    `CREATE TABLE IF NOT EXISTS ${tables.job} (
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
  ${createdAt},
  deleted_at ${ts} DEFAULT NULL,
  PRIMARY KEY (job_id),
  KEY idx_job_status (status, created_at_text)
) ${tail} COMMENT='异步任务'`,
  ];
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** ULID：10 位时间（毫秒）加 16 位随机，按字典序即按时间排序。 */
export function ulid(now: number = Date.now(), random: () => number = Math.random): string {
  let time = Math.max(0, Math.floor(now));
  let head = "";
  for (let i = 0; i < 10; i += 1) {
    head = ALPHABET[Math.floor(time % 32)] + head;
    time = Math.floor(time / 32);
  }
  let tail = "";
  for (let i = 0; i < 16; i += 1) tail += ALPHABET[Math.min(31, Math.floor(random() * 32))];
  return head + tail;
}

/** ISO 时间 → MySQL 的 DATETIME 文本（UTC）。解析不了返回 undefined。 */
export function toMySqlTime(iso: string, fractional = true): string | undefined {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  const d = new Date(ms);
  const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
  const base = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return fractional ? `${base}.${pad(d.getUTCMilliseconds(), 3)}` : base;
}
