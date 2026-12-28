/**
 * 内置脚本沙箱（SandboxPort）：只跑 javascript（协议里 script 步骤的语言约定）。
 *
 * JavaScript 在独立 worker 线程里跑，脚本放进 node:vm 的空白上下文：
 *   - 上下文里只有白名单全局（数据、常用内建对象、定时器、console），没有 process、require、fetch 等；
 *   - Function.prototype.constructor 被换成抛错函数——任何函数上的 .constructor 都到不了宿主，
 *     构造器逃逸（(()=>{}).constructor('return process')()）走不通；
 *   - 同步死循环由 runInContext 的 timeout 兜底，异步死循环由主线程的计时器兜底（整个 worker 直接终止）；
 *   - 内存上限走 worker 的 resourceLimits；结果经结构化克隆送回，函数、类这类值返回不了就报错。
 * 创建时启动隔离自检（探测 process/require/fetch、构造器逃逸、死循环超时），全过才 isAvailable=true；
 * 自检失败时 run 直接拒绝。平台要换成自己的沙箱服务时整个替换这个端口。
 */
import { Worker } from "node:worker_threads";
import type { SandboxPort, SandboxRequest } from "../../ports.ts";

const DEFAULT_MEMORY_MB = 512;
/** 上下文里放行的全局（从 worker 线程自己的 realm 取）。 */
const ALLOWED_GLOBALS = [
  "Math", "JSON", "Date", "Number", "String", "Boolean", "Array", "Object", "Map", "Set", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
  "BigInt", "Promise", "parseInt", "parseFloat", "isNaN", "isFinite", "Infinity", "NaN", "undefined",
  "decodeURIComponent", "encodeURIComponent", "decodeURI", "encodeURI",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "structuredClone", "Intl",
] as const;

/** 塞给 worker 的引导代码：与主进程隔离，只在它自己的线程里碰 vm 与 require。 */
const BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const post = (message) => { try { parentPort.postMessage(message); } catch { parentPort.postMessage({ ok: false, message: "结果无法返回（不可序列化）" }); } };
try {
  const sandboxGlobal = Object.create(null);
  for (const name of workerData.globals) sandboxGlobal[name] = globalThis[name];
  sandboxGlobal.console = console;
  sandboxGlobal.__args = workerData.args;
  const context = vm.createContext(sandboxGlobal);
  // 切断构造器逃逸：vm 上下文与宿主共享内建对象，把 Function.prototype.constructor 拿走，任何函数的 .constructor 都断了
  vm.runInContext("Object.defineProperty(Function.prototype, 'constructor', { value: function () { throw new Error('沙箱里不能用构造器逃逸'); }, configurable: false, writable: false });", context);
  // 上下文 realm 自带的 Function 与 eval 也不留（它们虽跑在上下文里，纵深防御还是封掉）
  vm.runInContext("this.Function = undefined; this.eval = undefined;", context);
  let value;
  try {
    value = vm.runInContext(workerData.code, context, { timeout: workerData.syncTimeoutMs, filename: "script.js" });
  } catch (err) {
    post({ ok: false, message: String((err && err.message) || err) });
  }
  if (value !== undefined) {
    Promise.resolve(value).then(
      (result) => post({ ok: true, value: result }),
      (err) => post({ ok: false, message: String((err && err.message) || err) }),
    );
  }
} catch (err) {
  post({ ok: false, message: String((err && err.message) || err) });
}
`;

/** 脚本约定是 export default 一个（异步）函数；vm 不认 export，剥掉再包一层调用。 */
export function wrapScript(code: string): string {
  if (/\bimport\s*(\(|["'{])/.test(code)) throw new Error("脚本里不能用 import：沙箱不提供模块加载");
  const stripped = code.replace(/^\s*export\s+default\s+/, "").replace(/;\s*$/, "");
  return `(async () => { const __fn = (${stripped}); return await __fn(__args); })()`;
}

/** 隔离自检：探测脚本跑一圈，fs、网络、构造器逃逸都得够不着。 */
const PROBE = `
export default async function () {
  const escape = (get) => { try { get(); return "逃逸了"; } catch (err) { return "被挡"; } };
  return {
    process: typeof process,
    require: typeof require,
    fetch: typeof fetch,
    worker: typeof Worker,
    newFunction: typeof Function,
    evalGlobal: typeof eval,
    constructorEscape: escape(() => (() => {}).constructor("return process")),
    objectConstructor: escape(() => ({}).constructor.constructor("return process")),
  };
}
`;

/** 探测脚本的通过标准：全局拿不到，两条构造器逃逸路线都被挡。 */
function probePassed(detail: Record<string, unknown>): boolean {
  const absent = ["process", "require", "fetch", "worker", "newFunction", "evalGlobal"].every((key) => detail[key] === "undefined");
  const escapes = detail["constructorEscape"] === "被挡" && detail["objectConstructor"] === "被挡";
  return absent && escapes;
}

interface WorkerReply {
  ok: boolean;
  value?: unknown;
  message?: string;
}

/** 内置沙箱。自检在创建时启动，isAvailable 直到自检全过才返回 true。 */
export function createLocalSandbox(): SandboxPort & { verification: Promise<boolean> } {
  let jsVerified = false;
  const verification = (async (): Promise<boolean> => {
    try {
      const detail = (await runInWorker({ code: wrapScript(PROBE), args: {}, timeoutMs: 3000 })) as Record<string, unknown>;
      jsVerified = probePassed(detail);
      if (!jsVerified) {
        console.warn(`[dsp] 沙箱自检没通过，script 步骤保持禁用：${JSON.stringify(detail)}`);
        return false;
      }
      // 超时也要真的管得住：死循环必须在时限内被打死
      try {
        await runInWorker({ code: wrapScript("export default async function () { for (;;) {} }"), args: {}, timeoutMs: 200 });
        jsVerified = false;
        console.warn("[dsp] 沙箱自检没通过：死循环没有被超时打断");
      } catch (error) {
        if (!String((error as Error).message).includes("超")) {
          jsVerified = false;
          console.warn(`[dsp] 沙箱自检没通过：死循环探针报的是「${String((error as Error).message).slice(0, 60)}」而不是超时`);
        }
      }
      return jsVerified;
    } catch (error) {
      console.warn(`[dsp] 沙箱自检异常：${String((error as Error).message)}`);
      return false;
    }
  })();

  return {
    verification,
    isAvailable(lang: string): boolean {
      return lang === "javascript" && jsVerified;
    },
    async run(req: SandboxRequest): Promise<unknown> {
      await verification;
      if (!jsVerified) throw new Error("沙箱没通过隔离自检，不能运行脚本");
      return runInWorker({ code: wrapScript(req.code), args: req.args, timeoutMs: req.timeoutMs, memoryMb: req.memoryMb, signal: req.context.signal });
    },
  };
}

function runInWorker(input: { code: string; args: unknown; timeoutMs: number; memoryMb?: number; signal?: AbortSignal }): Promise<unknown> {
  const memoryMb = Math.max(32, input.memoryMb ?? DEFAULT_MEMORY_MB);
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(BOOTSTRAP, {
      eval: true,
      workerData: { code: input.code, args: input.args, globals: [...ALLOWED_GLOBALS], syncTimeoutMs: input.timeoutMs },
      resourceLimits: { maxOldGenerationSizeMb: memoryMb, maxYoungGenerationSizeMb: Math.min(memoryMb, 64), stackSizeMb: 4 },
    });
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`脚本超过 ${input.timeoutMs} 毫秒，已被终止`)));
      void worker.terminate();
    }, input.timeoutMs);
    const abort = (): void => {
      finish(() => reject(new Error("脚本被取消")));
      void worker.terminate();
    };
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      fn();
    };
    input.signal?.addEventListener("abort", abort);
    worker.on("message", (reply: WorkerReply) => {
      finish(() => {
        if (reply.ok === true) resolve(reply.value);
        else reject(new Error(reply.message ?? "脚本执行失败"));
      });
    });
    worker.on("error", (error) => {
      finish(() => reject(new Error(/out of memory|ResourceExhausted/i.test(error.message) ? `脚本内存超过 ${memoryMb} MB 上限` : `脚本执行失败：${error.message}`)));
    });
    worker.on("exit", (code) => {
      if (code !== 0) finish(() => reject(new Error(`脚本执行失败（沙箱进程退出码 ${code}）`)));
    });
  });
}
