# Queues, Events, Listeners & Task Scheduling

## Jobs & Middleware
Define jobs with `defineJob({ name, queue, tries, backoff, middleware, afterCommit, handle })` from `@tamarak/laravel-ts-core`.
Built-in middleware includes `withoutOverlapping(keyFn, ttl)` and `rateLimited(limiterName, keyFn?)`.

## Drivers & Worker Daemon
- `SyncQueueBus`: inline execution in tests (when not faked).
- `DatabaseQueueDriver` (`@tamarak/laravel-ts-queue`): SQL-backed (`laravel_jobs` & `laravel_failed_jobs`).
- `RedisQueueDriver` (`@tamarak/laravel-ts-queue`): portable `RedisClientLike` ready lists + delayed ZSET.
- `SqsQueueDriver` (`@tamarak/laravel-ts-queue`): AWS SQS REST driver (`FetchSqsClient`) with `DelaySeconds`, retries, chains, and batches.
- `CloudflareQueueDriver` (`@tamarak/laravel-ts-runtime-cloudflare`): dispatches directly onto Cloudflare Queues.
- Worker & CLI: `runQueueWorker` (cancellable daemon loop), `laravel queue:work --daemon --sleep=250`, `laravel queue:failed`, `laravel queue:retry <id|all>`, `laravel queue:flush`.

## Events & Cron Scheduling
Wrap database writes in `dbTransaction(ctx, async (txDb) => ...)` so `afterCommit` events/jobs only dispatch on commit. Register cron tasks via `defineSchedule(...)` (`laravel schedule:list` / `laravel schedule:run`).
