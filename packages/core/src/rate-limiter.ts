import type { CacheStore } from "./cache.js";
import type { Clock, Duration } from "./clock.js";

export interface RateLimitRule {
  readonly limit: number;
  readonly window: Duration;
  readonly key?: string;
}

export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
  readonly resetAtUnix: number;
}

export type RateLimiterResolver<TCtx = any> = (ctx: TCtx) => RateLimitRule;

interface BucketState {
  count: number;
  resetAtMs: number;
}

/**
 * Scoped, clock-driven fixed-window rate limiter with optional distributed `CacheStore` backing.
 * Respects `FakeClock.travel()` cleanly in tests.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly named = new Map<string, RateLimiterResolver<any>>();
  private cache?: CacheStore;

  constructor(
    private readonly clock: Clock,
    cache?: CacheStore,
  ) {
    this.cache = cache;
  }

  setCacheStore(cache: CacheStore | undefined): this {
    this.cache = cache;
    return this;
  }

  for<TCtx = any>(name: string, resolver: RateLimiterResolver<TCtx>): this {
    this.named.set(name, resolver);
    return this;
  }

  getNamed(name: string): RateLimiterResolver<any> | undefined {
    return this.named.get(name);
  }

  attempt(key: string, limit: number, window: Duration): RateLimitCheckResult {
    const nowMs = this.clock.now().getTime();
    const windowMs = Math.max(1_000, window.milliseconds);
    let bucket = this.buckets.get(key);

    if (!bucket || nowMs >= bucket.resetAtMs) {
      bucket = { count: 0, resetAtMs: nowMs + windowMs };
      this.buckets.set(key, bucket);
    }

    const resetAtUnix = Math.ceil(bucket.resetAtMs / 1_000);
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1_000));

    if (bucket.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds,
        resetAtUnix,
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - bucket.count),
      retryAfterSeconds: 0,
      resetAtUnix,
    };
  }

  async attemptAsync(key: string, limit: number, window: Duration): Promise<RateLimitCheckResult> {
    if (!this.cache) {
      return this.attempt(key, limit, window);
    }

    const cacheKey = `ratelimit:${key}`;
    const nowMs = this.clock.now().getTime();
    const windowMs = Math.max(1_000, window.milliseconds);
    let bucket = await this.cache.get<BucketState>(cacheKey);

    if (!bucket || nowMs >= bucket.resetAtMs) {
      bucket = { count: 0, resetAtMs: nowMs + windowMs };
    }

    const resetAtUnix = Math.ceil(bucket.resetAtMs / 1_000);
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAtMs - nowMs) / 1_000));

    if (bucket.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds,
        resetAtUnix,
      };
    }

    const updated: BucketState = { count: bucket.count + 1, resetAtMs: bucket.resetAtMs };
    await this.cache.put(cacheKey, updated, { milliseconds: Math.max(1, bucket.resetAtMs - nowMs) });
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - updated.count),
      retryAfterSeconds: 0,
      resetAtUnix,
    };
  }

  clear(key: string): void {
    this.buckets.delete(key);
    if (this.cache) {
      void this.cache.forget(`ratelimit:${key}`);
    }
  }

  reset(): void {
    this.buckets.clear();
  }
}
