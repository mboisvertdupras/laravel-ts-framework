# Laravel TS Validation Conformance Coverage & Policy Differences

Modeled directly on `laravel/rust-framework/tests/fixtures/validation-coverage.md` and [CONFORMANCE.md](/Users/marc/Projects/laravel-porting-kit/CONFORMANCE.md).

## 1. Covered Behavioral Categories

`packages/core/tests/validation-conformance.test.ts` verifies complete error-map assertions (field paths + messages, not just booleans) across **80+ JSON fixture cases** (`validation-cases.json`) and default message templates (`validation-default-messages.json`), covering:

1. **Required & Empty Boundaries:** missing key, `null`, whitespace-only (`" \t\n\r"`), empty array, `0`, `false`, `"0"`.
2. **Unicode Codepoint Length:** ASCII and multi-byte Unicode (`éé`, emoji `🎉🎉`) counted by Unicode scalar values (`unicodeLength`), matching Laravel's `mb_strlen` rather than UTF-16 `.length`.
3. **Nullable & Tri-State `sometimes()`:** distinguishing omitted keys (`missing`), explicit `null` (`null`), and present values (`value`), plus rejecting `null` on non-nullable `sometimes()` fields.
4. **Input Normalization (`trimAndConvertEmptyToNull`):** trimming strings, converting `""` / whitespace to `null`, recursing into nested objects/arrays, and skipping secret fields (`password`, `password_confirmation`, `current_password`).
5. **Nested Paths & Arrays:** dotted error paths (`items.0.title`, `author.email`) matching Laravel's structured error map.
6. **Dates & Datetimes:** strict ISO calendar dates (`YYYY-MM-DD`, including leap-year `2024-02-29` valid vs. `2026-02-29` invalid) and strict RFC 3339 timestamps with explicit timezone offsets.
7. **Exact Decimals (`Decimal`):** fixed-scale decimal validation rejecting IEEE-754 floats, scientific notation, and excess fractional digits.
8. **Membership, Uniqueness & Formats:** `inList`, `notInList`, `distinct` (canonical JSON equality ignoring object key order), `email`, `url`, `uuid`, and `confirmed` (`password_confirmation`).
9. **Numeric Comparisons:** `gt`, `gte`, `lt`, `lte`, `same`, `different` across typed numeric fields.

---

## 2. Explicit Policy Differences from Laravel Classic (PHP)

| Area | Laravel Classic (PHP) | Laravel TS (Standard Schema + Zod v4) Policy |
| :--- | :--- | :--- |
| **Rule syntax** | Untyped pipe-delimited strings (`"required\|string\|max:255"`) | Composable Standard Schema / Zod v4 schemas + `rules.*` helpers inside `defineInput` |
| **Type rules (`string`, `integer`, `boolean`)** | Runtime coercion on untyped associative arrays | Enforced statically by TypeScript + Zod v4 field types (no silent `"123"` → `123` on JSON bodies; explicit `z.coerce` in `defineQuery` only) |
| **Overloaded `min` / `max`** | Branches on string length, number magnitude, array count, or file size | Explicit separate bounds: `rules.requiredString({ max })` (codepoints), `z.number().max()`, `z.array().max()` |
| **Dates & Datetimes** | Loose PHP `strtotime` | Strict ISO calendar dates (`YYYY-MM-DD`) and RFC 3339 timestamps with explicit offsets (`rules.isoDate()`, `rules.rfc3339()`) |
| **Equality in `distinct`** | Loose PHP `==` | Strict typed JSON equality ignoring object key order (`canonicalJson`) |
| **Output selection** | Returns filtered associative array | Returns strongly typed DTO (`StandardSchemaV1.InferOutput<TSchema>`) directly |
