# Validation & Typed Input

Never parse `request.json()`, `request.formData()`, or `url.searchParams` directly in handlers (`LTS003`).

- **Body validation (`defineInput`):** Requires an explicit `authorize` policy (`"anyone"`, `"authenticated"`, or `(ctx, target) => Access`) at the TypeScript type level (`LTS005`). Trims strings and converts `""` to `null` automatically (skipping `password`, `password_confirmation`, `current_password` at any depth). Blank means what `String.prototype.trim()` strips (ECMAScript whitespace and line terminators; not NUL, not U+0085), in `requiredString`, in the rule helpers and here. That is a deliberate difference from Laravel's PHP `trim()` set (which also strips NUL and does not strip NBSP or the Unicode spaces) and from Go's Unicode White_Space (U+0085 is blank there, U+FEFF is not); see `POLICY-OVERRIDES.md`.
  - The JSON body may be an object, a list or a single string: each string is identified by its dot path (`profile.bio`, `tags.0`, and `0.sku` for the `sku` of the first item of a list body; a single string body is path `0`).
  - `exceptTrim: ["profile.bio", "*.sku"]` leaves those paths exactly as submitted (not trimmed, `""` stays `""`). An entry matches the whole path, and `*` matches any characters including dots (as in Laravel's `Str::is`): `*.sku` matches `0.sku` and `a.b.sku` but not `0.note` or a top-level `sku`; `a*b*c` does not match `ac`. A bare name such as `bio` only matches the top-level field `bio`.
- **Query validation (`defineQuery`):** Strictly separated from body input and uses lenient defaults on invalid query values.
- **Tri-state `PATCH` (`sometimes`):** `sometimes(schema)` returns `{ kind: "missing" } | { kind: "null" } | { kind: "value", value: T }`.
- **Laravel Rule Helpers (`rules`):** `rules.requiredString({ min, max })` (Unicode codepoint length), `rules.isoDate()`, `rules.rfc3339()`, `rules.decimal(scale)`, `rules.inList()`, `rules.notInList()`, `rules.distinct()`, `rules.confirmed()`, `rules.email()`, `rules.url()`, `rules.uuid()`.
  - `rules.requiredString` reports `The :attribute field is required.` for a missing, `null`, blank or empty value, and `must be a string` for any other non-string.
  - `rules.uuid(field, { version })` restricts to one RFC 9562 version (1-8); version `0` accepts only the nil UUID.
  - `rules.url()` needs an explicit `scheme://host`, rejects whitespace, control characters, backslashes and characters Laravel does not allow in the path, query or fragment (brackets are allowed only in the query), and accepts one trailing host dot.
  - `rules.decimal()` rejects whitespace-padded strings; `rules.same()`, `rules.different()` and `rules.confirmed()` compare lists and objects by value (object key order is ignored), skip blank values, and treat a `null` value as equal to a missing field in `same` and `confirmed`.
- **Monetary values:** Always use `Decimal`, never floating-point `number` (`LTS006`).
