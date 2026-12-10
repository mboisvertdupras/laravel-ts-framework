# Upstream sync state

State and ledger of the weekly parity sync with Laravel's Rust and Go frameworks. The procedure is in [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md). The starter (`laravel-ts`) and the porting kit follow the same SHAs.

## Synced SHAs

Rows of this table are machine-read: the first cell is `laravel/<repo>`, the second a full 40-character SHA, which is the last upstream `0.x` commit a verified run covered. `bun run conformance:http -- --upstream-file UPSTREAM.md` reads it. Keep this table first in the file, and keep other SHAs off these rows.

| repo | last-synced SHA | commit date (UTC) | range of the last run |
| --- | --- | --- | --- |
| laravel/rust-framework | `6a69cf1cbd7dd93b674c7ae134f9fbc21c5546f4` | 2026-12-10 21:05 | v0.3.0..6a69cf1c (47 commits) |
| laravel/go-framework | `b3c6e6af805d1bd6c183a02cc31bcbf7c30a9762` | 2026-12-10 21:05 | v0.3.0..b3c6e6af (29 commits) |
| laravel/rust | `9d98610f059943f741cf6205a8613a8866bd2cf7` | 2026-12-10 17:42 | v0.3.0..9d98610 (13 commits) |
| laravel/go | `c1de98e0c183109697b4be41db58730b1b06f450` | 2026-12-10 17:43 | v0.3.0..c1de98e (10 commits) |

Run history (bases of each run; no `laravel/` prefix so the table above stays the only one parsed):

| run | upstream | base SHA | base commit date (UTC) | head |
| --- | --- | --- | --- | --- |
| 1 | rust-framework | `e67594d1f2f941b69cd873c1f20aee96cce907c7` (tag v0.3.0) | 2026-12-08 19:39 | 6a69cf1c |
| 1 | go-framework | `dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8` (tag v0.3.0) | 2026-12-08 19:37 | b3c6e6af |
| 1 | rust | `fbfe5334914f8dcb3808d6ca4233a80dc5bbc2a2` (tag v0.3.0) | 2026-12-08 19:46 | 9d98610 |
| 1 | go | `f04156e0c1a15fc3498be0d88fcff4e9c3b1f1e5` (tag v0.3.0) | 2026-12-08 19:45 | c1de98e |

How the bases of run 1 were chosen: laravel-ts 0.3.0 (tag `v0.3.0`, 2026-12-09 02:28 UTC) was released hours after the four upstream `v0.3.0` tags (2026-12-08) and was ported against them, so the first run covers everything after the upstream `v0.3.0` tags. Later runs start at the SHAs in the first table.

Workspaces of run 1 (branch `upstream-sync` in each): framework code up to `5721291` (the one commit after it adds this file and UPSTREAM-SYNC.md), on `origin/0.x` `37056b0`; starter HEAD `d11941e`, on `origin/0.x` `1d7eb61`; porting kit commit `c4c11d4`, on `ecd8eca` (no remote).

## Verification per run

Validation fixtures (`bun run conformance:validation`; a distinct case is counted as in `packages/core/tests/support/upstream-cases.ts`: sha256 of the family and the canonical JSON of the case, default-message templates by rule name):

| run | upstream fixtures at | distinct | passing | policy overrides | unmappable | known gaps | legacy suite |
| --- | --- | --- | --- | --- | --- | --- | --- |
| import baseline (merge `fe79760`, baseline of `2407e71`) | rust-framework 6a69cf1c, go-framework b3c6e6af | 4578 | 699 | 114 | 70 | 3695 | 81 cases pass |
| 1 | same | 4578 | **726** | 98 | 70 | 3684 | 82 cases pass |

The raw import (`1043d4a`) passed 624 before the fixture-branch fixes. The fixtures hold 8890 cases in 27 JSON files (4312 repeat an identical case); `SOURCE.json` lists 28 copied files, with `validation-coverage.md`. The legacy suite is `packages/core/tests/fixtures/validation-cases.json`; V-1 rewrote three decimal expectations and added one, which is why it has 82 entries.

HTTP harness (`bun run conformance:http -- --ts-app <starter worktree>`, 9 scripts, 209 steps):

| run | expected differences | ts-policy-override | ts-gap | rust-go-divergence | unexpected | allowlist entries |
| --- | --- | --- | --- | --- | --- | --- |
| first trace (before H-01..H-04, L-01/L-02) | 1650 | 589 | 994 | 67 | 0 | 46 |
| 1 | 1350 | 761 | 521 | 68 | 0 | 45 |

Source-of-truth files:

| What | File |
| --- | --- |
| Validation counts, per family and file | `packages/core/tests/fixtures/upstream/baseline.json` |
| Intentional validation differences | `packages/core/tests/fixtures/upstream/POLICY-OVERRIDES.md` (data: `policy-overrides.json`) |
| Validation cases TS should pass but does not | `packages/core/tests/fixtures/upstream/known-gaps.json` |
| Fixtures copied from upstream, with SHAs and checksums | `packages/core/tests/fixtures/upstream/SOURCE.json` |
| Every accepted HTTP difference, with class and reason | `conformance/http/expected-differences.json` |
| Normalised HTTP traces of the three apps | `conformance/http/traces/{rust,go,ts}/` |

## Deferred decisions

None open. Closed in run 1 (decided by the user):

| id | question | decision, in the user's words | commit |
| --- | --- | --- | --- |
| V-1 | `rules.decimal(n)`: exactly `n` places, or up to `n` | "match upstream": exactly `n` places | `ca92c32` |
| V-2 | `rules.url()` default schemes | "match upstream": `http` and `https` by default (`schemes` option) | `538ed7e` |
| V-3 | What counts as a blank string | "match TS/Bun conventions": the set `String.prototype.trim()` strips, which differs from Rust/PHP's trim set | `e92dac7` |

## Backlog

Known gaps that need no user input, only implementation in a later run. A sync run may close a few (security first), each a small change with tests. Remove an item when it is closed and name the commit in the run section.

### Security

| id | item | source |
| --- | --- | --- |
| B-01 | Trusted-proxy host rebuilding for `redirect.back()`. Rust and Go apply trusted proxies (`X-Forwarded-Host`, scheme) in the kernel before handlers run (go-framework `web/proxy.go`, rust-framework `trust_proxies`); TS compares the Referer with `new URL(request.url).origin` (`safeRedirectBack`, `packages/http/src/kernel.ts`), so behind a TLS-terminating proxy a same-site Referer is rejected. It fails closed (falls back to `/`). | L-03 |

No harness difference is classified `security` any more: the only one, missing security headers on web answers, is fixed (H-01).

### Client-visible

| id | item | source |
| --- | --- | --- |
| B-02 | **Regression from H-01 (`cdbc148`): fix before the next release.** `withMissingResponseHeaders` rebuilds the `Response` from `res.body`; on Bun a string body then loses its implicit `text/plain`, so the 405 and any `new Response("text")` without its own Content-Type behind `securityHeadersMiddleware()` is served as `application/octet-stream`. The H-01 tests call `app.fetch` directly and cannot see it. Fix: keep or set the content type of string bodies and test through `Bun.serve`. | allowlist `ts-405-served-as-octet-stream` (3) |
| B-03 | The session cookie is renewed only on answers of matched web routes (H-04). Rust and Go send it on every web answer, including a first request, 404s and CSRF 403s. | `ts-session-cookie-not-sent-on-every-web-answer` (38) |
| B-04 | No `XSRF-TOKEN` cookie, so a browser client cannot echo `X-XSRF-TOKEN` unless the page embeds the token. | `ts-no-xsrf-cookie` (136) |
| B-05 | Inertia page objects lack `head` and `sharedProps`, so pages cannot set head tags from the server. | `ts-inertia-page-lacks-head-and-shared-props` (71) |
| B-06 | Unmatched web routes get no web-group fallback (no Inertia `Error` page, no session), and an unmatched path or a redirecting handler skips the stale Inertia version check. | `ts-no-web-fallback` (24), `ts-404-skips-inertia-version-check` (5), `ts-version-check-only-when-a-page-is-rendered` (3) |
| B-07 | Validation failures: Laravel's `message` and field wording (`The given data was invalid.` today), Inertia `errors` as one string per field (TS sends lists), old input flashed for the next page, an XHR with `Accept: */*` is not treated as JSON, a malformed JSON body is read as `{}`, `rules.email()` rejects `a&b@example.com`, and a missing email says `must be a valid email address` instead of `is required`. | `ts-validation-failure-wording` (15), `ts-inertia-errors-are-message-lists` (5), `ts-no-old-input` (15), `ts-xhr-is-not-json-without-accept` (4), `ts-malformed-json-body-is-an-empty-body` (2), `ts-email-rule-rejects-ampersand` (1) |
| B-08 | `redirect.back()` with no usable Referer answers the explicit fallback or `/`; Rust and Go fall back to the previous URL kept in the session. | `ts-back-uses-referer-only` (2) |
| B-09 | No external Inertia redirect (409 + `X-Inertia-Location`) in `@laravel-ts/inertia`. | `ts-no-inertia-location` (3) |
| B-10 | `POST /broadcasting/auth` answers carry no `Cache-Control: no-store, private`. | `ts-no-cache-control-on-broadcast-auth` (17) |
| B-11 | `defineJob` has no per-job timeout, so a timeout error cannot name the job. | L-15 |
| B-12 | No workflow cancel API, so a running step cannot finish when its run is cancelled. | L-07 |
| B-13 | Validation known gaps, 3684 cases: see the table below. | `known-gaps.json` |

Validation known gaps by family (counts of distinct cases; each group in `known-gaps.json` has its recommendation):

| family | cases | what is missing |
| --- | --- | --- |
| conditional presence | 1488 | `accepted_if`, `declined_if`, `present_*`, `missing_*`, `prohibited_*`, `required_*` families, `filled`, nested and labelled variants |
| small string and format rules | 528 | `alpha*`, `ascii`, `base64`, `digits*`, `starts_with`/`ends_with` and negations, `hex_color`, `ip*`, `mac_address`, `json`, `ulid`, `lowercase`/`uppercase` |
| shapes | 385 | `list`, `allowed_keys`, `required_keys` |
| after/before | 370 | `after`, `after_or_equal`, `before`, `before_or_equal` for dates and datetimes, timestamp range |
| membership | 300 | `contains`, `doesnt_contain` |
| comparisons | 288 | `gt`, `gte`, `lt`, `lte` against another field |
| `multiple_of` | 145 | `multiple_of` |
| default messages | 88 | built-in default message templates |
| decimals other | 45 | decimal range, lexical forms |
| PCRE regex | 30 | `not_regex`, regex syntax (look-around, backreferences) |
| email grammar | 17 | Unicode and quoted local parts, IDNA domains, length limits |

### Cosmetic

| id | item | source |
| --- | --- | --- |
| B-14 | Redirects default to 303 for every method and client; Laravel's default is 302, raised to 303 only for an Inertia PUT, PATCH or DELETE. | `ts-redirects-default-to-303` (22) |
| B-15 | `Vary: X-Inertia` only on Inertia pages; the 409 lacks `X-Inertia-Version`. | `ts-no-vary-x-inertia-on-web-answers` (91), `ts-409-lacks-version-header` (5) |
| B-16 | Error answers are JSON or plain text where Rust and Go render an HTML page: CSRF failure, bad signature (and its wording), 405, `/up`. | `ts-csrf-failure-is-json` (12), `ts-signature-failure-is-json` (2), `ts-signature-failure-in-web-group-is-json` (8), `ts-signature-failure-wording` (11), `ts-405-is-plain-text` (4), `ts-up-is-a-json-api-route` (22) |
| B-17 | The Inertia DevTools loopback check compares `url.hostname === "::1"`, but `URL.hostname` is `"[::1]"`, so IPv6 loopback is never recognised (`packages/inertia/src/index.ts`). | L-08 |

## Run 1: v0.3.0 to the SHAs above

Vocabulary (also in UPSTREAM-SYNC.md): category is `Laravel invariant` (Rust and Go agree), `language-specific` (they diverge or it is tied to a language), `already covered` or `not applicable`. Decision is `adopt`, `adapt`, `drop` or `defer`; `already covered` and `not applicable` rows are always `drop`. SHA prefixes: `r:` rust-framework, `g:` go-framework, `rs:` rust, `gs:` go.

### Framework

| id | upstream | subject | category | decision | reason | TS change |
| --- | --- | --- | --- | --- | --- | --- |
| L-01 | r:f8b23e62 | Match routes per HTTP method so static paths do not shadow parameters | Laravel invariant | adopt | A static child shadowed a parameter route for other methods | `ad04bf2` radix-router.ts |
| L-02 | r:978836e4 | HEAD reaches the GET route a GET reaches | Laravel invariant | adopt | Needed with per-method matching | `ad04bf2` |
| L-03 | r:30cb7ff4 g:c6a147ab | Ignore cross-origin and unsafe referrers in back() | Laravel invariant | adapt | Cross-origin was already ignored; backslash and control-character referers were accepted | `a1e844d` kernel.ts |
| L-04 | r:340dab7d g:8f2bff5f | Input middleware on JSON list bodies; wildcard except patterns | Laravel invariant | adapt | `exceptTrim` matched the leaf name; now the dot path with `*` | `934599e` |
| L-05 | r:f5c6c9ed g:d9c580dc g:0cf5214d (revert) g:5e48a717 | Slow request body gives 408 (SERVER_BODY_TIMEOUT) | Laravel invariant | adapt | No body timeout existed | `0bb8e63` |
| L-06 | r:788f4ace g:db75600c | Reschedule early workflow wake-ups; round delayed queue timestamps up | Laravel invariant | adapt | Queue delays were floored; SQS delays over 900s ran early (multi-hop added). The workflow half was already covered: the tick-driven engine re-suspends early resumes | `aec1178` |
| L-07 | r:28df1f94 g:19c63cf3 | Running workflow step finishes when its run is cancelled | Laravel invariant | drop | TS workflows have no cancel API (B-12) | none |
| L-08 | r:b74f66e2 g:c23033d1 | Inertia DevTools record on hosts besides loopback | Laravel invariant | adopt | `INERTIA_DEVTOOLS_HOSTS` | `b47aa65` |
| L-09 | g:c225e6cf | Deduplicate SSR titles against the server-rendered head | language-specific | adapt | Go bug, but TS produced a duplicate `<title>` too; the server title wins, as in Go | `ba28637` |
| L-10 | r:830dfd86 g:c401cbf9 | Lowercase ULIDs by default | Laravel invariant | adopt | Both write lowercase ULIDs | `dc50b42` |
| L-11 | r:921c213d g:b8c32fdd | Expose whether a connection is inside a transaction | Laravel invariant | adapt | `inTransaction(ctx)` | `e87aba5` |
| L-12 | r:7e04f289 | Lowercase emails in social login and password reset examples | Laravel invariant | adapt | Starter auth inputs lowercase the email | starter `d11941e` |
| L-13 | r:54c44ad0 g:e4f7248f | find_by_email for password reset lookups | already covered | drop | Starter queries `users.email` directly; no UserProvider abstraction | none |
| L-14 | r:2983be09 g:2d93958c | Trust every routed host on Laravel Cloud in TrustHosts | not applicable | drop | Invariant, but TS has no TrustHosts or Laravel Cloud flag | none |
| L-15 | r:6a69cf1c g:b3c6e6af | Name the job in a timeout's error | Laravel invariant | drop | TS has no per-job timeout (B-11) | none |
| L-16 | r:8a0bc1b1 | activate_with turns on a bool flag by name | already covered | drop | `activate(feature, scope, value = true)` | none |
| L-17 | g:5c298a9a | Path beneath a file is missing on local disks | already covered | drop | Go-specific; the local disk catches errors and returns null/false | none |
| L-18 | r:dc344a41 | Round Decimal halves away from zero | not applicable | drop | Invariant, but TS `Decimal` has no `round()`; use half away from zero if one is added | none |
| L-19 | r:3c19393f g:d5e45466 | Decimal search fields filterable and sortable as numbers | not applicable | drop | Invariant, but TS search has no typed filterable fields | none |
| L-20 | r:036f0ce9 r:73d09056 g:a544b78e | JSON path NULL handling (MySQL read, write into NULL) | not applicable | drop | Invariant, but no JSON-path query builder (Drizzle) | none |
| L-21 | r:f2955072 g:4d43c4d8 | Require lookup criteria in update_or_create and first_or_create | not applicable | drop | Invariant, but no such ORM helpers | none |
| L-22 | r:42e8a69d g:3eb64759 | timestamp_tz, timestamps_tz, soft_deletes_tz columns | not applicable | drop | Invariant, but raw-SQL migrations; the pg helpers are already tz | none |
| L-23 | r:7905307e r:5b215fcf r:c0f8ba33 g:5ba23acc | Ping idle pooled DB and Redis connections after suspension | not applicable | drop | Language-specific; pooling is delegated to the drivers | none |
| L-24 | r:2268a38d | Roll back dropped transaction on pinned PG test connection | not applicable | drop | Language-specific | none |
| L-25 | r:e373f922 | Compact request input; lazy JSON parse | not applicable | drop | Rust memory layout | none |
| L-26 | r:463d7c7c | Accept brackets in a URL's query | Laravel invariant | adopt | Part of the `rules.url` rewrite in the fixtures work; the Rust fixture cases pass | `fe79760` (fixtures merge) |
| L-27 | g:ec116631 | Read transformed string values in text validation rules | already covered | drop | Go-specific; Zod refinements see the piped value; regression test added | `fe79760` |
| L-28 | g:1b753c80 | Read a nested slice item's bound value in validation | already covered | drop | Go-specific; Zod traversal gives refinements the parsed item; test added | `fe79760` |
| L-29 | r:665805b4 | Project and walk map and set values at most once | language-specific | drop | serde projection | none |
| L-30 | r:a653ba82 | assert_redirect_back_without_errors checks every form | not applicable | drop | Language-specific; no named error bags | none |
| L-31 | r:0c56f955 | Log sent files with their status instead of 499 | not applicable | drop | Language-specific | none |
| L-32 | r:fd92a5b7 | Name spans for Sentry's tracing layer | not applicable | drop | Language-specific | none |
| L-33 | g:c766de8c | Sentry guide for sentry-go v0.50 | not applicable | drop | Language-specific | none |
| L-34 | r:c5f3f187 r:3c792ca1 r:499afc0d r:f6c42fb8 r:cfe00530 r:f94dae98 r:d995e69f | TLS via aws-lc-rs; sslrootcert=system; pg_dump root cert; duplicate deps; CI preflight; prune-batches test; r# in values! | not applicable | drop | Rust tooling, drivers and CI | none |
| L-35 | r:d537fd5b | sync leaves join rows alone when values set no column | not applicable | drop | Invariant, but no ORM relations | none |
| L-36 | r:ad471788 | sessions.user_id unsigned | not applicable | drop | Language-specific; no unsigned in SQLite or PG | none |
| L-37 | r:62508d22 g:16d08535 | Docs: new apps create the sessions table in its own migration | Laravel invariant | adapt | Done in the starter, see S-01 | starter `41e0938` |
| L-38 | r:70f55f53 r:14faafe8 r:12e440ee r:58c14f1f r:a60360c4 | Rust doc fixes | not applicable | drop | Language-specific | none |
| L-39 | r:999e197b | Write escaped template values straight to output | not applicable | drop | Language-specific | none |
| L-40 | g:41d6577b g:a7a36dad g:b7208af9 g:da3bcd88 g:8adc49a2 | Go ORM, query, pool, inertia-nil and Content-Length internals | not applicable | drop | Language-specific | none |

Validation fixtures (not an upstream commit; merge `fe79760` of `1043d4a`, `2407e71`): imports the upstream fixture files (27 JSON, 1 coverage manifest) and the ratchet. Importing fixed existing TS gaps: `requiredString` messages, `url` strictness and the trailing dot (rust `696ce0e3`, which predates the range), `isoDate` and `rfc3339` years 0 to 99, decimal whitespace, `same`/`different`/`confirmed` deep equality, `rules.uuid` versions. Counts went 624 (raw import) to 699 (baseline of the merge) to 726 after V-1..V-3.

### Harness findings fixed this run

From the differential HTTP harness (`5190586`, `20b286d`, `8f785e3`, merged in `68a04e9`), not from upstream commits:

| id | finding | decision | TS change |
| --- | --- | --- | --- |
| H-01 | `securityHeadersMiddleware()` skipped Inertia pages, redirects and kernel answers (404, 405, CSRF 403) | adapt | `cdbc148`. Introduced B-02 |
| H-02 | HMAC signature compared on decoded bytes, so a non-canonical encoding verified | adapt | `f838193` (`hmacVerify` accepts the canonical encoding only) |
| H-03 | `OPTIONS` on an existing path answered 405; Rust and Go answer 200 with `Allow` | adapt | `6ea4d0f` |
| H-04 | Session cookie had no `Max-Age`; Rust and Go use `SESSION_LIFETIME` minutes | adapt | `89dd17a` (`SESSION_LIFETIME`, `SESSION_EXPIRE_ON_CLOSE`, renewed on matched web routes) |

Allowlist changes of this run (`5721291`): removed `ts-web-responses-lack-security-headers`, `ts-session-cookie-has-no-max-age`, `ts-options-is-405`; reclassified `ts-session-cookie-only-when-a-handler-uses-the-session` to `ts-session-cookie-not-sent-on-every-web-answer`, `ts-api-security-headers` split from the new policy override `ts-referrer-policy-on-every-answer`; added the gap `ts-405-served-as-octet-stream` (B-02).

### Starter

| id | upstream | subject | category | decision | reason | TS change |
| --- | --- | --- | --- | --- | --- | --- |
| S-01 | rs:9d98610 gs:c1de98e | Sessions table in its own migration | Laravel invariant | adapt | Split the single starter migration into 8 ordered migrations | `41e0938` |
| S-02 | rs:4e944c2 | Inject handler argument form in writing skill | language-specific | drop | Rust handler syntax | none |
| S-03 | rs:9579a9d | Schedule registration guidance | language-specific | drop | The TS skill has no registration list | none |
| S-04 | rs:b81bfbd gs:3aaabb1 | Sometimes null-clear guidance | Laravel invariant | adapt | `sometimes()` needs the same null-clear guidance | `f5bf2d5` |
| S-05 | rs:8a456e3 | Redundant import in PostPolicy example | language-specific | drop | Rust example | none |
| S-06 | rs:04ba12e | Unused Post import in testing skill | not applicable | drop | Rust example | none |
| S-07 | rs:91bebb5 | app.job needs app in testing skill | language-specific | drop | Rust test API | none |
| S-08 | rs:6d90635 | migrations macro compiles migrations | language-specific | drop | Rust macro | none |
| S-09 | rs:d4865d7 gs:6ca5b5a | Point skill doc references at installed docs | Laravel invariant | adapt | Testing and inertia skills point at the installed docs | `1505a11` |
| S-10 | rs:e9a52eb | Transaction and Connection in database skill | language-specific | drop | Rust types | none |
| S-11 | rs:cba33f1 | Action example path | language-specific | drop | Rust path | none |
| S-12 | rs:243c839 gs:a8bfe7e | Bundle runtime deps for production Inertia SSR | Laravel invariant | drop | The TS starter has no SSR build to apply it to | none |
| S-13 | rs:83f14e7 | wip (removes vite.config comments) | not applicable | drop | Comment-only change | none |
| S-14 | gs:0d2c4df | How Inertia forms get validation errors (frontend skill) | Laravel invariant | adapt | Frontend skill documents it | `e4a14a0` |
| S-15 | gs:0371601 gs:31f90a8 | Database skill post columns; examples run against Post | language-specific | drop | TS skills have no examples | none |
| S-16 | gs:faf9ba7 | Queue tables migration guidance | already covered | drop | Invariant; the TS `create_jobs_table` migration already creates the queue tables, and the TS skills have no migration guidance to correct | none |
| S-17 | gs:e71d718 | Assert User implements auth.Authenticatable | language-specific | drop | Structural typing | none |
| S-18 | gs:b112e2d | Keep the welcome page title from the server | already covered | drop | The TS Welcome page has no `Head` (rust still sets one) | none |

L-12 also lives in the starter (`d11941e`).
