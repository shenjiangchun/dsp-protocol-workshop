/**
 * 内网对接 · 脚本沙箱（SandboxPort）。对接进度：已内置。
 *
 * 内置沙箱（platform/local/sandbox）在独立 worker 线程里跑 javascript，脚本放进 node:vm 的空白上下文，
 * 构造器逃逸路线被切断，创建时跑一遍隔离自检（fs、网络、构造器逃逸、死循环超时），全过才 isAvailable=true。
 * 平台有自己的沙箱服务（或单独的执行集群）时，把 createIntranetSandbox 换成对平台的调用即可——协议与运行期都不感知。
 */
import type { SandboxPort } from "../ports.ts";
import { createLocalSandbox } from "../local/sandbox/sandbox.ts";

export function createIntranetSandbox(): SandboxPort & { verification: Promise<boolean> } {
  return createLocalSandbox();
}
