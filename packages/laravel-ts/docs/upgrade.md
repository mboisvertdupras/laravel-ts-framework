# Upgrade Guide

## v0.4.0

### Breaking API Changes

### Behavioral Changes & Improvements

- **`redirect.back()` ignores more unsafe referers** (likelihood: low): Besides cross-origin referers (since 0.3), `redirect.back()`, Inertia back redirects and validation redirects now ignore a `Referer` that contains a backslash, tab, CR or LF (`/\evil.example`, `/<TAB>/evil.example`, `http://app.test\@evil.example`), which browsers can read as another host. Such requests go to the redirect's fallback. Real browsers never send these characters, so only tests that fake the header can notice.
- **Routes match per HTTP method** (likelihood: medium): A static route for one method no longer shadows a parameter route for another, so `GET /onboarding/:step` now answers `GET /onboarding/basics` when `POST /onboarding/basics` is also registered (before, the request returned `405`). `HEAD` resolves to a route's explicit `HEAD` handler, else its `GET` handler, at each candidate, and `Allow` on a `405` is the union across every route matching the path. Routes that differ only by method can now also name the same position differently (`GET /posts/:post`, `DELETE /posts/:id`); each handler sees its own name in `ctx.params`. **What to search for:** `405` assertions in tests for paths that have both a static and a parameter route, and `Allow` header assertions.

## v0.3.0

Synced with Laravel Rust & Laravel Go `v0.3.0` while preserving WinterTC multi-runtime portability (`"types": []`).

### Breaking API Changes

#### CSRF token mismatches return `403` with `TokenMismatchError` & `X-CSRF-Error: token-mismatch`

CSRF verification rejects missing or invalid tokens with HTTP `403 Forbidden`, `TokenMismatchError` (aliased as `CsrfMismatchError`), and an `X-CSRF-Error: token-mismatch` response header instead of the non-standard `419`.

**What to search for:** `419` across `src/`, `tests/`, and frontend Inertia listeners.

```ts
// Handling expired Inertia forms via custom error renderer on createHttpApplication / defineApp errors hook:
errors: {
  render(error, request) {
    if (error instanceof TokenMismatchError && request.headers.get("x-inertia") === "true") {
      return redirect.back("/", 303, { status: "The page expired. Please try again." });
    }
    return null;
  },
}
```

Frontend listeners should inspect `headers["x-csrf-error"] === "token-mismatch"` instead of `status === 419`.

### Behavioral Changes & Improvements

- **Fallbacks match `GET` and `HEAD` only:** Unmatched `POST`/`PUT`/`PATCH`/`DELETE` requests return `404` directly instead of hitting `.fallback()` or triggering CSRF errors. Use `group.any("*path", handler)` when a fallback needs all verbs.
- **Automatic API JSON `404` & `405`:** Apps registering `api` routes automatically register `/api/*fallback` returning JSON `404 {"message":"Not Found"}` without session overhead, and wrong HTTP methods on `/api/*` return JSON `405 {"message":"Method Not Allowed"}` with an `Allow` header.
- **Session fixation & stale cookie hardening:** `SessionStore.fromCookie` mints a fresh session ID and emits `Set-Cookie` whenever an incoming session cookie cannot be resolved in the session store.
- **Same-origin `redirect.back()`:** Cross-origin `Referer` headers are ignored so `redirect.back(fallback)` cannot become an open redirect.
- **Trusted proxies `clientIp(request, "*")`:** When trusting `"*"`, only the immediate calling proxy hop is read from `X-Forwarded-For` instead of spoofable leftmost hops.
- **Built-in HTML error pages preserve CSP nonces:** When `securityHeadersMiddleware({ contentSecurityPolicy: "...", cspNonce })` runs on HTML web routes, built-in HTML error pages carry `<style nonce="...">`.
- **Signed URL `#fragment` & pagination `#fragment`:** `createSignedUrl` and `buildPaginationUrl` / `paginateQuery({ path, fragment })` preserve URL hash fragments.
- **Inertia v3 history flags & local DevTools:** Added `inertia.clearHistory(session)`, `inertia.preserveFragment(session)` (persisting across redirects until the next page renders), `encryptHistory`, and `InertiaDevtoolsRecorder` (active only when `APP_ENV=local` on loopback hosts).
- **Secrets & Storage & Queue safety:** Added `http.redactUrl()` (used by `WebhookSlackDriver`), `StorageDisk.stat()` & safe `deleteDirectory()` (leaving regular files untouched), PostgreSQL `FOR UPDATE SKIP LOCKED` claims, chain queue inheritance, graceful worker completion of reserved jobs on abort, and `SERVER_IDLE_TIMEOUT` (default `75` seconds) in `serveBun`/`serveNode`.
- **Utilities & Validation:** `Str.plural`/`singular` keep uppercase acronyms (`URL` → `URLs`), `Num.fileSize`/`abbreviate`/`forHumans` roll up cleanly on rounding boundaries and never display `-0`, `rules.url()` rejects empty host labels, `rules.extensions()` checks file extensions, and `rules.confirmed`/`same`/`different` compare `Decimal`/`bigint` values against strings.

---

## v0.1.0

Initial Tier 1 release of `laravel-ts` (Multi-Runtime WinterTC TypeScript).

- Portable core packages: `@laravel-ts/core`, `@laravel-ts/http`, `@laravel-ts/db`, `@laravel-ts/inertia`, `@laravel-ts/testing`, `@laravel-ts/cli`.
- First-class runtime adapters: `@laravel-ts/runtime-bun` and `@laravel-ts/runtime-cloudflare`.
- Stateless `api` routes authenticate via `Authorization: Bearer <token>` and skip session/cookie overhead.
