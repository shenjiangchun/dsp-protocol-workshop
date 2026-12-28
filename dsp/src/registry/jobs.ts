/**
 * 定时任务的登记簿。注册表在激活、启用、禁用、换版本时调它；调度器在节点启动与周期对账时也调它（sync）。
 *
 * 任务标识由这里定：服务标识@版本号#序号。激活过的版本内容不变，所以同一个任务号对应的表达式与时区也不变；
 * 对账时已经登记着的任务号不重排定时器。
 */
import type { ScheduledJob, SchedulerPort } from "../platform/ports.ts";
import type { Plan } from "../protocol/plan.ts";
import type { RegistryStore, ScheduledJobInfo, ServiceRecord, VersionRecord } from "./types.ts";

export interface JobBookOptions {
  store: Pick<RegistryStore, "listServices" | "getVersion">;
  schedule: { port: SchedulerPort; buildJob: (info: ScheduledJobInfo) => ScheduledJob };
}

export interface JobSync {
  registered: string[];
  cancelled: string[];
}

export interface JobBook {
  /** 登记这个版本的全部定时任务。 */
  register(service: ServiceRecord, record: VersionRecord): void;
  /** 取消这个版本的全部定时任务。 */
  cancel(serviceId: string, version: number | undefined): Promise<void>;
  /**
   * 对账：按存储里现在的状态登记或取消任务。多节点时每个节点启动时与周期性地调用，
   * 别的节点做的激活、禁用、换版本才会反映到本节点的调度器。
   */
  sync(): Promise<JobSync>;
}

/** 计划里的 schedule 暴露，按声明顺序。 */
export function scheduleExposes(plan: Plan): ScheduledJobInfo["expose"][] {
  return plan.expose.filter((expose): expose is ScheduledJobInfo["expose"] => expose.kind === "schedule");
}

export const jobId = (serviceId: string, version: number, index: number): string => `${serviceId}@${version}#${index}`;

export function createJobBook(options: JobBookOptions): JobBook {
  const { store, schedule } = options;

  async function cancel(serviceId: string, version: number | undefined): Promise<void> {
    if (version === undefined) return;
    const record = await store.getVersion(serviceId, version);
    const count = record?.plan === undefined ? 0 : scheduleExposes(record.plan).length;
    for (let index = 0; index < count; index += 1) schedule.port.cancel(jobId(serviceId, version, index));
  }

  return {
    register(service, record) {
      const plan = record.plan;
      if (plan === undefined) return;
      for (const [index, expose] of scheduleExposes(plan).entries()) {
        const job = schedule.buildJob({ serviceId: service.id, version: record.version, ownerId: service.ownerId, plan, expose });
        schedule.port.schedule({ ...job, id: jobId(service.id, record.version, index) });
      }
    },
    cancel,
    async sync(): Promise<JobSync> {
      const registered: string[] = [];
      const cancelled: string[] = [];
      const listed = schedule.port.list?.() ?? [];
      const expected = new Set<string>();
      for (const service of await store.listServices()) {
        if (!service.enabled || service.activeVersion === undefined) continue;
        const record = await store.getVersion(service.id, service.activeVersion);
        const plan = record?.plan;
        if (record === undefined || plan === undefined) continue;
        for (const [index, expose] of scheduleExposes(plan).entries()) {
          const id = jobId(service.id, record.version, index);
          expected.add(id);
          if (listed.includes(id)) continue;
          const job = schedule.buildJob({ serviceId: service.id, version: record.version, ownerId: service.ownerId, plan, expose });
          schedule.port.schedule({ ...job, id });
          registered.push(id);
        }
      }
      for (const id of listed) {
        if (expected.has(id)) continue;
        schedule.port.cancel(id);
        cancelled.push(id);
      }
      return { registered, cancelled };
    },
  };
}
