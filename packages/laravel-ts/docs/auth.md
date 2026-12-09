# Authentication, Authorization & Secret Hygiene

- **Web routes:** Encrypted AES-256-GCM cookie sessions (`laravel_session`) + HMAC-SHA256 CSRF protection (`403` `TokenMismatchError` + `X-CSRF-Error: token-mismatch` on mismatch). Unauthenticated web requests redirect to the named `login` route (fallback `/login`).
- **API routes:** Stateless Bearer tokens issued via `ctx.auth.issueToken(user, { expiresIn })` and verified via Web Crypto + `Clock` (`401` on failure).
- **Authorization:** Authentication never implies authorization. Define policies with `definePolicy<SafeUser, Model>(...)` and check with `ctx.authorize(PostPolicy.update, post)` or `defineInput({ authorize: ... })`.
- **Secrets (`LTS004`):** Wrap hashes/tokens in `PasswordHash` and `RememberToken`. Both throw in `toJSON()`, and `json()` / `inertia.render()` enforce `JsonSafe<T>` at compile time.
- **Rate Limiting:** Use `.middleware("throttle:5,1")` or named `rateLimiters` in `defineApp` to return `429 Too Many Requests` with `Retry-After` and `X-RateLimit-*` headers.
