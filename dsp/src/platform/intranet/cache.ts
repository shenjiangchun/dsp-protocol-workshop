/**
 * 内网对接 · 缓存与限流（CachePort、RateLimiter）。对接进度：用本机的临时实现，没有接平台的。
 *
 * 平台事实（资料 G、H）：持久化只有 MySQL；有配置中心（无变更订阅）、WebSocket 事件推送；资料里没有分布式缓存与限流的入口。
 *
 * 现在的临时实现：
 *   · 缓存：不缓存（每次都当未命中）。接口照常工作，只是协议里 <policies cacheTtl="…"/> 不起作用。
 *   · 限流：单进程内存里的令牌桶——只管得住这一个实例，多实例时每个实例各算各的。
 * 平台有共享缓存或全局限流的入口时，把下面两个函数换成真实现；多实例部署前限流这一项一定要换。
 */
import type { CachePort, RateLimiter } from "../ports.ts";
import { createTokenBucketRateLimiter } from "../local/memory-ports.ts";

/** 不缓存的缓存端口。 */
export function createIntranetCache(): CachePort {
  return {
    // 协议要求的类型是 Promise<T | undefined>；不缓存时永远是未命中
    get: async <T>(): Promise<T | undefined> => undefined,
    set: async () => {},
  };
}

/** 单实例的限流。 */
export function createIntranetRateLimiter(now: () => number = Date.now): RateLimiter {
  return createTokenBucketRateLimiter({ now });
}
