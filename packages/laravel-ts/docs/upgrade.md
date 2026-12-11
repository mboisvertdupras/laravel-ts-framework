# Upgrade Guide

## v0.4.0

The packages are now published to npm under the `@tamarak` scope.

### Breaking API Changes

#### Packages are renamed to `@tamarak/laravel-ts` and `@tamarak/laravel-ts-*`

**Likelihood of impact:** High

`laravel-ts` is now `@tamarak/laravel-ts`, and every `@laravel-ts/<name>` package is now `@tamarak/laravel-ts-<name>`. The old names are not published anymore, so applications must change their dependencies in `package.json` and every import specifier, including subpaths such as `laravel-ts/http`.

| Before | After |
| :--- | :--- |
| `laravel-ts` | `@tamarak/laravel-ts` |
| `laravel-ts/http`, `/db`, `/inertia`, `/queue`, `/workflow`, `/storage`, `/notifications`, `/broadcast`, `/social`, `/search`, `/testing` | `@tamarak/laravel-ts/http`, `/db`, `/inertia`, `/queue`, `/workflow`, `/storage`, `/notifications`, `/broadcast`, `/social`, `/search`, `/testing` |
| `@laravel-ts/core` | `@tamarak/laravel-ts-core` |
| `@laravel-ts/http` | `@tamarak/laravel-ts-http` |
| `@laravel-ts/db` | `@tamarak/laravel-ts-db` |
| `@laravel-ts/inertia` | `@tamarak/laravel-ts-inertia` |
| `@laravel-ts/queue` | `@tamarak/laravel-ts-queue` |
| `@laravel-ts/workflow` | `@tamarak/laravel-ts-workflow` |
| `@laravel-ts/storage` | `@tamarak/laravel-ts-storage` |
| `@laravel-ts/notifications` | `@tamarak/laravel-ts-notifications` |
| `@laravel-ts/broadcast` | `@tamarak/laravel-ts-broadcast` |
| `@laravel-ts/social` | `@tamarak/laravel-ts-social` |
| `@laravel-ts/search` | `@tamarak/laravel-ts-search` |
| `@laravel-ts/testing` | `@tamarak/laravel-ts-testing` |
| `@laravel-ts/cli` | `@tamarak/laravel-ts-cli` |
| `@laravel-ts/runtime-bun` | `@tamarak/laravel-ts-runtime-bun` |
| `@laravel-ts/runtime-cloudflare` | `@tamarak/laravel-ts-runtime-cloudflare` |
| `@laravel-ts/runtime-node` | `@tamarak/laravel-ts-runtime-node` |

**What to search for:** `laravel-ts` and `@laravel-ts/` across `package.json`, `src/`, `tests/`, `tsconfig.json` (`paths`), bundler and Wrangler configuration, scripts, and `AGENTS.md`/`CLAUDE.md`. Reinstall afterwards so the lockfile drops the old names.

```diff
 // package.json
 "dependencies": {
-  "laravel-ts": "^0.3.0",
-  "@laravel-ts/runtime-bun": "^0.3.0"
+  "@tamarak/laravel-ts": "^0.4.0",
+  "@tamarak/laravel-ts-runtime-bun": "^0.4.0"
 }

 // src/**/*.ts
-import { json } from "laravel-ts/http";
-import { serveBun } from "@laravel-ts/runtime-bun";
+import { json } from "@tamarak/laravel-ts/http";
+import { serveBun } from "@tamarak/laravel-ts-runtime-bun";
```

#### Packages ship compiled JavaScript instead of TypeScript source

**Likelihood of impact:** Medium

Each package now contains `dist/` (JavaScript plus `.d.ts` files) and its `exports` point there, so Node, Bun, Cloudflare Workers and bundlers load the packages without a TypeScript loader, and `tsc` resolves the types under both `moduleResolution: "bundler"` and `"nodenext"`. The `src/` directories are no longer published, so imports of source paths stop resolving. Only the paths listed in each package's `exports` are supported.

**What to search for:** `node_modules/@laravel-ts/` and `node_modules/laravel-ts/` in scripts, `package.json`, and CI files, especially the CLI entry `./node_modules/@laravel-ts/cli/src/bin.ts`.

The CLI is published as the `laravel` bin of `@tamarak/laravel-ts-cli` and still runs under Bun. Add the package as a dev dependency and call the bin:

```diff
 // package.json
 "scripts": {
-  "laravel": "bun run ./node_modules/@laravel-ts/cli/src/bin.ts"
+  "laravel": "laravel"
 },
 "devDependencies": {
+  "@tamarak/laravel-ts-cli": "^0.4.0"
 }
```

Run it with `bun run laravel <command>`.

### Behavioral Changes & Improvements

- **Brand symbols and telemetry scope use the new names:** The `Symbol.for(...)` keys that brand framework errors, `Decimal` and `RuntimeStorageManager` are now `@tamarak/laravel-ts-core.<Name>` and `@tamarak/laravel-ts-storage.RuntimeStorageManager`, and `OtlpHttpTracer` reports the instrumentation scope `@tamarak/laravel-ts-core`. This only matters if your code or dashboards referred to the old strings.

---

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

Initial Tier 1 release of `@tamarak/laravel-ts` (Multi-Runtime WinterTC TypeScript).

- Portable core packages: `@tamarak/laravel-ts-core`, `@tamarak/laravel-ts-http`, `@tamarak/laravel-ts-db`, `@tamarak/laravel-ts-inertia`, `@tamarak/laravel-ts-testing`, `@tamarak/laravel-ts-cli`.
- First-class runtime adapters: `@tamarak/laravel-ts-runtime-bun` and `@tamarak/laravel-ts-runtime-cloudflare`.
- Stateless `api` routes authenticate via `Authorization: Bearer <token>` and skip session/cookie overhead.
