# Upgrade Guide

## v0.3.1

The packages are now published to npm under the `@tamarak` scope.

This patch release is the exception to the rule that patch releases need no application changes: laravel-ts versions follow upstream's (0.3.x while upstream is at 0.3), so the rename and the breaking changes below ship in 0.3.1.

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
+  "@tamarak/laravel-ts": "^0.3.1",
+  "@tamarak/laravel-ts-runtime-bun": "^0.3.1"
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
+  "@tamarak/laravel-ts-cli": "^0.3.1"
 }
```

Run it with `bun run laravel <command>`.

#### `exceptTrim` matches dot paths, not bare field names

**Likelihood of impact:** Medium (only if you pass `exceptTrim` to `defineInput`)

`defineInput({ exceptTrim })` used to compare each entry with the bare key of a field at any depth, so `exceptTrim: ["bio"]` also protected `profile.bio` and `users.0.bio`. Entries now match the full dot path of the value (object keys as written, list items by index), and `*` matches any characters, as in Laravel's `Str::is`. `["bio"]` now matches only a top-level `bio`.

**What to search for:** `exceptTrim`.

```ts
// Before: matched a `bio` field anywhere.
exceptTrim: ["bio"]
// After: spell out where it is, or use a wildcard.
exceptTrim: ["bio", "profile.bio", "*.bio"]   // top level, one path, any depth beyond the top level
```

Two related fixes: `password`, `password_confirmation` and `current_password` are now always left untouched, even when `exceptTrim` is given (before, passing `exceptTrim` replaced that built-in list and passwords were trimmed), and `ctx.validate` now normalizes a JSON body that is a list or a single string as well as an object (before, a list reached the schema untrimmed and a string body became `{}`).

#### `rules.decimal(n)` requires exactly `n` decimal places

**Likelihood of impact:** Medium (if you use `rules.decimal`)

`rules.decimal(2)` used to accept up to two places and normalize them (`"12"` and `"12.5"` parsed as `12.00` and `12.50`). It now requires exactly `n` places, as `decimal:N` does in Laravel and in Laravel for Rust and Go: `"12.50"` passes, `"12"`, `"12.5"` and `"12.505"` fail. The default message is now `The Amount field must have 2 decimal places.` (it was `must be a valid decimal with up to 2 decimal places`).

**What to search for:** `rules.decimal(`. Clients that send `"12"` or `"12.5"` for a money field must send `"12.00"` or `"12.50"`; if you want to keep the old leniency, normalize the string before validation (`Decimal.fromString(value, 2).toString()`).

#### `rules.url()` only allows `http` and `https` by default

**Likelihood of impact:** Medium (if you use `rules.url`)

`rules.url()` used to accept any `scheme://host`, so `ftp://example.com`, `file://host/path` and `javascript://host/%0aalert(1)` passed. The default is now `http` and `https` (any case), as in Laravel for Rust and Go. Other schemes need an explicit list; an empty list means the default:

```ts
rules.url("Website");                                   // http, https
rules.url("Mirror", { schemes: ["https"] });            // https only
rules.url("Feed", { schemes: ["https", "ftp", "foo"] }); // exactly these
```

**What to search for:** `rules.url(`. A field that has to accept `ftp://`, `ws://` or an app scheme needs `schemes`.

### Behavioral Changes & Improvements

- **Brand symbols and telemetry scope use the new names:** The `Symbol.for(...)` keys that brand framework errors, `Decimal` and `RuntimeStorageManager` are now `@tamarak/laravel-ts-core.<Name>` and `@tamarak/laravel-ts-storage.RuntimeStorageManager`, and `OtlpHttpTracer` reports the instrumentation scope `@tamarak/laravel-ts-core`. This only matters if your code or dashboards referred to the old strings.
- **The session cookie expires after `SESSION_LIFETIME` minutes** (likelihood: high): The session cookie used to have no `Max-Age` or `Expires`, so it lasted until the browser closed. It now carries `Max-Age=7200` (`SESSION_LIFETIME`, 120 minutes by default) and is sent again with a fresh `Max-Age` on every web response to a request that has a valid session cookie, so users stay signed in while they use the app and are signed out after the lifetime without a request. Set `SESSION_EXPIRE_ON_CLOSE=true` to keep the old behaviour (no `Max-Age`). Declare `SESSION_LIFETIME` and `SESSION_EXPIRE_ON_CLOSE` in your `env` schema, because they are read from the validated env. Responses to requests that carry a session cookie now always include a `Set-Cookie` header, which matters if you cache web responses at a CDN; sessions that were written before still work, and the cookie value is unchanged.
- **`OPTIONS` on an existing path returns `200` with `Allow`** (likelihood: low): `OPTIONS /posts` used to answer `405 Method Not Allowed` whenever the path existed for other methods. It now answers `200` with an empty body and `Allow: GET, HEAD, POST` (the same list the `405` carries); a path that matches nothing is still `404`. A `corsMiddleware()` registered for the group still answers the preflight first, with `204` and the CORS headers. Tests or monitors that expect a `405` for `OPTIONS` need updating.
- **HMAC signatures must be in their canonical encoding** (likelihood: low): `hmacVerify` compared the decoded bytes of the signature, and base64 decoding ignores the two unused bits of the last character of a 43-character signature (and accepts `+`, `/`, `=` and whitespace), so several different strings verified as the same signature. Signed URLs (`"signed"` middleware, `verifySignedUrl`), CSRF tokens and Reverb auth signatures now accept only the exact text `hmacSign` produces. A signature a client re-encoded (standard alphabet, padding, whitespace) no longer verifies; links and tokens the framework issued are unaffected. Nothing is needed unless you hand-built signatures with another base64 encoder.
- **`securityHeadersMiddleware()` covers every response of its group** (likelihood: medium): The headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and `HSTS` and `CSP` when configured) were only added to responses a handler returned as a `Response` or `json(...)`. Inertia pages and redirects, 404 and 405 answers, CSRF failures, validation redirects and unhandled-error pages went out without them. The kernel now applies them to all of those in a group that registers the middleware. A response that already sets one of the headers keeps its value. Check anything that compared exact response headers of those responses, and any page that must be framed from another origin (`frameOptions` applies to the Inertia pages now, where before the header was missing).
- **A blank string is what `trim()` strips** (likelihood: low): Validation and input trimming now share one definition: `requiredString`, `defineInput`'s `""`-to-`null` conversion and the other rules' blank checks treat a string made only of ECMAScript whitespace and line terminators (tab, LF, VT, FF, CR, space, NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF) as blank. Nothing changes if you did not rely on the edges: NUL (blank in PHP and Rust) and U+0085 (blank in Go) are not blank here, and U+FEFF (not blank in Go) is. This is a recorded policy difference, not a gap.
- **`inTransaction(ctx)`** (likelihood: low): New `@tamarak/laravel-ts-db` helper that reports whether a context is inside `dbTransaction` (see the database guide). Nothing changes for existing code.
- **`Str.ulid()` returns lowercase ULIDs** (likelihood: low): ULIDs are now generated in lowercase Crockford base32 (`01kdvdna3v...`), as Laravel's `HasUlids` and Laravel for Rust and Go write them; they used to be uppercase. Comparing a stored uppercase ULID with a new one as plain strings, matching ULIDs with an uppercase-only pattern, or sorting a column that mixes both cases is affected; ULIDs sort by time within one case, and lowercase sorts after uppercase. Existing uppercase values stay valid; compare them case-insensitively or lowercase them once (`UPDATE users SET id = lower(id)`) if you need one form.
- **SSR output has one `<title>`** (likelihood: low): The SSR document used to contain the server's `<title>` followed by the `<title>` that server-side rendering returned in `head`, and browsers use the first. The SSR `<title>` is now dropped (any `data-inertia` key, any case), so the server's `title` is the only one; the visible title does not change. If you rely on the SSR page title in the initial HTML, set it through the server instead. Other SSR head elements are unchanged.
- **Inertia DevTools can record on listed hosts (`INERTIA_DEVTOOLS_HOSTS`)** (likelihood: low): New and opt-in. List extra hosts (`*.ngrok.app,dev.example.com`) in the env to let the local DevTools recorder run behind a tunnel or remote development environment. Nothing changes unless you set it, and it still requires `APP_ENV=local` and `devtools: true`; add `INERTIA_DEVTOOLS_HOSTS` to your `env` schema so it reaches the app.
- **Queue delays round up, and SQS delays beyond 15 minutes work** (likelihood: low): A delay or retry backoff with a fractional second used to be rounded down, so a job could run up to one second early (`1.5s` ran after `1s`; `800ms` ran at once on SQS and Cloudflare Queues). The database, Redis, SQS and Cloudflare drivers now round up to the next whole second; a zero or negative delay is still "now". On SQS, delays over 900 seconds used to be cut to 900 and ran early; `SqsQueueDriver` now stores `availableAt` in the message envelope and sends the message on again with the remaining delay until that time, so queued messages gain an optional `availableAt` field. Tests that compare stored `available_at` values or `delaySeconds` for fractional delays will see the rounded-up numbers.
- **Stalled request bodies fail with `408` (`SERVER_BODY_TIMEOUT`)** (likelihood: low): A body for `POST`/`PUT`/`PATCH`/`DELETE` that sends no bytes for 60 seconds now fails with `408 Request Timeout` and `Connection: close`. Set `SERVER_BODY_TIMEOUT=<seconds>` to change the limit (and declare it in your `env` schema) or `0` to remove it; clients that upload with pauses longer than a minute are the only ones affected. `serveNode` now streams the request body into the kernel instead of buffering it first, which does not change what your handlers see.
- **`redirect.back()` ignores more unsafe referers** (likelihood: low): Besides cross-origin referers (since 0.3), `redirect.back()`, Inertia back redirects and validation redirects now ignore a `Referer` that contains a backslash, tab, CR or LF (`/\evil.example`, `/<TAB>/evil.example`, `http://app.test\@evil.example`), which browsers can read as another host. Such requests go to the redirect's fallback. Real browsers never send these characters, so only tests that fake the header can notice.
- **Routes match per HTTP method** (likelihood: medium): A static route for one method no longer shadows a parameter route for another, so `GET /onboarding/:step` now answers `GET /onboarding/basics` when `POST /onboarding/basics` is also registered (before, the request returned `405`). `HEAD` resolves to a route's explicit `HEAD` handler, else its `GET` handler, at each candidate, and `Allow` on a `405` is the union across every route matching the path. Routes that differ only by method can now also name the same position differently (`GET /posts/:post`, `DELETE /posts/:id`); each handler sees its own name in `ctx.params`. **What to search for:** `405` assertions in tests for paths that have both a static and a parameter route, and `Allow` header assertions.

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
