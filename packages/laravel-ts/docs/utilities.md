# Utilities & Child Process Runner

## `Str`, `Num` (`NumberUtils`), and `Lottery`
- `Str`: `slug`, `camel`, `snake`, `kebab`, `studly`, `title`, `squish`, `limit`, `words`, `mask`, `uuid`, `ulid(ctx.clock)` (lowercase, like Laravel's `HasUlids`: `01kdvdna3v...`), `random`, `plural`, `singular`.
- `Num` / `NumberUtils`: `format`, `currency`, `percentage`, `fileSize`, `abbreviate`, `clamp`, `ordinal`, `forHumans`, `pairs`.
- `Lottery`: instance-scoped probability helper (`Lottery.odds(1, 100).winner(...).loser(...).choose()`) plus `Lottery.alwaysWin()`, `Lottery.alwaysLose()`, and `Lottery.sequence([...])` for deterministic testing with zero global RNG mutation.

## Child Processes (`ctx.process`)
- Powered by `BunProcessRunner` (`Bun.spawn`) on Bun and safely tested with `app.fakeProcess()` (`stub`, `preventStrayProcesses`, `assertRan`, `assertNotRan`, `assertNothingRan`).
