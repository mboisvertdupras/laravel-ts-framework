# Release Notes for 0.x

## [Unreleased](https://github.com/mboisvertdupras/laravel-ts-framework/compare/v0.3.1...main)

## [v0.3.1](https://github.com/mboisvertdupras/laravel-ts-framework/compare/v0.3.0...v0.3.1) - 2026-12-11

* Set up npm release workflow modelled on Laravel's by [@mboisvertdupras](https://github.com/mboisvertdupras) in https://github.com/mboisvertdupras/laravel-ts-framework/pull/1
* Publish under the [@tamarak](https://github.com/tamarak) scope with a compiled JS build by [@mboisvertdupras](https://github.com/mboisvertdupras) in https://github.com/mboisvertdupras/laravel-ts-framework/pull/3
* Upstream sync, run 1: validation fixtures, HTTP harness, and the 0.3.0 to 6a69cf1c ledger by [@mboisvertdupras](https://github.com/mboisvertdupras) in https://github.com/mboisvertdupras/laravel-ts-framework/pull/2
* Document trusted-publisher setup for the next release by [@mboisvertdupras](https://github.com/mboisvertdupras) in https://github.com/mboisvertdupras/laravel-ts-framework/pull/4

## [v0.3.0](https://github.com/mboisvertdupras/laravel-ts-framework/releases/tag/v0.3.0) - 2026-12-09

Synced with Laravel Rust & Laravel Go `v0.3.0` while preserving WinterTC multi-runtime portability (`"types": []`).

### Breaking changes

* CSRF token mismatches return `403` with `TokenMismatchError` (alias `CsrfMismatchError`) and an `X-CSRF-Error: token-mismatch` header instead of `419`. See the [upgrade guide](packages/laravel-ts/docs/upgrade.md).

### Changes

* Fallbacks match `GET` and `HEAD` only; unmatched `POST`/`PUT`/`PATCH`/`DELETE` requests return `404` directly
* Apps registering `api` routes get automatic JSON `404` and `405` responses
* `SessionStore.fromCookie` mints a fresh session ID when an incoming session cookie cannot be resolved
* `redirect.back()` ignores cross-origin `Referer` headers
* `clientIp(request, "*")` reads only the immediate proxy hop from `X-Forwarded-For`
* Built-in HTML error pages preserve CSP nonces
* `createSignedUrl`, `buildPaginationUrl` and `paginateQuery({ path, fragment })` preserve URL fragments
* Inertia v3: `inertia.clearHistory`, `inertia.preserveFragment`, `encryptHistory` and `InertiaDevtoolsRecorder` (local only)
* Added `http.redactUrl()`, `StorageDisk.stat()`, safe `deleteDirectory()`, PostgreSQL `FOR UPDATE SKIP LOCKED` claims, chain queue inheritance, graceful worker completion on abort, and `SERVER_IDLE_TIMEOUT` (default `75` seconds) in `serveBun`/`serveNode`
* `Str.plural`/`singular` keep uppercase acronyms, `Num.fileSize`/`abbreviate`/`forHumans` round cleanly and never display `-0`, `rules.url()` rejects empty host labels, `rules.extensions()` checks file extensions, and `rules.confirmed`/`same`/`different` compare `Decimal`/`bigint` values against strings
