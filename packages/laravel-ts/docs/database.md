# Database, Drizzle ORM & Forward-Only Migrations

Laravel TS wraps **Drizzle ORM** across Bun (`drizzle-orm/bun-sqlite`, `drizzle-orm/bun-sql`), Cloudflare Workers (`drizzle-orm/d1`, Hyperdrive), and Node (`pg`, SQLite).

- **No silent lazy loading:** Query relationships explicitly.
- **Deterministic pagination:** `paginateQuery({ page, perPage, orderBy, count, fetchRows })` requires a non-empty `orderBy` array (always include a unique tie-breaker like `desc(posts.id)`).
- **Framework tables:** Spread `...laravelSqliteTables()` into `src/models/schema.ts`.
- **Forward-only migrations:** Define migrations with `defineMigration({ id, up, transactional? })` (no `down()`). Run via `laravel migrate` or `runMigrations(...)`.
- **Factories:** Define with `defineFactory(table, (seq, clock) => ...).state("published", ...)`.
