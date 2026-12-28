// 命令存储的 MySQL 实现，按平台的建表范式写（资料 G 组）。
// - 表名 data_agent_<domain>_<env>、主键 VARCHAR(64)、时间戳 DATETIME(3)；环境后缀由接入方按 DEPLOY_ENV 传进来。
// - 原生 SQL，不走 ORM；事务用连接级的 beginTransaction / commit / rollback，与平台的 withMysqlTransaction 同一种做法。
// - 状态、修订号加一、事件与游标在一个事务里完成：先锁会话的游标行，再做带修订号条件的 UPDATE。
//   同一会话的写入因此按固定顺序拿锁，不会死锁；修订号不符就整个回滚，游标不留空洞。
// - 运行租约放在游标行上：一个会话一行，正好是那个把同会话写入排队的行。拿租约、续租、释放都是
//   一个带行锁的事务：先像分配游标那样 INSERT … ON DUPLICATE KEY 改动这一行拿到排他锁，再读出租约、判定、写回。
//   它和 appendStatus 用的是同一把锁、同一个加锁顺序，所以租约的判定与同会话的状态写入互相排队，多个节点同时来拿也只有一个拿得到。
//   到期判定用的是各个节点的时钟（由构造参数 now 给出，缺省取系统时间）：平台的老版本 MySQL 没有毫秒的库时间，
//   节点之间应当对时；租约时长要远大于时钟偏差。
// 建表语句见 migrations/keel_command_store.sql。契约测试见 test/mysql-store.test.ts，设了 KEEL_MYSQL_URL 才会跑。

import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { CommandError, STATUS_EVENT, TERMINAL_STATUSES, type CommandEvent, type CommandRecord, type RunBudget } from "../command/types.ts";
import { staleRevision, type CommandStore, type RunLease, type StatusChange, type StatusCommit } from "../command/store.ts";

export interface KeelTables {
  commands: string;
  events: string;
  cursors: string;
}

export interface MySqlStoreOptions {
  /** 时钟，只用于租约的到期判定。缺省取系统时间；测试里注入它就能确定地走到期。 */
  now?: () => number;
}

/** 平台的表名约定是 data_agent_<domain><后缀>，后缀 _prod / _uat 由 DEPLOY_ENV 决定。 */
export function keelTables(suffix = ""): KeelTables {
  return {
    commands: `data_agent_keel_commands${suffix}`,
    events: `data_agent_keel_events${suffix}`,
    cursors: `data_agent_keel_cursors${suffix}`,
  };
}

/** 随状态一起可以改的列。其余字段一经写入不可改。 */
const MUTABLE_COLUMNS: Readonly<Record<string, string>> = {
  delivery: "delivery",
  traceId: "trace_id",
  queuedAt: "queued_at",
  expiresAt: "expires_at",
  runId: "run_id",
  attachedRunId: "attached_run_id",
  errorCode: "error_code",
  errorMessage: "error_message",
};

const RECORD_COLUMNS =
  "id, session_id, idempotency_key, subject_json, delivery, source, trace_id, content, status, revision, " +
  "accepted_at, queued_at, expires_at, run_id, attached_run_id, budget_json, error_code, error_message";

interface CommandRow extends RowDataPacket {
  id: string;
  session_id: string;
  idempotency_key: string;
  subject_json: unknown;
  delivery: string;
  source: string;
  trace_id: string | null;
  content: string;
  status: string;
  revision: number | string;
  accepted_at: number | string;
  queued_at: number | string | null;
  expires_at: number | string | null;
  run_id: string | null;
  attached_run_id: string | null;
  budget_json: unknown;
  error_code: string | null;
  error_message: string | null;
}

interface EventRow extends RowDataPacket {
  event_json: unknown;
}

/** 游标行上的租约列。没有租约时三列都是 NULL。 */
interface LeaseRow extends RowDataPacket {
  lease_holder: string | null;
  lease_command_id: string | null;
  lease_expires_at: number | string | null;
}

const optionalNumber = (value: number | string | null | undefined): number | undefined =>
  value === null || value === undefined ? undefined : Number(value);
const optionalString = (value: string | null | undefined): string | undefined => value ?? undefined;
const parseJson = (value: unknown): unknown => (typeof value === "string" ? JSON.parse(value) : value);

function toRecord(row: CommandRow): CommandRecord {
  return {
    commandId: row.id,
    sessionId: row.session_id,
    content: row.content,
    idempotencyKey: row.idempotency_key,
    subject: parseJson(row.subject_json) as CommandRecord["subject"],
    delivery: row.delivery as CommandRecord["delivery"],
    source: row.source as CommandRecord["source"],
    traceId: optionalString(row.trace_id),
    status: row.status as CommandRecord["status"],
    revision: Number(row.revision),
    acceptedAt: Number(row.accepted_at),
    queuedAt: optionalNumber(row.queued_at),
    expiresAt: optionalNumber(row.expires_at),
    runId: optionalString(row.run_id),
    attachedRunId: optionalString(row.attached_run_id),
    budget: (parseJson(row.budget_json) as RunBudget | null) ?? undefined,
    errorCode: optionalString(row.error_code),
    errorMessage: optionalString(row.error_message),
  };
}

function isDuplicateKey(error: unknown): boolean {
  return Boolean(error) && (error as { code?: unknown }).code === "ER_DUP_ENTRY";
}

function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new CommandError("STORE_FAILURE", `租约时长无效：${String(ttlMs)}`);
}

export class MySqlCommandStore implements CommandStore {
  private readonly pool: Pool;
  private readonly tables: KeelTables;
  private readonly now: () => number;

  constructor(pool: Pool, tables: KeelTables = keelTables(), options: MySqlStoreOptions = {}) {
    this.pool = pool;
    this.tables = tables;
    this.now = options.now ?? Date.now;
  }

  async appendCommand(record: CommandRecord): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO ?? (${RECORD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          this.tables.commands,
          record.commandId,
          record.sessionId,
          record.idempotencyKey,
          JSON.stringify(record.subject),
          record.delivery,
          record.source,
          record.traceId ?? null,
          record.content,
          record.status,
          record.revision,
          record.acceptedAt,
          record.queuedAt ?? null,
          record.expiresAt ?? null,
          record.runId ?? null,
          record.attachedRunId ?? null,
          record.budget ? JSON.stringify(record.budget) : null,
          record.errorCode ?? null,
          record.errorMessage ?? null,
        ],
      );
    } catch (error) {
      if (isDuplicateKey(error)) throw new CommandError("STORE_FAILURE", "同一幂等键的命令已经存在", { cause: error });
      throw error;
    }
  }

  appendStatus(commandId: string, change: StatusChange): Promise<StatusCommit> {
    return this.inTransaction(async (connection) => {
      // 命令属于哪个会话不会变：不加锁地读。
      const [owners] = await connection.query<RowDataPacket[]>("SELECT session_id FROM ?? WHERE id = ?", [this.tables.commands, commandId]);
      const sessionId = owners[0]?.session_id;
      if (sessionId === undefined) throw new CommandError("STORE_FAILURE", `命令 ${commandId} 不存在`);

      const cursor = await this.nextCursor(connection, sessionId);
      const assignments: string[] = ["status = ?", "revision = revision + 1"];
      const values: unknown[] = [change.status];
      for (const [field, column] of Object.entries(MUTABLE_COLUMNS)) {
        // 以字段是否出现在 patch 里为准：出现了就写，值是 undefined 就清空。
        if (!Object.prototype.hasOwnProperty.call(change.patch ?? {}, field)) continue;
        const value = (change.patch as Record<string, unknown>)[field];
        assignments.push(`${column} = ?`);
        values.push(value === undefined ? null : value);
      }
      values.push(commandId, change.expectedRevision);
      const [update] = await connection.query<ResultSetHeader>(`UPDATE ?? SET ${assignments.join(", ")} WHERE id = ? AND revision = ?`, [
        this.tables.commands,
        ...values,
      ]);
      if (update.affectedRows !== 1) {
        const [current] = await connection.query<RowDataPacket[]>("SELECT id FROM ?? WHERE id = ?", [this.tables.commands, commandId]);
        await connection.rollback();
        if (current.length === 0) throw new CommandError("STORE_FAILURE", `命令 ${commandId} 不存在`);
        throw staleRevision(commandId);
      }

      const [rows] = await connection.query<CommandRow[]>(`SELECT ${RECORD_COLUMNS} FROM ?? WHERE id = ?`, [this.tables.commands, commandId]);
      const record = toRecord(rows[0]!);
      const event: CommandEvent = { ...change.event, type: STATUS_EVENT[change.status], sessionId, commandId, status: change.status, revision: record.revision, cursor };
      await connection.query("INSERT INTO ?? (session_id, event_cursor, event_json, created_at) VALUES (?, ?, ?, ?)", [
        this.tables.events,
        sessionId,
        cursor,
        JSON.stringify(event),
        new Date(event.timestamp),
      ]);
      return { record, event };
    });
  }

  appendEvent(event: Omit<CommandEvent, "cursor">): Promise<CommandEvent> {
    return this.inTransaction(async (connection) => {
      const cursor = await this.nextCursor(connection, event.sessionId);
      const stored: CommandEvent = { ...event, cursor };
      await connection.query("INSERT INTO ?? (session_id, event_cursor, event_json, created_at) VALUES (?, ?, ?, ?)", [
        this.tables.events,
        event.sessionId,
        cursor,
        JSON.stringify(stored),
        new Date(event.timestamp),
      ]);
      return stored;
    });
  }

  // ── 运行租约 ───────────────────────────────────────────────
  // 三个操作都是：拿住会话游标行的锁 → 读出上面的租约、在 JS 里判定 → 写回 → 提交。
  // 判定与写入都在锁里，别的节点拿不到中间状态。

  async acquireRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<RunLease | undefined> {
    assertTtl(ttlMs);
    return this.inTransaction(async (connection) => {
      const current = await this.lockLease(connection, sessionId);
      const now = this.now();
      // 别人持有且没到期：拿不到。到期了，或者本来就是自己持有的，都可以授予。
      if (current && current.expiresAt > now && current.holder !== holder) return undefined;
      const lease: RunLease = { sessionId, commandId, holder, expiresAt: now + ttlMs };
      await this.writeLease(connection, lease);
      return lease;
    });
  }

  async renewRun(sessionId: string, commandId: string, holder: string, ttlMs: number): Promise<boolean> {
    assertTtl(ttlMs);
    return this.inTransaction(async (connection) => {
      const lease = await this.lockLease(connection, sessionId);
      // 到期之后就不能再续了：从到期的那一刻起，别的节点随时可以接管，持有者不能假设租约还在自己手里。
      if (!lease || lease.holder !== holder || lease.commandId !== commandId || lease.expiresAt <= this.now()) return false;
      await this.writeLease(connection, { ...lease, expiresAt: this.now() + ttlMs });
      return true;
    });
  }

  async releaseRun(sessionId: string, commandId: string, holder: string): Promise<boolean> {
    return this.inTransaction(async (connection) => {
      const lease = await this.lockLease(connection, sessionId);
      if (!lease || lease.holder !== holder || lease.commandId !== commandId) return false;
      await connection.query("UPDATE ?? SET lease_holder = NULL, lease_command_id = NULL, lease_expires_at = NULL WHERE session_id = ?", [
        this.tables.cursors,
        sessionId,
      ]);
      return true;
    });
  }

  async readRunLease(sessionId: string): Promise<RunLease | undefined> {
    const [rows] = await this.pool.query<LeaseRow[]>("SELECT lease_holder, lease_command_id, lease_expires_at FROM ?? WHERE session_id = ?", [
      this.tables.cursors,
      sessionId,
    ]);
    return toLease(rows[0], sessionId);
  }

  /**
   * 拿住会话游标行的锁并读出上面的租约。
   * 先像分配游标那样 INSERT … ON DUPLICATE KEY UPDATE：会话还没有这一行时就把它建出来，并且确定地改动一行，
   * 拿到的一定是排他的记录锁，与 nextCursor 同一种做法。只靠 SELECT … FOR UPDATE 时，不存在的行只能锁间隙，
   * 两个节点同时给一个全新的会话拿租约会都读到“没有租约”。lease_locks 这一列只为这次改动而存在。
   */
  private async lockLease(connection: PoolConnection, sessionId: string): Promise<RunLease | undefined> {
    await connection.query("INSERT INTO ?? (session_id, last_cursor, lease_locks) VALUES (?, 0, 1) ON DUPLICATE KEY UPDATE lease_locks = lease_locks + 1", [
      this.tables.cursors,
      sessionId,
    ]);
    const [rows] = await connection.query<LeaseRow[]>("SELECT lease_holder, lease_command_id, lease_expires_at FROM ?? WHERE session_id = ? FOR UPDATE", [
      this.tables.cursors,
      sessionId,
    ]);
    return toLease(rows[0], sessionId);
  }

  private async writeLease(connection: PoolConnection, lease: RunLease): Promise<void> {
    await connection.query("UPDATE ?? SET lease_holder = ?, lease_command_id = ?, lease_expires_at = ? WHERE session_id = ?", [
      this.tables.cursors,
      lease.holder,
      lease.commandId,
      lease.expiresAt,
      lease.sessionId,
    ]);
  }

  async queryByIdempotencyKey(sessionId: string, idempotencyKey: string): Promise<CommandRecord | undefined> {
    const [rows] = await this.pool.query<CommandRow[]>(
      `SELECT ${RECORD_COLUMNS} FROM ?? WHERE session_id = ? AND idempotency_key = ? LIMIT 1`,
      [this.tables.commands, sessionId, idempotencyKey],
    );
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async readCommand(commandId: string): Promise<CommandRecord | undefined> {
    const [rows] = await this.pool.query<CommandRow[]>(`SELECT ${RECORD_COLUMNS} FROM ?? WHERE id = ? LIMIT 1`, [this.tables.commands, commandId]);
    return rows[0] ? toRecord(rows[0]) : undefined;
  }

  async loadActiveCommands(sessionId: string): Promise<CommandRecord[]> {
    const terminal = [...TERMINAL_STATUSES];
    const [rows] = await this.pool.query<CommandRow[]>(
      `SELECT ${RECORD_COLUMNS} FROM ?? WHERE session_id = ? AND status NOT IN (${terminal.map(() => "?").join(", ")}) ORDER BY accepted_at ASC, id ASC`,
      [this.tables.commands, sessionId, ...terminal],
    );
    return rows.map(toRecord);
  }

  async readEvents(sessionId: string, afterCursor = 0, limit?: number): Promise<CommandEvent[]> {
    const capped = limit === undefined ? "" : ` LIMIT ${Math.max(1, Math.floor(limit))}`;
    const [rows] = await this.pool.query<EventRow[]>(
      `SELECT event_json FROM ?? WHERE session_id = ? AND event_cursor > ? ORDER BY event_cursor ASC${capped}`,
      [this.tables.events, sessionId, afterCursor],
    );
    return rows.map((row) => parseJson(row.event_json) as CommandEvent);
  }

  /**
   * 取会话的下一个游标。这一行上的锁把同一会话的全部写入排成队：
   * 新会话从 1 开始（LAST_INSERT_ID(1)），已有会话加一。随事务提交或回滚，游标因此连续且不重复。
   * 列名不能叫 cursor：CURSOR 在 MySQL 里是保留字。
   */
  private async nextCursor(connection: PoolConnection, sessionId: string): Promise<number> {
    await connection.query("INSERT INTO ?? (session_id, last_cursor) VALUES (?, LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE last_cursor = LAST_INSERT_ID(last_cursor + 1)", [
      this.tables.cursors,
      sessionId,
    ]);
    const [rows] = await connection.query<RowDataPacket[]>("SELECT LAST_INSERT_ID() AS next_cursor");
    return Number(rows[0]!.next_cursor);
  }

  /** 一个连接级事务：成功就提交，出错就回滚并把原因原样抛出，连接总是还回连接池。 */
  private async inTransaction<T>(work: (connection: PoolConnection) => Promise<T>): Promise<T> {
    const connection = await this.pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }
}

function toLease(row: LeaseRow | undefined, sessionId: string): RunLease | undefined {
  if (!row?.lease_holder) return undefined;
  return { sessionId, holder: row.lease_holder, commandId: row.lease_command_id ?? "", expiresAt: Number(row.lease_expires_at) };
}
