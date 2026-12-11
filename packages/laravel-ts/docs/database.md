# Database, Drizzle ORM & Forward-Only Migrations

Laravel TS wraps **Drizzle ORM** across Bun (`drizzle-orm/bun-sqlite`, `drizzle-orm/bun-sql`), Cloudflare Workers (`drizzle-orm/d1`, Hyperdrive), and Node (`pg`, SQLite).

- **No silent lazy loading:** Query relationships explicitly.
- **Deterministic pagination:** `paginateQuery({ page, perPage, orderBy, count, fetchRows })` requires a non-empty `orderBy` array (always include a unique tie-breaker like `desc(posts.id)`).
- **Framework tables:** Spread `...laravelSqliteTables()` into `src/models/schema.ts`.
- **Forward-only migrations:** Define migrations with `defineMigration({ id, up, transactional? })` (no `down()`). Run via `laravel migrate` or `runMigrations(...)`.
- **Factories:** Define with `defineFactory(table, (seq, clock) => ...).state("published", ...)`.
- **Transactions:** `dbTransaction(ctx, async (txDb) => ...)` runs the callback in a transaction (a savepoint when nested) and defers `afterCommit` events and jobs until the outermost one commits. `inTransaction(ctx)` reports whether `ctx` is inside one: `true` in the callback, nested calls included, and `false` outside, after a commit or rollback, and inside the `afterCommit` events and jobs that commit releases. A transaction the test harness holds open around each test (`withRollbackTransaction`) does not count, so `inTransaction(ctx)` is `false` in a test until your own `dbTransaction` opens. The answer follows the request (`ctx.context`), so a copy such as `{ ...ctx }` agrees and another request does not.

