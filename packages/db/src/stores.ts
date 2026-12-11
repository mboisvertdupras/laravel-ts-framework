import {
  randomHex,
  type CacheLock,
  type CacheStore,
  type Clock,
  type Duration,
  type FeatureStore,
  type NotificationStore,
  type StoredNotificationRecord,
} from "@tamarak/laravel-ts-core";
import { and, desc, eq } from "drizzle-orm";
import { laravelSqliteTables } from "./schema-helpers.js";

const FOREVER_EXPIRATION = Number.MAX_SAFE_INTEGER;

const defaultTables = laravelSqliteTables();

/**
 * Drizzle-backed CacheStore using `laravel_cache` + `laravel_cache_locks`.
 * Compatible with `drizzle-orm/bun-sqlite`, `drizzle-orm/d1`, and Postgres tables.
 */
export class DatabaseCacheStore implements CacheStore {
  private readonly cacheTable: any;
  private readonly locksTable: any;

  constructor(
    private readonly db: any,
    private readonly clock: Clock,
    tables?: { readonly laravelCache?: any; readonly laravelCacheLocks?: any },
  ) {
    this.cacheTable = tables?.laravelCache ?? defaultTables.laravelCache;
    this.locksTable = tables?.laravelCacheLocks ?? defaultTables.laravelCacheLocks;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const rows = (await this.db
      .select()
      .from(this.cacheTable)
      .where(eq(this.cacheTable.key, key))
      .limit(1)) as Array<{ key: string; value: string; expiration: number }>;
    const row = rows[0];
    if (!row) return null;
    if (this.clock.now().getTime() >= row.expiration) {
      await this.db.delete(this.cacheTable).where(eq(this.cacheTable.key, key));
      return null;
    }
    return JSON.parse(row.value) as T;
  }

  async put<T>(key: string, value: T, ttl?: Duration): Promise<void> {
    const expiration = ttl ? this.clock.now().getTime() + ttl.milliseconds : FOREVER_EXPIRATION;
    const serialized = JSON.stringify(value);
    const existing = await this.db
      .select({ key: this.cacheTable.key })
      .from(this.cacheTable)
      .where(eq(this.cacheTable.key, key))
      .limit(1);
    if (existing.length > 0) {
      await this.db
        .update(this.cacheTable)
        .set({ value: serialized, expiration })
        .where(eq(this.cacheTable.key, key));
    } else {
      await this.db.insert(this.cacheTable).values({ key, value: serialized, expiration });
    }
  }

  async add<T>(key: string, value: T, ttl?: Duration): Promise<boolean> {
    if (await this.has(key)) return false;
    await this.put(key, value, ttl);
    return true;
  }

  async forever<T>(key: string, value: T): Promise<void> {
    await this.put(key, value);
  }

  async remember<T>(key: string, ttl: Duration | undefined, fn: () => Promise<T> | T): Promise<T> {
    const existing = await this.get<T>(key);
    if (existing !== null) return existing;
    const computed = await fn();
    await this.put(key, computed, ttl);
    return computed;
  }

  async forget(key: string): Promise<boolean> {
    const existed = await this.has(key);
    await this.db.delete(this.cacheTable).where(eq(this.cacheTable.key, key));
    return existed;
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async increment(key: string, by = 1): Promise<number> {
    const rows = (await this.db
      .select()
      .from(this.cacheTable)
      .where(eq(this.cacheTable.key, key))
      .limit(1)) as Array<{ value: string; expiration: number }>;
    const row = rows[0];
    const now = this.clock.now().getTime();
    const validRow = row && now < row.expiration ? row : undefined;
    const current = validRow ? (JSON.parse(validRow.value) as number) : 0;
    const next = (typeof current === "number" ? current : 0) + by;
    const expiration = validRow?.expiration ?? FOREVER_EXPIRATION;
    if (row) {
      await this.db
        .update(this.cacheTable)
        .set({ value: JSON.stringify(next), expiration })
        .where(eq(this.cacheTable.key, key));
    } else {
      await this.db.insert(this.cacheTable).values({ key, value: JSON.stringify(next), expiration });
    }
    return next;
  }

  async decrement(key: string, by = 1): Promise<number> {
    return this.increment(key, -by);
  }

  async flush(): Promise<void> {
    await this.db.delete(this.cacheTable);
    await this.db.delete(this.locksTable);
  }

  lock(key: string, ttl: Duration, owner = randomHex(8)): CacheLock {
    const db = this.db;
    const clock = this.clock;
    const locksTable = this.locksTable;

    const lockObj: CacheLock = {
      key,
      owner,
      async acquire(): Promise<boolean> {
        const now = clock.now().getTime();
        const expiration = now + Math.max(1, ttl.milliseconds);
        const existingRows = (await db
          .select()
          .from(locksTable)
          .where(eq(locksTable.key, key))
          .limit(1)) as Array<{ owner: string; expiration: number }>;
        const existing = existingRows[0];
        if (existing) {
          if (existing.expiration > now && existing.owner !== owner) {
            return false;
          }
          await db.update(locksTable).set({ owner, expiration }).where(eq(locksTable.key, key));
          return true;
        }
        try {
          await db.insert(locksTable).values({ key, owner, expiration });
          return true;
        } catch {
          return false;
        }
      },
      async release(): Promise<boolean> {
        const existingRows = (await db
          .select()
          .from(locksTable)
          .where(eq(locksTable.key, key))
          .limit(1)) as Array<{ owner: string }>;
        if (!existingRows[0] || existingRows[0].owner !== owner) return false;
        await db.delete(locksTable).where(and(eq(locksTable.key, key), eq(locksTable.owner, owner)));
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
      async block<T>(waitMs: number, fn: () => Promise<T> | T): Promise<T> {
        const deadline = Date.now() + Math.max(0, waitMs);
        while (true) {
          if (await lockObj.acquire()) {
            try {
              return await fn();
            } finally {
              await lockObj.release();
            }
          }
          if (Date.now() >= deadline) {
            throw new Error(`Could not acquire cache lock [${key}] within ${waitMs}ms.`);
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      },
    };
    return lockObj;
  }
}

/**
 * Drizzle-backed FeatureStore using `laravel_features`.
 */
export class DatabaseFeatureStore implements FeatureStore {
  private readonly table: any;

  constructor(private readonly db: any, featuresTable?: any) {
    this.table = featuresTable ?? defaultTables.laravelFeatures;
  }

  async get<TValue = unknown>(name: string, scopeKey: string): Promise<{ found: boolean; value?: TValue }> {
    const rows = (await this.db
      .select()
      .from(this.table)
      .where(and(eq(this.table.name, name), eq(this.table.scope, scopeKey)))
      .limit(1)) as Array<{ value: string }>;
    const row = rows[0];
    if (!row) return { found: false };
    return { found: true, value: JSON.parse(row.value) as TValue };
  }

  async set<TValue = unknown>(name: string, scopeKey: string, value: TValue, updatedAtMs: number): Promise<void> {
    const serialized = JSON.stringify(value);
    const existing = await this.db
      .select({ name: this.table.name })
      .from(this.table)
      .where(and(eq(this.table.name, name), eq(this.table.scope, scopeKey)))
      .limit(1);
    if (existing.length > 0) {
      await this.db
        .update(this.table)
        .set({ value: serialized, updatedAt: updatedAtMs })
        .where(and(eq(this.table.name, name), eq(this.table.scope, scopeKey)));
    } else {
      await this.db.insert(this.table).values({
        name,
        scope: scopeKey,
        value: serialized,
        updatedAt: updatedAtMs,
      });
    }
  }

  async delete(name: string, scopeKey: string): Promise<void> {
    await this.db
      .delete(this.table)
      .where(and(eq(this.table.name, name), eq(this.table.scope, scopeKey)));
  }

  async purge(name?: string): Promise<void> {
    if (!name) {
      await this.db.delete(this.table);
      return;
    }
    await this.db.delete(this.table).where(eq(this.table.name, name));
  }
}

/**
 * Drizzle-backed NotificationStore using `laravel_notifications`.
 */
export class DatabaseNotificationStore implements NotificationStore {
  private readonly table: any;

  constructor(private readonly db: any, notificationsTable?: any) {
    this.table = notificationsTable ?? defaultTables.laravelNotifications;
  }

  async store(record: StoredNotificationRecord): Promise<void> {
    await this.db.insert(this.table).values({
      id: record.id,
      notifiableType: record.notifiableType,
      notifiableId: record.notifiableId,
      type: record.type,
      data: JSON.stringify(record.data),
      readAt: record.readAt,
      createdAt: record.createdAt,
    });
  }

  async forNotifiable(notifiableType: string, notifiableId: string): Promise<StoredNotificationRecord[]> {
    const rows = (await this.db
      .select()
      .from(this.table)
      .where(and(eq(this.table.notifiableType, notifiableType), eq(this.table.notifiableId, notifiableId)))
      .orderBy(desc(this.table.createdAt))) as Array<{
      id: string;
      notifiableType: string;
      notifiableId: string;
      type: string;
      data: string;
      readAt: number | null;
      createdAt: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      notifiableType: row.notifiableType,
      notifiableId: row.notifiableId,
      type: row.type,
      data: JSON.parse(row.data) as Record<string, unknown>,
      readAt: row.readAt,
      createdAt: row.createdAt,
    }));
  }

  async markAsRead(id: string, readAtMs: number): Promise<void> {
    await this.db.update(this.table).set({ readAt: readAtMs }).where(eq(this.table.id, id));
  }
}
