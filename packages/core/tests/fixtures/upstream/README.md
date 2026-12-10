# Upstream validation fixtures

Behaviour fixtures from Laravel's official [Rust](https://github.com/laravel/rust-framework) and
[Go](https://github.com/laravel/go-framework) frameworks, copied byte for byte. Do not edit `rust/` or `go/`.

| File | Purpose |
| --- | --- |
| `SOURCE.json` | Repo, SHA, upstream path and checksum of every copied file. |
| `rust/`, `go/` | The verbatim fixtures (`validation*.json`, `validation-coverage.md`; `validation/rule/testdata/*.json`). |
| `baseline.json` | Counts of the last sync: total, distinct, passing, overrides, unmappable, gaps, per family and per file. |
| `known-gaps.json` | Cases laravel-ts should pass but does not yet, grouped by rule, with a recommendation each. |
| `policy-overrides.json`, `POLICY-OVERRIDES.md` | Intentional differences and cases with no laravel-ts concept. |

The test is `packages/core/tests/upstream-validation.test.ts`; the adapter that maps fixtures onto `rules.*`
is `packages/core/tests/support/upstream-adapter.ts`, and the grouping logic is `upstream-classification.ts`.

## Weekly sync

```sh
bun run sync:upstream-fixtures --rust-sha <sha> --go-sha <sha>   # re-copy from ~/.cache/laravel-ts-upstream
bun run conformance:validation                                  # counts; exits 1 if passing < baseline
bun test packages/core/tests/upstream-validation.test.ts        # fails on new, unlisted failures
bun run conformance:validation --write                          # regenerate baseline, gaps, overrides
```

New upstream cases that fail stop `--write` until they are classified in `upstream-classification.ts`.
When a gap is fixed, the test fails until `--write` removes it from `known-gaps.json`; the passing count can
only go up.
