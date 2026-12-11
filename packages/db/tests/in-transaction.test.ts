import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ContextStore, RuntimeEventBus, defineEvent, defineListener } from "@tamarak/laravel-ts-core";
import { dbTransaction, inTransaction } from "../src";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
// The testing package has no drizzle dependency, so its RefreshDatabase wrapper is imported by path.
import { withRollbackTransaction } from "../../testing/src/refresh-database";

const items = sqliteTable("items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
});

function setup() {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)");
  const db = drizzle(sqlite, { schema: { items } });
  const seen: Array<boolean> = [];
  const ItemSaved = defineEvent<{ name: string }>("ItemSaved");
  // The listener reads the ctx that is built after the bus.
  let ctx: any;
  const events = new RuntimeEventBus(
    [defineListener(ItemSaved, () => { seen.push(inTransaction(ctx)); })],
    () => ({}),
  );
  ctx = { db, events, queue: {}, context: new ContextStore() };
  return { sqlite, db, events, ctx, seen, ItemSaved };
}

// go TestRefreshDatabaseReusesTheNamedDefaultConnection / db.InTransaction tests, rust
// connections_report_whether_their_queries_join_a_transaction.
describe("inTransaction(ctx)", () => {
  test("is true inside dbTransaction, nested ones included, and false after commit and after rollback", async () => {
    const { sqlite, ctx } = setup();
    try {
      expect(inTransaction(ctx)).toBe(false);

      await dbTransaction(ctx, async () => {
        expect(inTransaction(ctx)).toBe(true);
        await dbTransaction(ctx, async () => {
          expect(inTransaction(ctx)).toBe(true); // a savepoint
        });
        expect(inTransaction(ctx)).toBe(true); // the outer transaction is still open
      });
      expect(inTransaction(ctx)).toBe(false);

      await expect(
        dbTransaction(ctx, async () => {
          expect(inTransaction(ctx)).toBe(true);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(inTransaction(ctx)).toBe(false);

      // A rolled-back savepoint inside a surviving transaction.
      await dbTransaction(ctx, async () => {
        await expect(
          dbTransaction(ctx, async () => {
            throw new Error("inner");
          }),
        ).rejects.toThrow("inner");
        expect(inTransaction(ctx)).toBe(true);
      });
      expect(inTransaction(ctx)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  test("is false inside afterCommit callbacks, which run once the transaction has ended", async () => {
    const { sqlite, ctx, events, seen, ItemSaved } = setup();
    try {
      await dbTransaction(ctx, async (tx) => {
        await tx.insert(items).values({ name: "a" });
        await events.dispatchAfterCommit(ItemSaved, { name: "a" });
        expect(seen).toEqual([]); // deferred until commit
        await dbTransaction(ctx, async () => {
          await events.dispatchAfterCommit(ItemSaved, { name: "nested" });
        });
        expect(seen).toEqual([]); // still deferred: the outer transaction decides
      });
      expect(seen).toEqual([false, false]);
      expect(inTransaction(ctx)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  test("is false under the test rollback wrapper until a transaction of the test's own is open", async () => {
    const { sqlite, db, ctx } = setup();
    try {
      await withRollbackTransaction({ exec: (sql) => void sqlite.exec(sql) }, async () => {
        expect(sqlite.inTransaction).toBe(true); // the connection is inside BEGIN...
        expect(inTransaction(ctx)).toBe(false); // ...but no transaction of the test's own is open

        await dbTransaction(ctx, async (tx) => {
          await tx.insert(items).values({ name: "kept for the test" });
          expect(inTransaction(ctx)).toBe(true); // a savepoint inside the wrapper
        });
        expect(inTransaction(ctx)).toBe(false);
        expect(await db.select().from(items)).toHaveLength(1);
      });
      expect(sqlite.inTransaction).toBe(false);
      expect(await db.select().from(items)).toHaveLength(0); // rolled back
    } finally {
      sqlite.close();
    }
  });

  test("follows the request: copies of a ctx agree, another request does not see it", async () => {
    const { sqlite, ctx } = setup();
    try {
      const copy = { ...ctx };
      const otherRequest = { ...ctx, context: new ContextStore() };
      await dbTransaction(ctx, async () => {
        expect(inTransaction(copy)).toBe(true);
        expect(inTransaction(otherRequest)).toBe(false);
      });
      expect(inTransaction(copy)).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  test("works for drivers whose transaction() hands out a handle, and for a ctx without a context store", async () => {
    let handle: unknown;
    const db = {
      async transaction<R>(callback: (tx: unknown) => Promise<R>): Promise<R> {
        handle = {};
        return callback(handle);
      },
    };
    const ctx = { db } as any;
    expect(inTransaction(ctx)).toBe(false);
    await dbTransaction(ctx, async (tx) => {
      expect(tx).toBe(handle);
      expect(inTransaction(ctx)).toBe(true);
    });
    expect(inTransaction(ctx)).toBe(false);
  });
});
