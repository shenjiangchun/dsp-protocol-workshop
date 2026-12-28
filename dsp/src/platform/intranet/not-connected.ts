/**
 * 内网对接里“还没接”的端口：装上一个每个方法都报“未对接”的对象，而不是启动就停。
 * 这样可以一项一项地接：接好一项验一项，用到没接的那项时才报错，报错里写清楚改哪个文件、对接什么。
 */
import { DspError } from "../../core/errors.ts";

export interface NotConnectedSpec {
  /** 端口名，例如 只读查询（QueryPort）。 */
  readonly port: string;
  /** 该改的文件名，例如 query.ts。 */
  readonly file: string;
  /** 一句话：要接的是平台上的什么。 */
  readonly todo: string;
}

/** 启动时列出来的一项：端口名加文件。 */
export const pendingLabel = (spec: NotConnectedSpec): string => `${spec.port}（src/platform/intranet/${spec.file}）`;

/** 用到没接的方法时抛的错：TOOL 类，说明改哪里。 */
export function notConnectedError(spec: NotConnectedSpec, method: string): DspError {
  return new DspError({
    code: "TOOL",
    message: `未对接：${spec.port}的 ${method} 还没有接到内网服务`,
    hint: `在 src/platform/intranet/${spec.file} 里实现它：${spec.todo}。接好后跑 npm run platform:check，确认没有改对接目录以外的文件。`,
  });
}

/** 一旦被当成 Promise 或被序列化时不抛错的对象成员：没有它们，日志与 await 会把未对接的端口当成炸掉的 Promise。 */
const INERT = new Set(["then", "toJSON", "constructor", "inspect", Symbol.toPrimitive]);

/**
 * 一个没接的端口：读任何方法名都得到一个抛错的方法。
 * 沙箱、渲染这类要先问“可不可用”“有哪些目标”的端口不能用它——那会直接抛错；给它们手写桩，让询问类的方法返回“没有”。
 */
export function notConnected<T extends object>(spec: NotConnectedSpec): T {
  return new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || INERT.has(prop)) return undefined;
      return (): never => {
        throw notConnectedError(spec, prop);
      };
    },
  }) as T;
}
