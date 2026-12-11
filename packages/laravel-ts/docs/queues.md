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
- **Delays never run a job early:** The database and Redis drivers store whole Unix seconds and the SQS and Cloudflare drivers send whole `delaySeconds`, so a delay or retry backoff is rounded **up** to the next whole second (`1.5s` becomes `2s`, `800ms` becomes `1s`); a zero or negative delay means now.
- **SQS delays beyond 15 minutes:** SQS caps `DelaySeconds` at 900. A longer delay is sent as 900 with the intended `availableAt` (whole Unix seconds, rounded up) in the message envelope. A worker that receives the message before `availableAt` sends it again with the remaining delay (at most 900 seconds, rounded up) and deletes the original, repeating until the time arrives; `availableAt` is preserved across hops.
- Worker & CLI: `runQueueWorker` (cancellable daemon loop), `laravel queue:work --daemon --sleep=250`, `laravel queue:failed`, `laravel queue:retry <id|all>`, `laravel queue:flush`.

## Events & Cron Scheduling
Wrap database writes in `dbTransaction(ctx, async (txDb) => ...)` so `afterCommit` events/jobs only dispatch on commit. Register cron tasks via `defineSchedule(...)` (`laravel schedule:list` / `laravel schedule:run`).
