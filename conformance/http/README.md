# HTTP conformance

Replays the same JSON request scripts against Laravel for Rust, Laravel for Go and the Laravel for TypeScript starter, normalises what comes back, and diffs status, headers, body, cookies and session behaviour. It is not part of `bun test`.

## Prerequisites

- `bun`, `cargo` and `go` on `PATH`.
- Docker (or OrbStack, which the harness starts when the daemon is down). The harness runs Postgres as the container `laravel-ts-diff-pg` on 127.0.0.1:15432, one database per upstream app.
- Clones of the upstream repositories in `~/.cache/laravel-ts-upstream/`: `rust-framework`, `go-framework`, `rust` (the starter) and `go` (the starter). They are only read. Builds go in `~/.cache/laravel-ts-upstream/build/`, keyed by SHA.
- A checkout of the laravel-ts starter. The harness links it to this framework checkout with the starter's `scripts/use-local-framework.ts`, then puts `package.json` back.
- Ports 18101 (Rust), 18102 (Go), 18103 (TS) and 15432 (Postgres) free.

## Run

```sh
bun run conformance:http -- --ts-app /path/to/laravel-ts-starter
```

Exit codes: 0 when every difference is in `expected-differences.json`; 1 when there is an unexpected difference or a request failed; 2 when the harness itself failed or did not stop everything it started.

Upstream commits default to each clone's `HEAD`. Pin them with `--rust-framework-sha`, `--go-framework-sha`, `--rust-sha`, `--go-sha`, or `--upstream-file <json or UPSTREAM.md>`. Other flags are in `bun run conformance:http -- --help`; the useful ones are `--only <script>`, `--rebuild`, `--strict-unused` and `--from-traces` (diff the traces on disk without running anything, for editing the allowlist).

A run killed with SIGKILL cannot clean up. The next run names the processes still holding the ports; stop them and remove the container (`docker rm -f laravel-ts-diff-pg`). The starter's `package.json` is restored automatically.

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

Only routes all three starters share can be compared: `GET /`, `GET /up`, `POST /broadcasting/auth`, and each app's 404 and 405. Scripts that need a route one app lacks use `apps` or `perApp`.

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
