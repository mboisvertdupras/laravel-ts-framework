import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { relations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  attachRelationCounts,
  buildPaginationUrl,
  DatabaseCacheStore,
  DatabaseFeatureStore,
  DatabaseNotificationStore,
  dbTransaction,
  defineMigration,
  existsInDb,
  isUniqueInDb,
  laravelPgTables,
  laravelSqliteTables,
  paginateQuery,
  pgSoftDeletes,
  pgTimestamps,
  runMigrations,
} from "../src";
import { defineEvent, defineListener, FakeClock, minutes, RuntimeEventBus, seconds } from "@tamarak/laravel-ts-core";

const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
});

const posts = sqliteTable("posts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  title: text("title").notNull(),
});

const usersRelations = relations(users, ({ many }) => ({
  posts: many(posts),
}));

const postsRelations = relations(posts, ({ one }) => ({
  user: one(users, { fields: [posts.userId], references: [users.id] }),
}));

describe("Suite 5: Database, Eager Loading, withCount, Migrations & PG Helpers", () => {
  test("forward-only migrations roll back on error by default and support transactional: false opt-out", async () => {
    const sqlite = new Database(":memory:");
    const executor = {
      exec(sql: string) {
        sqlite.run(sql);
      },
      queryAppliedMigrations() {
        return (sqlite.query("SELECT id FROM laravel_migrations").all() as Array<{ id: string }>).map((r) => r.id);
      },
      recordAppliedMigration(id: string, appliedAtMs: number) {
        sqlite.query("INSERT INTO laravel_migrations (id, applied_at) VALUES (?, ?)").run(id, appliedAtMs);
      },
    };

    try {
      const failingMigration = defineMigration({
        id: "001_fails_midway",
        up(ctx) {
          ctx.exec("CREATE TABLE partial_table (id INTEGER PRIMARY KEY)");
          throw new Error("Simulated migration failure");
        },
      });

      await expect(runMigrations(executor, [failingMigration])).rejects.toThrow("Simulated migration failure");

      // Because transactional defaults to true, partial_table must have rolled back
      const tables = sqlite
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='partial_table'")
        .all();
      expect(tables).toHaveLength(0);

      // Non-transactional escape hatch commits statements directly without BEGIN/COMMIT
      const nonTx = defineMigration({
        id: "002_non_tx",
        transactional: false,
        up(ctx) {
          ctx.exec("CREATE TABLE non_tx_table (id INTEGER PRIMARY KEY)");
        },
      });
      const applied = await runMigrations(executor, [nonTx]);
      expect(applied).toEqual(["002_non_tx"]);
      expect(await runMigrations(executor, [nonTx])).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  test("eager loading (.with) and batched attachRelationCounts (withCount) avoid N+1 + unique/exists checks", async () => {
    const sqlite = new Database(":memory:");
    sqlite.run("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE)");
    sqlite.run("CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL)");

    const schema = { users, posts, usersRelations, postsRelations };
    const db = drizzle(sqlite, { schema });

    try {
      await db.insert(users).values([
        { id: 1, name: "Alice", email: "alice@example.com" },
        { id: 2, name: "Bob", email: "bob@example.com" },
      ]);
      await db.insert(posts).values([
        { id: 1, userId: 1, title: "Alice Post 1" },
        { id: 2, userId: 1, title: "Alice Post 2" },
        { id: 3, userId: 2, title: "Bob Post 1" },
      ]);

      // Eager loading posts with their author
      const loadedPosts = await db.query.posts.findMany({
        with: { user: true },
        orderBy: (p, { asc }) => [asc(p.id)],
      });
      expect(loadedPosts).toHaveLength(3);
      expect(loadedPosts[0]!.user.name).toBe("Alice");
      expect(loadedPosts[2]!.user.name).toBe("Bob");

      // Batched withCount on users (1 grouped query instead of N queries)
      const allUsers = await db.select().from(users);
      const counted = await attachRelationCounts(db, allUsers, {
        parentKey: "id",
        childTable: posts,
        foreignKey: posts.userId,
        as: "postsCount",
      });
      expect(counted.find((u) => u.id === 1)?.postsCount).toBe(2);
      expect(counted.find((u) => u.id === 2)?.postsCount).toBe(1);

      // Async DB validation helpers: unique (with ignore for updates) & exists
      expect(await isUniqueInDb(db, users, users.email, "alice@example.com")).toBe(false);
      expect(
        await isUniqueInDb(db, users, users.email, "alice@example.com", {
          ignoreColumn: users.id,
          ignoreValue: 1,
        }),
      ).toBe(true);
      expect(await isUniqueInDb(db, users, users.email, "new@example.com")).toBe(true);
      expect(await existsInDb(db, users, users.id, 1)).toBe(true);
      expect(await existsInDb(db, users, users.id, 999)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  test("Postgres and SQLite framework table helpers define all required tables", () => {
    const pg = laravelPgTables();
    const sq = laravelSqliteTables();
    const expectedKeys = [
      "laravelCache",
      "laravelCacheLocks",
      "laravelSessions",
      "laravelJobs",
      "laravelFailedJobs",
      "laravelFeatures",
      "laravelWorkflows",
      "laravelNotifications",
    ];
    expect(Object.keys(pg).sort()).toEqual([...expectedKeys].sort());
    expect(Object.keys(sq).sort()).toEqual([...expectedKeys].sort());
    expect(Object.keys(pgTimestamps())).toEqual(["createdAt", "updatedAt"]);
    expect(Object.keys(pgSoftDeletes())).toEqual(["deletedAt"]);
  });

  test("DatabaseCacheStore, DatabaseFeatureStore, DatabaseNotificationStore & dbTransaction afterCommit", async () => {
    const sqlite = new Database(":memory:");
    sqlite.run(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE);
      CREATE TABLE laravel_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expiration INTEGER NOT NULL);
      CREATE TABLE laravel_cache_locks (key TEXT PRIMARY KEY, owner TEXT NOT NULL, expiration INTEGER NOT NULL);
      CREATE TABLE laravel_features (name TEXT NOT NULL, scope TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE laravel_notifications (id TEXT PRIMARY KEY, notifiable_type TEXT NOT NULL, notifiable_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, read_at INTEGER, created_at INTEGER NOT NULL);
    `);

    const sqTables = laravelSqliteTables();
    const db = drizzle(sqlite, { schema: { users, ...sqTables } });
    const clock = new FakeClock();

    try {
      // Cache + TTL expiration + atomic locks
      const cache = new DatabaseCacheStore(db, clock);
      await cache.put("greeting", { hi: "world" }, seconds(30));
      expect(await cache.get<{ hi: string }>("greeting")).toEqual({ hi: "world" });
      expect(await cache.increment("counter", 2)).toBe(2);
      expect(await cache.increment("counter", 3)).toBe(5);

      clock.travel(seconds(31));
      expect(await cache.get("greeting")).toBeNull();

      const lockA = cache.lock("job:1", minutes(1), "owner-a");
      const lockB = cache.lock("job:1", minutes(1), "owner-b");
      expect(await lockA.acquire()).toBe(true);
      expect(await lockB.acquire()).toBe(false);
      clock.travel(minutes(2));
      expect(await lockB.acquire()).toBe(true);
      expect(await lockB.release()).toBe(true);

      // Feature store
      const featureStore = new DatabaseFeatureStore(db);
      await featureStore.set("beta", "user:1", true, clock.now().getTime());
      expect(await featureStore.get("beta", "user:1")).toEqual({ found: true, value: true });

      // Notification store
      const notifStore = new DatabaseNotificationStore(db);
      await notifStore.store({
        id: "n-1",
        notifiableType: "user",
        notifiableId: "1",
        type: "WelcomeNotification",
        data: { title: "Hello" },
        readAt: null,
        createdAt: clock.now().getTime(),
      });
      const list = await notifStore.forNotifiable("user", "1");
      expect(list).toHaveLength(1);
      expect(list[0]!.data).toEqual({ title: "Hello" });
      await notifStore.markAsRead("n-1", clock.now().getTime());
      expect((await notifStore.forNotifiable("user", "1"))[0]!.readAt).not.toBeNull();

      // dbTransaction afterCommit on rollback vs commit
      const fired: string[] = [];
      const UserCreated = defineEvent<{ name: string }>("UserCreated");
      const events = new RuntimeEventBus(
        [defineListener(UserCreated, (_ctx, p) => { fired.push(p.name); })],
        () => ({}),
      );
      const fakeCtx = { db, events, queue: {} } as any;

      await expect(
        dbTransaction(fakeCtx, async (txDb) => {
          await txDb.insert(users).values({ name: "RolledBack", email: "rb@example.com" });
          await events.dispatchAfterCommit(UserCreated, { name: "RolledBack" });
          throw new Error("force rollback");
        }),
      ).rejects.toThrow("force rollback");
      expect(fired).toEqual([]);
      expect(await db.select().from(users)).toHaveLength(0);

      await dbTransaction(fakeCtx, async (txDb) => {
        await txDb.insert(users).values({ name: "Committed", email: "ok@example.com" });
        await events.dispatchAfterCommit(UserCreated, { name: "Committed" });
      });
      expect(fired).toEqual(["Committed"]);
      expect(await db.select().from(users)).toHaveLength(1);

      // Pagination fragment preservation
      expect(buildPaginationUrl("/posts?sort=desc#comments", 3)).toBe("/posts?sort=desc&page=3#comments");
      const paged = await paginateQuery({
        page: 1,
        perPage: 10,
        orderBy: [posts.id as any],
        path: "/posts?sort=latest",
        fragment: "feed",
        count: async () => 25,
        fetchRows: async () => [{ id: 1 }],
      });
      expect(paged.links?.first).toBe("/posts?sort=latest&page=1#feed");
      expect(paged.links?.last).toBe("/posts?sort=latest&page=3#feed");
      expect(paged.links?.prev).toBeNull();
      expect(paged.links?.next).toBe("/posts?sort=latest&page=2#feed");
    } finally {
      sqlite.close();
    }
  });
});
