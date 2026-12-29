/**
 * 配置中心扩展接口（决策 D158）：DSP 核心不直接调用任何平台的配置中心 SDK。
 * 外部 overlay 实现 ConfigProvider 并 registerConfigProvider 登记，或用平台装配入口直接注入；
 * DSP 只按白名单（config.ts 的 configWhitelist）向它取键，取不到按优先级回退到 .env 与默认值。
 * 核心仓库不出现华为配置中心、KMS、Vault 的任何 SDK 依赖。
 */

/** 一个配置中心实现：一次取多个键；没有的键不出现在结果里。 */
export interface ConfigProvider {
  readonly name: string;
  load(keys: readonly string[]): Promise<Record<string, string | undefined>>;
  /** 可选：配置变更通知；返回取消订阅函数。 */
  watch?(keys: readonly string[], onChange: (changed: Record<string, string | undefined>) => void): () => void;
}

/** 按名字登记的实现工厂；给环境变量 DSP_CONFIG_PROVIDER 指名，或由平台装配入口直接取用。 */
export type ConfigProviderFactory = (env: NodeJS.ProcessEnv) => ConfigProvider | Promise<ConfigProvider>;

const providers = new Map<string, ConfigProviderFactory>();

/** 登记一个配置中心实现（外部 overlay 在启动前调用；重复登记覆盖旧的）。 */
export function registerConfigProvider(name: string, factory: ConfigProviderFactory): void {
  providers.set(name, factory);
}

/** 已登记的实现：config.ts 的 loadPlatformCli 按 DSP_CONFIG_PROVIDER 指名取用。 */
export function configProviderFactories(): ReadonlyMap<string, ConfigProviderFactory> {
  return providers;
}
