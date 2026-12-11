import { randomHex, type AppContext } from "@tamarak/laravel-ts-core";

/** Open `dbTransaction` scopes per request: keyed by the request's `ctx.context` store, else the ctx itself. */
const openScopes = new WeakMap<object, number>();

function scopeKey(ctx: object): object {
  return (ctx as { context?: object }).context ?? ctx;
}

/**
 * Whether `ctx` is inside a `dbTransaction` right now: `true` in its callback, including nested calls (savepoints),
 * and `false` outside one, after it commits or rolls back, and inside `afterCommit` events and jobs it released.
 * It reports transactions that application code opened with `dbTransaction`; a transaction the test harness holds
 * open around the whole test (`withRollbackTransaction`) does not count. State follows the request (`ctx.context`),
 * so a copy such as `{ ...ctx }` sees the same answer and another request does not.
 */
export function inTransaction(ctx: AppContext<any, any, any, any>): boolean {
  return (openScopes.get(scopeKey(ctx)) ?? 0) > 0;
}

/**
 * Executes `fn` inside a database transaction while bracketing `ctx.events` and
 * `ctx.queue` transactional `afterCommit` scopes.
 *
 * On rollback/throw, SQL mutations roll back and deferred `afterCommit` events/jobs are discarded.
 * Supports savepoints when already inside an outer transaction (e.g. `RefreshDatabase`),
 * async Postgres/MySQL `db.transaction`, and sync `bun:sqlite` clients safely with async callbacks.
 */
export async function dbTransaction<T, TCtx extends AppContext<any, any, any, any> = AppContext>(
  ctx: TCtx,
  fn: (txDb: TCtx["db"]) => Promise<T>,
): Promise<T> {
  ctx.events?.beginTransactionScope?.();
  ctx.queue?.beginTransactionScope?.();

  const key = scopeKey(ctx);
  openScopes.set(key, (openScopes.get(key) ?? 0) + 1);
  let open = true;
  const leave = () => {
    if (!open) return;
    open = false;
    const remaining = (openScopes.get(key) ?? 1) - 1;
    if (remaining > 0) openScopes.set(key, remaining);
    else openScopes.delete(key);
  };

  let committed = false;
  try {
    interface SqliteSyncClient {
      inTransaction: boolean;
      exec(sql: string): unknown;
    }

    const dbAny = ctx.db as {
      $client?: Partial<SqliteSyncClient>;
      transaction?: <R>(cb: (tx: any) => Promise<R> | R) => Promise<R>;
    };

    const rawClient = dbAny?.$client;
    const isSyncSqliteClient = (c: unknown): c is SqliteSyncClient =>
      typeof c === "object" &&
      c !== null &&
      typeof (c as SqliteSyncClient).exec === "function" &&
      typeof (c as SqliteSyncClient).inTransaction === "boolean";

    let result: T;
    if (isSyncSqliteClient(rawClient)) {
      const client = rawClient;
      if (client.inTransaction) {
        const sp = `laravel_sp_${randomHex(6)}`;
        client.exec(`SAVEPOINT ${sp}`);
        try {
          result = await fn(ctx.db);
          client.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch (err) {
          try {
            client.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            client.exec(`RELEASE SAVEPOINT ${sp}`);
          } catch {
            // ignore rollback cleanup errors if connection already closed
          }
          throw err;
        }
      } else {
        client.exec("BEGIN");
        try {
          result = await fn(ctx.db);
          client.exec("COMMIT");
        } catch (err) {
          try {
            client.exec("ROLLBACK");
          } catch {
            // ignore rollback cleanup errors
          }
          throw err;
        }
      }
    } else if (typeof dbAny?.transaction === "function") {
      result = await dbAny.transaction((tx) => fn(tx));
    } else {
      result = await fn(ctx.db);
    }

    // The transaction is over before the deferred afterCommit events and jobs run, so they see `false`.
    leave();
    committed = true;
    await ctx.events?.commitTransactionScope?.();
    await ctx.queue?.commitTransactionScope?.();
    return result;
  } catch (err) {
    leave();
    if (!committed) {
      ctx.events?.rollbackTransactionScope?.();
      ctx.queue?.rollbackTransactionScope?.();
    }
    throw err;
  }
}
