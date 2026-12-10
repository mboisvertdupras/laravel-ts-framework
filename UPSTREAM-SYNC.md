# Weekly upstream sync: brief for unattended runs

laravel-ts is a TypeScript port of Laravel's official Rust and Go frameworks. Two repos stay at parity with the upstreams, judged by behaviour, not API names:

- `laravel-ts-framework` publishes `laravel-ts` and `@laravel-ts/*`.
- `laravel-ts` is the starter app.
- Upstreams: `laravel/rust-framework`, `laravel/go-framework` (frameworks), `laravel/rust`, `laravel/go` (starters).

You run with no memory of earlier runs and no one to answer questions. Everything you need is in this file and in [UPSTREAM.md](UPSTREAM.md), which holds the last-synced SHAs, the ledger of earlier runs, open deferred decisions and the backlog. Decide what you can; defer only what needs the user.

## Setup

| What | Where |
| --- | --- |
| Framework | `~/Projects/laravel-ts-framework` (base branch: origin default branch, read with `gh repo view --json defaultBranchRef --jq .defaultBranchRef.name`; `main` as of run 1) |
| Starter | `~/Projects/laravel-ts` (base branch: origin default branch, read the same way; `0.x` as of run 1) |
| Porting kit | `~/Projects/laravel-porting-kit` (local git repo, no remote, default branch `main`) |
| Upstream clones | `~/.cache/laravel-ts-upstream/{rust-framework,go-framework,rust,go}`; builds in `~/.cache/laravel-ts-upstream/build/` |

- Tools: `git`, `gh`, `bun`. The HTTP harness also needs `cargo`, `go` and Docker or OrbStack.
- Work in git worktrees that are siblings of the repos, never in the user's checkouts: `git -C ~/Projects/laravel-ts-framework worktree add ../laravel-ts-framework-sync -B upstream-sync origin/<base>`, likewise `../laravel-ts-sync`. Run `git worktree list` first and reuse a worktree that already has `upstream-sync`. Do not switch the user's checkouts.
- The starter's dependencies are not on npm. To build or test it against the framework branch run `bun run scripts/use-local-framework.ts <framework worktree>` and `bun install`, then afterwards `bun run scripts/use-local-framework.ts --restore <version in package.json>` (default `0.3.0`) and delete the untracked `bun.lock`. `git status` must show only your commits.

## Procedure

1. **Keep state in the repo.** Last-synced SHAs are the first table of UPSTREAM.md. Fetch upstream into `~/.cache/laravel-ts-upstream`: clone `https://github.com/laravel/<repo>` if missing; otherwise `git fetch` and fast-forward the clone to `origin/0.x` (`git -C <clone> merge --ff-only origin/0.x`). The new head of each repo is `git -C <clone> rev-parse origin/0.x`. Never edit files in a clone.

2. **Skip when there is nothing to do.** If no upstream repo has commits after its last-synced SHA (`git -C <clone> rev-list --count <sha>..origin/0.x`) and no deferred item is open in UPSTREAM.md, report "no changes" and stop. The backlog alone does not trigger a run. When a run happens anyway, it may close backlog items: at most a few, security first, and each must be a small change with tests.

3. **Do not overlap.** The branch is `upstream-sync` in all three repos. In each repo with a remote, run `gh pr list --head upstream-sync --state open`:
   - an open PR: check out that branch, add commits to it and update the PR description; do not open a new PR;
   - the previous PR merged or closed: delete a stale local `upstream-sync`, start a fresh one from `origin/<base>`.

   The porting kit has no remote; its `upstream-sync` branch is reused while it is unmerged into `main`.

4. **Work from raw upstream history.** Use commit diffs, tests, fixtures and `docs/`, not changelogs. `git log --format=%h <last-synced>..origin/0.x` per upstream. Pair Rust and Go commits that do the same thing, then append a `## Run N: <old>..<new>` section to the ledger in UPSTREAM.md (same tables as the earlier runs; every commit of every range appears in exactly one row).
   - Category: `Laravel invariant` (Rust and Go agree), `language-specific` (they diverge, or it is tied to a language), `already covered` (TS already behaves that way), `not applicable` (TS has no counterpart). `already covered` and `not applicable` take precedence over the other two.
   - Decision: `adopt`, `adapt`, `drop`, `defer`, each with a reason. `already covered` and `not applicable` rows are always `drop`.
   - Laravel-invariant changes are adopted or adapted, not deferred. Defer only what genuinely needs the user, such as Rust and Go disagreeing with neither more TS-native. A deferred item lists the options and a recommendation in the `## Deferred decisions` table; the run continues with everything else.
   - The user's answer arrives as a PR comment (`gh pr view <n> --comments`) or an edit of UPSTREAM.md. Apply it and move the row to the closed table with their words quoted.

5. **Verify against upstream evidence.**
   - Refresh the validation fixtures at the new SHAs: `bun run sync:upstream-fixtures --rust-sha <rust-framework sha> --go-sha <go-framework sha>`. Classify new failing cases in `packages/core/tests/support/upstream-classification.ts` (a case no rule claims stops `--write`).
   - `bun run conformance:validation` prints the counts and exits 1 if passing fell below `baseline.json`; `bun run conformance:validation --write` rewrites `baseline.json`, `known-gaps.json`, `policy-overrides.json` and `POLICY-OVERRIDES.md`. Passing may never go down from one run to the next. Every intentional difference goes in `POLICY-OVERRIDES.md` (generated from the classification file).
   - HTTP harness, from the framework worktree, against the starter sync branch: `bun run conformance:http -- --ts-app <starter worktree>` (it tests each clone's `HEAD`, which is the new `origin/0.x` after step 1; the report's Upstream block must show the new SHAs, otherwise pin them with `--rust-framework-sha`, `--go-framework-sha`, `--rust-sha`, `--go-sha`). Read `conformance/http/README.md` first, including "Which framework is tested". An unexpected difference must be classified in `conformance/http/expected-differences.json` as `rust-go-divergence`, `ts-policy-override` or `ts-gap`, with a reason that names the evidence; delete entries the report says no longer occur; commit the updated traces; summarise the diffs in the PR. Finish when two consecutive runs exit 0 with identical traces. If an overlay patch (`conformance/http/overlays/*/patches.json`) no longer applies because a starter changed, fix the overlay, not the starter. When a new upstream behaviour has no shared route, extend the overlays (all three, so they keep doing the same thing).
   - The harness uses ports 18101 (Rust), 18102 (Go), 18103 (TS) and 15432 (Postgres container `laravel-ts-diff-pg`). Stop what you start; leave OrbStack and the user's other containers alone. After a SIGKILL: `docker rm -f laravel-ts-diff-pg` and stop what still holds the ports.

6. **Prototype rather than guess.** If an experiment can settle a choice, run it and recommend based on what you observed. Defer only what needs the user.

7. **Implement** the adopted and adapted items in the framework and starter, including bundled docs (`packages/laravel-ts/docs`), the `upgrade.md` section for the next version, starter skills (`.agents/skills`) and `AGENTS.md`. One commit per ledger item, named after its id. Then, on every run:
   - update `~/Projects/laravel-porting-kit/INVENTORY.md` (new SHAs at its top, facts refreshed, each count measured the way the file says);
   - update `CONFORMANCE.md` there when fixture counts or suites change, and any line of `ports/ts/ROADMAP.md` or `README.md` that became stale.

8. **Move the SHAs in UPSTREAM.md forward only after verification passes.** Do it last, after the ledger check below.
   - Framework: `bun test`, `bun run typecheck`, `bun run test:node`, `bun run conformance:validation`, `bun run conformance:http`.
   - Starter, linked to the framework sync branch and restored afterwards: `bun test`, `bun run typecheck`, `bun run laravel check`, `bun run build:worker`.
   - If verification cannot pass, do not advance the SHAs for the failing part (leave that row of the table alone) and report why.
   - Also update the verification table and the backlog in UPSTREAM.md.

9. **Output: one PR per repo against `<base>` from `upstream-sync`** (push the branch; `gh pr create --base <base> --head upstream-sync`, or `gh pr edit` for an open one). Description order: deferred decisions at the top, then the run's ledger, the fixture pass count against the previous run, the harness trace differences, then the verification result lines (exact output lines). For the porting kit, which has no remote, report its branch and commits instead. "Leave the PRs open for me to review": never merge. Never cut a version, push a tag or publish to npm in a sync run.

## Ledger completeness check

Run in the framework worktree after writing the ledger and before the SHA table moves (the table still holds the run's base). It lists every commit in each range missing from the run section, and every ledger SHA outside the range:

```sh
RUN=2; C=~/.cache/laravel-ts-upstream; T=${TMPDIR:-/tmp}; bad=0
awk -v n="$RUN" '$0 ~ "^## Run "n":"{f=1;next} /^## /{f=0} f' UPSTREAM.md > $T/run-ledger.md
for pair in r:rust-framework g:go-framework rs:rust gs:go; do
  p=${pair%%:*}; repo=${pair#*:}
  base=$(grep -E "^\| laravel/$repo \|" UPSTREAM.md | grep -oE '[0-9a-f]{40}' | head -1)
  git -C $C/$repo log --format=%h $base..$(git -C $C/$repo rev-parse origin/0.x) > $T/range-$p.txt
  grep -oE "(^|[^a-z])$p:[0-9a-f]{7,8}" $T/run-ledger.md | sed 's/.*://' | sort -u > $T/ledger-$p.txt
  while read -r c; do grep -q "^${c:0:7}" $T/ledger-$p.txt || { echo "MISSING from ledger: $p:$c"; bad=1; }; done < $T/range-$p.txt
  while read -r t; do grep -q "^${t:0:7}" $T/range-$p.txt || { echo "NOT IN RANGE: $p:$t"; bad=1; }; done < $T/ledger-$p.txt
  echo "$repo: $(wc -l < $T/range-$p.txt) commits in range, $(wc -l < $T/ledger-$p.txt) ledger SHAs"
done
[ $bad = 0 ] && echo "ledger complete" || echo "LEDGER INCOMPLETE"
```

Ledger SHAs are written `r:` (rust-framework), `g:` (go-framework), `rs:` (rust), `gs:` (go) plus the short SHA, one prefix per SHA.

## Reference

- **Counting fixtures.** Distinct and passing counts come from `bun run conformance:validation` and `packages/core/tests/fixtures/upstream/baseline.json`; a distinct case is the sha256 of its family and canonical JSON (`packages/core/tests/support/upstream-cases.ts`), default-message templates are counted by rule name. Raw counts per upstream file: the length of the JSON array (`validation-default-messages.json` is an object: its key count), read with `git -C <clone> show <sha>:<path>`; Rust files are `tests/fixtures/validation*.json`, Go files `validation/rule/testdata/*.json`. The Rust coverage manifest quotes its own total, which has been stale; trust the count.
- **Policy-override tables.** Validation: `packages/core/tests/fixtures/upstream/POLICY-OVERRIDES.md` and `policy-overrides.json`, generated from `packages/core/tests/support/upstream-classification.ts`; cases TS should pass but does not: `known-gaps.json`. HTTP: `conformance/http/expected-differences.json`.
- **Harness internals.** `conformance/http/README.md`. `--upstream-file UPSTREAM.md` reads the first table of UPSTREAM.md, so keep that table first, one `laravel/<repo>` row per upstream, and keep other SHAs off those rows.
- **Version.** The next version's section is already at the top of `packages/laravel-ts/docs/upgrade.md` (`## v0.4.0` after run 1); add to it, do not create a release.
