/**
 * 定时触发租约的 MySQL 实现：一张表，一条语句。
 *
 * 键是「任务号@计划触发的时刻」。插入成功就是拿到；键已经存在且没过期时什么都没改，等于没拿到；
 * 过期了就被新值改写。行锁由 INSERT … ON DUPLICATE KEY UPDATE 提供，几个节点同时到点也只有一个插得进去。
 * 过期的行只是留着给清理用：租约时长（默认 7 天）远大于任何一次触发的到点偏差。
 * 调用方每次拿租约都要给一个新的 holder（例如节点名加随机数）：拿没拿到，看读回来的那一行是不是自己刚写的那一份。
 */
import type { ScheduleLease } from "../ports.ts";
import type { Db } from "./pool.ts";

export interface MySqlScheduleLeaseOptions {
  db: Db;
  table: string;
  now?: () => number;
}

/** 每拿多少次租约顺手清一次过期行。 */
const PURGE_EVERY = 200;
/** 过期多久之后的行才删。 */
const PURGE_AFTER_MS = 86_400_000;

export function createMySqlScheduleLease(options: MySqlScheduleLeaseOptions): ScheduleLease {
  const now = options.now ?? ((): number => Date.now());
  let count = 0;
  return {
    async acquire(key, holder, ttlMs) {
      const at = now();
      const expiresAt = at + Math.max(1000, ttlMs);
      await options.db.query(
        `INSERT INTO ${options.table} (lease_key, holder, expires_at_ms, created_at) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           holder = IF(expires_at_ms <= ?, VALUES(holder), holder),
           expires_at_ms = IF(expires_at_ms <= ?, VALUES(expires_at_ms), expires_at_ms)`,
        [key, holder, expiresAt, new Date(at).toISOString().slice(0, 19).replace("T", " "), at, at],
      );
      // 拿没拿到看这一行现在是不是自己刚写的那一份：没过期的旧租约不会被改写，读回来的还是旧值
      const rows = (await options.db.query(`SELECT holder, expires_at_ms FROM ${options.table} WHERE lease_key = ?`, [key])).rows;
      count += 1;
      if (count % PURGE_EVERY === 0) await options.db.query(`DELETE FROM ${options.table} WHERE expires_at_ms < ?`, [at - PURGE_AFTER_MS]);
      const current = rows[0];
      return current?.holder === holder && Number(current.expires_at_ms) === expiresAt;
    },
  };
}
