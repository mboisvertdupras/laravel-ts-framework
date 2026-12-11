# Multi-Runtime Deployment & Guardrails

The exact same application (`src/app.ts`) runs unmodified across:
- **Bun (`@tamarak/laravel-ts-runtime-bun`):** `serveBun` with `Bun.serve` + WebSockets (`/app/:key`), `bun:sqlite`, Postgres (`createBunPostgresDb` via `drizzle-orm/bun-sql`), `BunPasswordHasher` (Argon2id), `BunProcessRunner`, and `BunLocalStorageDisk` / `BunS3StorageDisk`.
- **Cloudflare Workers (`@tamarak/laravel-ts-runtime-cloudflare`):** `toCloudflareWorker` exporting `{ fetch, queue, scheduled }` with D1 or **Hyperdrive Postgres**, KV Cache + distributed RateLimiter, R2 Storage, Cloudflare Queues, `toCloudflareWorkflowAdapter`, and `createCloudflareReverbDurableObject`. Zero `bun:*` or `node:*` imports.
- **Node.js (`@tamarak/laravel-ts-runtime-node`):** `serveNode` (`node:http`), `NodePasswordHasher` (`scrypt`), `NodeProcessRunner`, `NodeLocalStorageDisk`, and `createNodePostgresDb` (`drizzle-orm/node-postgres`).

Run `bun run laravel check` to enforce AST-backed rules `LTS001`–`LTS007`, and `bun run laravel new <dir>` to scaffold a fresh app.

## Request body timeout (`SERVER_BODY_TIMEOUT`)

The HTTP kernel reads a request's body before it runs your route (form, multipart and JSON bodies for `POST`/`PUT`/`PATCH`/`DELETE`). A body that stops arriving fails with `408 Request Timeout` (and `Connection: close`) instead of holding the request: the limit is **inactivity**, restarted with every chunk, so a slow upload that keeps sending is fine.

```ini
SERVER_BODY_TIMEOUT=120   # seconds of silence tolerated; default 60
SERVER_BODY_TIMEOUT=0     # no limit
```

- Declare `SERVER_BODY_TIMEOUT` in your `env` schema, like `SERVER_IDLE_TIMEOUT`: the kernel reads it from the validated app env. A missing, negative or non-numeric value means the default (60 seconds); fractions of a second are accepted.
- The check lives in the kernel, so it is the same on Bun, Cloudflare Workers, Node.js and Deno. `serveNode` streams the request body into the kernel for this (it used to buffer the whole body first).
- With `0`, a stalled client holds its connection until the runtime's own timeout (`SERVER_IDLE_TIMEOUT`, or the platform's) ends it. Keep the limit unless a proxy in front of your server enforces its own.

