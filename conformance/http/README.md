# HTTP conformance

Replays the same JSON request scripts against Laravel for Rust, Laravel for Go and the Laravel for TypeScript starter, normalises what comes back, and diffs status, headers, body, cookies and session behaviour. It is not part of `bun test`.

## Prerequisites

- `bun`, `cargo` and `go` on `PATH`.
- Docker (or OrbStack, which the harness starts when the daemon is down). The harness runs Postgres as the container `laravel-ts-diff-pg` on 127.0.0.1:15432, one database per upstream app.
- Clones of the upstream repositories in `~/.cache/laravel-ts-upstream/`: `rust-framework`, `go-framework`, `rust` (the starter) and `go` (the starter). They are only read. Builds go in `~/.cache/laravel-ts-upstream/build/`, keyed by SHA.
- A checkout of the laravel-ts starter. The harness links it to this framework checkout with the starter's `scripts/use-local-framework.ts`, then puts `package.json` back. See [Which framework is tested](#which-framework-is-tested).
- Ports 18101 (Rust), 18102 (Go), 18103 (TS) and 15432 (Postgres) free.

## Run

```sh
bun run conformance:http -- --ts-app /path/to/laravel-ts-starter
```

Exit codes: 0 when every difference is in `expected-differences.json`; 1 when there is an unexpected difference or a request failed; 2 when the harness itself failed or did not stop everything it started.

Upstream commits default to each clone's `HEAD`. Pin them with `--rust-framework-sha`, `--go-framework-sha`, `--rust-sha`, `--go-sha`, or `--upstream-file <json or UPSTREAM.md>`. Other flags are in `bun run conformance:http -- --help`; the useful ones are `--only <script>`, `--rebuild`, `--strict-unused` and `--from-traces` (diff the traces on disk without running anything, for editing the allowlist).

## Which framework is tested

The laravel-ts framework under test is the checkout the harness runs from: `bun run conformance:http` links the starter (`--ts-app`) to the framework checkout that contains `conformance/http/`, and the white-box CSRF and signing helpers (`src/engine.ts`, `src/signers.ts`) are imported from the same checkout's `packages/`. To test another framework version, run the harness from a checkout of it (merge or cherry-pick `conformance/http/` and the root `package.json` scripts into that branch, or run it from a worktree of that branch). Use any starter checkout with `--ts-app`; its `package.json` is restored when the run ends. Pass `--no-link` only when the starter is already linked to the same checkout.

The upstream apps are pinned the other way: by SHA, with `--rust-framework-sha`, `--go-framework-sha`, `--rust-sha`, `--go-sha` or `--upstream-file`.

## Conformance overlay

The three starters share only `GET /`, `GET /up`, `POST /broadcasting/auth` and each app's 404 and 405. Validation failures, redirects after PUT/PATCH/DELETE, the external Inertia redirect and a signed URL route need routes they do not have in common, so the harness adds a small set of `/_conformance/*` routes to each app. They are written once per framework, with that framework's own validation, redirect, Inertia, view and signed-URL APIs, and they do the same thing:

| Route | What it does |
| --- | --- |
| `POST /_conformance/validate` | Validates `name` (required, at most 5 characters), `email` (required, a valid address) and `age` (required, an integer from 18 to 99), then redirects to `/_conformance/state`. Web group, so CSRF applies. |
| `GET /_conformance/state` | A view that shows the flashed errors and old input of the three fields as `<p data-probe="name-error">…</p>`. The normaliser compares each `data-probe` element on its own, so a wording difference in one error does not hide inside the page text. |
| `GET /_conformance/form` | An Inertia page (`Conformance/Form`) without props: `errors` reaches it from the session. |
| `POST`, `PUT`, `PATCH`, `DELETE /_conformance/thing` | Redirect to `/_conformance/state`. |
| `GET /_conformance/away` | The framework's external Inertia redirect (409 + `X-Inertia-Location` for Inertia, 302 otherwise) to `https://example.com/away`. |
| `GET /_conformance/signed` | Answers `{"signed":true}` behind the framework's signature middleware. |
| `GET /_conformance/sign/{permanent,temporary,expired}` | Returns `{"url": …}`: a link the app signs itself with its `APP_KEY`, with no expiry, one hour ahead, or one hour ago. |

Where a framework lacks an API a route needs, the overlay does not build it by hand. The route uses the nearest API the framework has and the difference is recorded in `expected-differences.json`: TS has no external Inertia redirect (so `/_conformance/away` is a plain `redirect.to`) and no old input (so the TS state page lists errors only).

Each overlay lives in `overlays/<rust|go|ts>/`:

- `files/` is laid over the app: `src/routes/conformance.rs` and `resources/views/conformance/state.html` for Rust, `routes/conformance.go` and `resources/views/conformance/state.html` for Go, `src/routes/conformance.ts` for TS.
- `patches.json` lists the text edits that register the routes: `{ "file", "find", "replace" }`. A patch must match exactly once. When an upstream starter changes the lines a patch hooks into, the run stops and names the patch to update; it never runs without the routes.

Overlays are applied to copies only. Rust and Go: the build directory under `~/.cache/laravel-ts-upstream/build/{rust,go}/` (the clones are never written), and the `files/` again over each app's per-run directory, because the Rust app reads its views from disk at run time. The build is cached by starter SHA, framework SHA and a hash of the overlay; changing an overlay on an existing build directory restores the starter's files and recompiles only the app crate. TS: `~/.cache/laravel-ts-upstream/build/run/ts/` is a fresh copy of the starter checkout made for each run (tracked files and untracked files that are not git-ignored, no `.env`), with `node_modules` linked to the checkout's, so that the overlay and the app load the same framework packages. The starter checkout's tracked files are never written, apart from the temporary `package.json` link that is undone when the run ends.

To change a route, edit all three overlays so that they keep doing the same thing, add steps to the script, and run twice. When TS gains an API an overlay does without (an external Inertia redirect, old input), switch the TS overlay to it and delete the allowlist entries that stop occurring.

A run killed with SIGKILL cannot clean up. The next run names the processes still holding the ports; stop them and remove the container (`docker rm -f laravel-ts-diff-pg`). The starter's `package.json` is restored automatically.

## Scripts

| Script | Covers |
| --- | --- |
| `routing` | Route matching: 404s, 405 with `Allow`, HEAD reaching the GET route, static routes beating catch-alls, trailing slashes, case, encoding, the api prefix. |
| `session-cookies` | Which responses start a session, which cookies are set with what attributes, whether the session id and token stay the same, what a damaged cookie does. |
| `csrf` | CSRF tokens on `POST /broadcasting/auth`: missing, wrong, cross-session, and every place a token may be sent. |
| `broadcast-auth-input` | A request that passes CSRF on `POST /broadcasting/auth`: malformed bodies, missing fields, unauthenticated access, per request style. Status codes and error shapes only; validation messages and old input are in `validation`. |
| `inertia-protocol` | Page objects, asset version mismatch, partial reloads on `GET /`. |
| `signed-urls` | Signed URLs on the signed route each starter ships with. |
| `validation` | Overlay. JSON request: 422 with `message` and `errors`. Classic form post: redirect back, errors and old input in the session, read on the next page, flash lifetime, redirect back without a usable Referer. Inertia request: redirect back, errors in the props of the next visit. CSRF before validation. |
| `redirects` | Overlay. 302 against 303 for POST, PUT, PATCH and DELETE with HTML, JSON and Inertia clients; the external redirect for Inertia (409 + `X-Inertia-Location`) and for other clients. |
| `signed-shared` | Overlay. One signed route in all three apps: unsigned, links the app signs itself (permanent, temporary, expired), and links the harness signs (valid, expired, tampered signature, added query, dropped `expires`). |

## Add a script

Create `scripts/<name>.json`:

```json
{
  "description": "What this script covers.",
  "steps": [
    {
      "id": "visit-home",
      "request": { "method": "GET", "path": "/", "headers": { "accept": "text/html" } },
      "extract": { "csrfHeader": { "from": "csrf", "as": "header" } }
    },
    {
      "id": "post-with-token",
      "request": { "method": "POST", "path": "/broadcasting/auth", "headers": { "x-xsrf-token": "{{csrfHeader}}" } }
    }
  ]
}
```

Step fields are documented in `src/types.ts`. The ones used most:

- `request`: `method`, `path`, `headers`, `cookies`, `body` (`json`, `form` or `raw`), `jar` (named cookie jar, default `default`), `noJar`, `sign` (sign the URL the way each app does, then optionally tamper with it).
- `perApp`: overrides for a route that has a different path in one app.
- `extract`: keep a value for later steps as `{{name}}`, from a `cookie`, `header`, `json` path, `inertia` page path, `html` regex, or the session's `csrf` token.
- `apps`: run the step on some apps only. `compare: false`: keep the trace but do not diff it.

Steps must be deterministic. Everything time-, random- or origin-dependent is masked by `src/normalize.ts`; add a mask there if a new script exposes another one. Run the harness twice and check that the second report says `traces are identical`.

Routes all three starters share (`GET /`, `GET /up`, `POST /broadcasting/auth`, each app's 404 and 405) and the overlay routes can be compared. Scripts that need a route one app lacks use `apps` or `perApp`. Two more things help with overlay routes:

- A request path may be an absolute URL on the app under test (for example an extracted signed URL); the origin is dropped before the request is sent, so apps that return absolute and relative links are requested the same way.
- A page that wraps values in `data-probe="name"` elements is compared value by value (`response.body.probes.name`) instead of as one block of text.

## Read the report

- **Upstream**: the four SHAs and where each came from, and whether each build came from the cache.
- **Scripts**: steps per script and expected and unexpected differences.
- **Unexpected differences**: step, path inside the response, and the value per app. The partition `go,rust|ts` means Rust and Go agree and TS differs. If an allowlist entry covers the path but not these values, the report says so.
- **Expected differences**: counts per `expected-differences.json` entry, grouped by classification:
  - `rust-go-divergence`: the two upstream apps disagree.
  - `ts-policy-override`: TS differs on purpose, with the evidence in the entry's `reason`.
  - `ts-gap`: TS differs and nothing records that as deliberate.
- **Allowlist entries that no longer occur**: delete them, or the gap they describe has closed.
- **Trace changes**: how this run's normalised traces differ from the ones committed in `traces/`. Commit the trace changes with the change that caused them.

To accept a new difference, add an entry to `expected-differences.json` with a `classification` and a `reason`. Match it as narrowly as you can (`script`, `step`, `partition`, and `values` for "TS lacks X").
