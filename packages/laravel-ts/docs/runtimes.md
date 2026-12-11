# Multi-Runtime Deployment & Guardrails

The exact same application (`src/app.ts`) runs unmodified across:
- **Bun (`@tamarak/laravel-ts-runtime-bun`):** `serveBun` with `Bun.serve` + WebSockets (`/app/:key`), `bun:sqlite`, Postgres (`createBunPostgresDb` via `drizzle-orm/bun-sql`), `BunPasswordHasher` (Argon2id), `BunProcessRunner`, and `BunLocalStorageDisk` / `BunS3StorageDisk`.
- **Cloudflare Workers (`@tamarak/laravel-ts-runtime-cloudflare`):** `toCloudflareWorker` exporting `{ fetch, queue, scheduled }` with D1 or **Hyperdrive Postgres**, KV Cache + distributed RateLimiter, R2 Storage, Cloudflare Queues, `toCloudflareWorkflowAdapter`, and `createCloudflareReverbDurableObject`. Zero `bun:*` or `node:*` imports.
- **Node.js (`@tamarak/laravel-ts-runtime-node`):** `serveNode` (`node:http`), `NodePasswordHasher` (`scrypt`), `NodeProcessRunner`, `NodeLocalStorageDisk`, and `createNodePostgresDb` (`drizzle-orm/node-postgres`).

Run `bun run laravel check` to enforce AST-backed rules `LTS001`–`LTS007`, and `bun run laravel new <dir>` to scaffold a fresh app.
