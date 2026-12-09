# Testing Laravel TS Applications

Tests run in-process via `app.fetch(new Request(...))` with zero TCP sockets and zero global state:

- Boot isolated test apps with `createTestApp()` — each test gets its own SQLite database, `FakeClock`, `RateLimiter`, and subsystem fakes.
- Use `app.actingAs(user)` (automatically sends encrypted session cookies on `web` routes and Bearer tokens on `/api/*`), `app.withToken(token)`, `app.postForm()`, `app.postJson()`, `app.patchJson()`.
- Advance or freeze time deterministically with `app.travel(hours(2))` and `app.freezeTime(date)` — controls `ctx.clock.now()`, signed URLs, Bearer tokens, and rate limiters.
- Fake subsystems per test with `app.fakeQueue()`, `app.fakeMail()`, `app.fakeEvents()`, and `app.swap("stripe", fakeStripe)`.
- Always call `await app.close()` in `finally` to drain background tasks and close SQLite handles.
