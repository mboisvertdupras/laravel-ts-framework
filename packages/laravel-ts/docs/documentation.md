# Laravel TypeScript Documentation (`v0.3.0`)

Offline, version-matched framework documentation bundled inside `@tamarak/laravel-ts/docs/`.

## Table of Contents

- [Routing & Middleware](./routing.md) — Web-Standard radix router, `RouteGroup`, `resource()`, named routes, rate limiting (`throttle`).
- [Validation & Input](./validation.md) — `defineInput`, `defineQuery`, Standard Schema + Zod v4, `sometimes()`, `rules.*`, `Decimal`.
- [Database & Models](./database.md) — Drizzle ORM conventions, `sqliteTimestamps()`, `laravelSqliteTables()`, `paginateQuery`, forward-only migrations, `dbTransaction` (`afterCommit`), factories.
- [Authentication & Authorization](./auth.md) — Session auth, Web Crypto encrypted cookies & Bearer tokens, CSRF (`403` + `X-CSRF-Error`), `definePolicy`, `PasswordHash` / `JsonSafe<T>`, email verification, password reset.
- [Cache, Locks & Encryption](./cache.md) — `CacheStore` (memory, database, Redis, KV), `FailoverCacheStore`, atomic locks, `Crypt` AES-256-GCM.
- [Queues & Task Scheduling](./queues.md) — `DatabaseQueueDriver`, `RedisQueueDriver`, Cloudflare Queues, retries/backoff, chains, batches, middleware, debouncing, cron `Schedule`.
- [Durable Workflows](./workflows.md) — Deterministic replay (`step`/`do`, `sleep`, `waitForSignal`), `FakeWorkflows`, Cloudflare Workflows adapter.
- [Storage & Outbound HTTP Client](./storage.md) — `StorageManager` (local, S3, Cloudflare R2), signed `temporaryUrl`, fluent `HttpClient` + `FakeHttp`.
- [Mail & Notifications](./notifications.md) — `defineMailable`, `renderTemplate`, multi-channel `NotificationDefinition` (`mail`, `database`, `slack`, `sms`), `FakeNotifications`.
- [Feature Flags](./features.md) — `defineFeature`, scoped evaluation, `DatabaseFeatureStore`, `FakeFeature`.
- [Observability & Context](./observability.md) — Structured logging, W3C `traceparent` tracing, `ctx.context`, `ctx.once`.
- [Real-Time Broadcasting & Reverb](./broadcasting.md) — Public/private/presence channels, `/broadcasting/auth`, Reverb WebSockets (Bun & Durable Objects), `FakeBroadcast`.
- [OAuth Social Login](./social.md) — `SocialManager`, Web Crypto PKCE `S256`, GitHub/Google/Discord providers, `FakeSocial`.
- [Full-Text & Vector Search](./search.md) — `MemorySearchEngine`, `SqliteFtsSearchEngine` (FTS5 + cosine similarity), hybrid search, `FakeSearch`.
- [Packages & `vendor:publish`](./packages.md) — `definePackage`, composable hooks/routes/migrations, asset publishing.
- [Utilities & Child Processes](./utilities.md) — `Str`, `Num`, `Lottery`, `ctx.process` + `FakeProcess`.
- [Inertia v3 & Vite Plus](./inertia.md) — `inertia.render`, `defer`, `optional`, `always`, `409` version mismatch, partial reloads, `InferPageProps`, Vite manifest/SSR.
- [Testing](./testing.md) — In-process `createTestApp()`, `FakeClock` (`travel`), all subsystem fakes, parallel isolation.
- [Multi-Runtime Deployment](./runtimes.md) — Bun (`@tamarak/laravel-ts-runtime-bun`), Cloudflare Workers (`@tamarak/laravel-ts-runtime-cloudflare`), and `LTS001`–`LTS007` portability guardrails.
- [Upgrade Guide](./upgrade.md) — Breaking changes and migration instructions per release.
