import type { Clock, Duration } from "./clock.js";
import { randomHex } from "./crypto.js";

export interface CacheLock {
  readonly key: string;
  readonly owner: string;
  acquire(): Promise<boolean>;
  release(): Promise<boolean>;
  get<T>(fn: () => Promise<T> | T): Promise<T | null>;
  block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T>;
}

export interface CacheStore {
  get<T = unknown>(key: string): Promise<T | null>;
  put<T>(key: string, value: T, ttl?: Duration): Promise<void>;
  add<T>(key: string, value: T, ttl?: Duration): Promise<boolean>;
  forever<T>(key: string, value: T): Promise<void>;
  remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T>;
  forget(key: string): Promise<boolean>;
  has(key: string): Promise<boolean>;
  increment(key: string, by?: number): Promise<number>;
  decrement(key: string, by?: number): Promise<number>;
  flush(): Promise<void>;
  lock(key: string, ttl: Duration, owner?: string): CacheLock;
}

/**
 * Minimal portable Redis command interface compatible with Bun.RedisClient,
 * Upstash REST clients, and ioredis without importing any runtime types.
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: string[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incrby(key: string, increment: number): Promise<number>;
  flushdb?(): Promise<unknown>;
  rpush?(key: string, ...values: string[]): Promise<number>;
  lpop?(key: string): Promise<string | null>;
  llen?(key: string): Promise<number>;
  lrange?(key: string, start: number, stop: number): Promise<string[]>;
  zadd?(key: string, score: number, member: string): Promise<number>;
  zrangebyscore?(key: string, min: number | string, max: number | string): Promise<string[]>;
  zrem?(key: string, ...members: string[]): Promise<number>;
}

const FOREVER_EXPIRATION = Number.MAX_SAFE_INTEGER;

function computeExpirationMs(clock: Clock, ttl?: Duration): number {
  if (!ttl) return FOREVER_EXPIRATION;
  return clock.now().getTime() + ttl.milliseconds;
}

async function runWithBlock<T>(
  lock: CacheLock,
  waitMs: number,
  fn: () => Promise<T> | T,
): Promise<T> {
  const deadline = Date.now() + Math.max(0, waitMs);
  while (true) {
    if (await lock.acquire()) {
      try {
        return await fn();
      } finally {
        await lock.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Could not acquire cache lock [${lock.key}] within ${waitMs}ms.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface MemoryEntry {
  rawJson: string;
  expiresAtMs: number;
}

interface MemoryLockEntry {
  owner: string;
  expiresAtMs: number;
}

/**
 * In-memory CacheStore driven strictly by the injected `Clock`.
 */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly locks = new Map<string, MemoryLockEntry>();

  constructor(private readonly clock: Clock) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.clock.now().getTime() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return null;
    }
    return JSON.parse(entry.rawJson) as T;
  }

  async put<T>(key: string, value: T, ttl?: Duration): Promise<void> {
    const expiresAtMs = computeExpirationMs(this.clock, ttl);
    this.entries.set(key, { rawJson: JSON.stringify(value), expiresAtMs });
  }

  async add<T>(key: string, value: T, ttl?: Duration): Promise<boolean> {
    if (await this.has(key)) return false;
    await this.put(key, value, ttl);
    return true;
  }

  async forever<T>(key: string, value: T): Promise<void> {
    this.entries.set(key, { rawJson: JSON.stringify(value), expiresAtMs: FOREVER_EXPIRATION });
  }

  async remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T> {
    const existing = await this.get<T>(key);
    if (existing !== null) return existing;
    const computed = await fn();
    await this.put(key, computed, ttl);
    return computed;
  }

  async forget(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async increment(key: string, by = 1): Promise<number> {
    const current = await this.get<number>(key);
    const prevExpiry = this.entries.get(key)?.expiresAtMs ?? FOREVER_EXPIRATION;
    const next = (typeof current === "number" ? current : 0) + by;
    this.entries.set(key, { rawJson: JSON.stringify(next), expiresAtMs: prevExpiry });
    return next;
  }

  async decrement(key: string, by = 1): Promise<number> {
    return this.increment(key, -by);
  }

  async flush(): Promise<void> {
    this.entries.clear();
    this.locks.clear();
  }

  lock(key: string, ttl: Duration, owner = randomHex(8)): CacheLock {
    const clock = this.clock;
    const locks = this.locks;

    const lockObj: CacheLock = {
      key,
      owner,
      async acquire(): Promise<boolean> {
        const now = clock.now().getTime();
        const existing = locks.get(key);
        if (existing && existing.expiresAtMs > now && existing.owner !== owner) {
          return false;
        }
        locks.set(key, { owner, expiresAtMs: now + Math.max(1, ttl.milliseconds) });
        return true;
      },
      async release(): Promise<boolean> {
        const existing = locks.get(key);
        if (!existing || existing.owner !== owner) return false;
        locks.delete(key);
        return true;
      },
      async get<T>(fn: () => Promise<T> | T): Promise<T | null> {
        if (!(await lockObj.acquire())) return null;
        try {
          return await fn();
        } finally {
          await lockObj.release();
        }
      },
      block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T> {
        return runWithBlock(lockObj, waitMs, fn);
      },
    };
    return lockObj;
  }
}

/**
 * CacheStore decorator that tries `primary` and automatically falls back to `fallback` if `primary` throws.
 */
export class FailoverCacheStore implements CacheStore {
  constructor(
    private readonly primary: CacheStore,
    private readonly fallback: CacheStore,
  ) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    try {
      return await this.primary.get<T>(key);
    } catch {
      return this.fallback.get<T>(key);
    }
  }

  async put<T>(key: string, value: T, ttl?: Duration): Promise<void> {
    try {
      await this.primary.put(key, value, ttl);
    } catch {
      await this.fallback.put(key, value, ttl);
    }
  }

  async add<T>(key: string, value: T, ttl?: Duration): Promise<boolean> {
    try {
      return await this.primary.add(key, value, ttl);
    } catch {
      return this.fallback.add(key, value, ttl);
    }
  }

  async forever<T>(key: string, value: T): Promise<void> {
    try {
      await this.primary.forever(key, value);
    } catch {
      await this.fallback.forever(key, value);
    }
  }

  async remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T> {
    const existing = await this.get<T>(key);
    if (existing !== null) return existing;
    const val = await fn();
    await this.put(key, val, ttl);
    return val;
  }

  async forget(key: string): Promise<boolean> {
    try {
      return await this.primary.forget(key);
    } catch {
      return this.fallback.forget(key);
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      return await this.primary.has(key);
    } catch {
      return this.fallback.has(key);
    }
  }

  async increment(key: string, by = 1): Promise<number> {
    try {
      return await this.primary.increment(key, by);
    } catch {
      return this.fallback.increment(key, by);
    }
  }

  async decrement(key: string, by = 1): Promise<number> {
    return this.increment(key, -by);
  }

  async flush(): Promise<void> {
    try {
      await this.primary.flush();
    } catch {
      await this.fallback.flush();
    }
  }

  lock(key: string, ttl: Duration, owner = randomHex(8)): CacheLock {
    const primaryLock = this.primary.lock(key, ttl, owner);
    const fallbackLock = this.fallback.lock(key, ttl, owner);
    const lockObj: CacheLock = {
      key,
      owner,
      async acquire() {
        try {
          return await primaryLock.acquire();
        } catch {
          return fallbackLock.acquire();
        }
      },
      async release() {
        try {
          return await primaryLock.release();
        } catch {
          return fallbackLock.release();
        }
      },
      async get<T>(fn: () => Promise<T> | T): Promise<T | null> {
        if (!(await lockObj.acquire())) return null;
        try {
          return await fn();
        } finally {
          await lockObj.release();
        }
      },
      block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T> {
        return runWithBlock(lockObj, waitMs, fn);
      },
    };
    return lockObj;
  }
}

/**
 * Portable Redis CacheStore working over any `RedisClientLike` implementation.
 */
export class RedisCacheStore implements CacheStore {
  constructor(
    private readonly client: RedisClientLike,
    private readonly clock: Clock,
    private readonly prefix = "laravel_cache:",
  ) {}

  private k(key: string): string {
    return `${this.prefix}${key}`;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = await this.client.get(this.k(key));
    if (raw === null) return null;
    const envelope = JSON.parse(raw) as { v: T; exp?: number };
    if (envelope && typeof envelope === "object" && "v" in envelope) {
      if (envelope.exp !== undefined && this.clock.now().getTime() >= envelope.exp) {
        await this.client.del(this.k(key));
        return null;
      }
      return envelope.v;
    }
    return envelope as unknown as T;
  }

  async put<T>(key: string, value: T, ttl?: Duration): Promise<void> {
    const exp = ttl ? this.clock.now().getTime() + ttl.milliseconds : undefined;
    const payload = JSON.stringify(exp !== undefined ? { v: value, exp } : { v: value });
    if (ttl) {
      await this.client.set(this.k(key), payload, "PX", String(Math.max(1, ttl.milliseconds)));
    } else {
      await this.client.set(this.k(key), payload);
    }
  }

  async add<T>(key: string, value: T, ttl?: Duration): Promise<boolean> {
    const exp = ttl ? this.clock.now().getTime() + ttl.milliseconds : undefined;
    const payload = JSON.stringify(exp !== undefined ? { v: value, exp } : { v: value });
    const args = ttl ? ["NX", "PX", String(Math.max(1, ttl.milliseconds))] : ["NX"];
    const res = await this.client.set(this.k(key), payload, ...args);
    return res !== null && res !== false;
  }

  async forever<T>(key: string, value: T): Promise<void> {
    await this.put(key, value);
  }

  async remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T> {
    const existing = await this.get<T>(key);
    if (existing !== null) return existing;
    const value = await fn();
    await this.put(key, value, ttl);
    return value;
  }

  async forget(key: string): Promise<boolean> {
    const count = await this.client.del(this.k(key));
    return count > 0;
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async increment(key: string, by = 1): Promise<number> {
    const existing = await this.get<number>(key);
    if (existing === null) {
      await this.put(key, by);
      return by;
    }
    const next = (typeof existing === "number" ? existing : 0) + by;
    await this.put(key, next);
    return next;
  }

  async decrement(key: string, by = 1): Promise<number> {
    return this.increment(key, -by);
  }

  async flush(): Promise<void> {
    if (this.client.flushdb) {
      await this.client.flushdb();
    }
  }

  lock(key: string, ttl: Duration, owner = randomHex(8)): CacheLock {
    const lockKey = `${this.prefix}lock:${key}`;
    const client = this.client;
    const lockObj: CacheLock = {
      key,
      owner,
      async acquire() {
        const res = await client.set(lockKey, owner, "NX", "PX", String(Math.max(1, ttl.milliseconds)));
        return res !== null && res !== false;
      },
      async release() {
        const current = await client.get(lockKey);
        if (current !== owner) return false;
        await client.del(lockKey);
        return true;
      },
      async get<T>(fn: () => Promise<T> | T): Promise<T | null> {
        if (!(await lockObj.acquire())) return null;
        try {
          return await fn();
        } finally {
          await lockObj.release();
        }
      },
      block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T> {
        return runWithBlock(lockObj, waitMs, fn);
      },
    };
    return lockObj;
  }
}
