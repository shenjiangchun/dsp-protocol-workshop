/**
 * 通知端口的本机替身（决策 D140）：把通知写进发件箱目录，每封一个 JSON 文件。
 * 生产上平台有自己的通知服务（邮件、即信），对接时把这个端口整个替换掉；本机与内网默认都用这个替身。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { NotifyPort, NotifyRequest } from "../ports.ts";

export interface OutboxNotifyOptions {
  dir: string;
  now?: () => Date;
}

/** 发件箱替身：目录不存在就建，每封通知一个带时间戳与随机号的 JSON 文件。 */
export function createOutboxNotifyPort(options: OutboxNotifyOptions): NotifyPort {
  mkdirSync(options.dir, { recursive: true });
  const now = options.now ?? ((): Date => new Date());
  return {
    async send(req: NotifyRequest) {
      const at = now();
      const stamp = at.toISOString().replace(/[:.]/g, "-");
      const file = join(options.dir, `${stamp}-${randomUUID()}.json`);
      writeFileSync(file, `${JSON.stringify({ to: req.to, subject: req.subject, body: req.body, at: at.toISOString() }, null, 2)}\n`, "utf8");
    },
  };
}
