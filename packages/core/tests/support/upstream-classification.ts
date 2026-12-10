/**
 * Classification of every upstream validation case that laravel-ts does not (yet) pass.
 *
 *  - override:   an intentional, TS-native difference (documented in POLICY-OVERRIDES.md);
 *  - gap:        laravel-ts should match but does not yet (known-gaps.json);
 *  - unmappable: the case tests something laravel-ts has no concept of (listed with the overrides).
 *
 * Unmapped cases arrive with a group id from the adapter (`gap/...`, `unmappable/...`).
 * Cases that ran and differed are placed by the ordered predicates in FAILURE_RULES.
 * A failing case that no predicate claims is "unclassified": the sync run stops until
 * someone decides what it is.
 */
import type { ErrorMap, UpstreamCase } from "./upstream-cases";
import type { Outcome } from "./upstream-adapter";

export type CaseClass = "pass" | "override" | "gap" | "unmappable";

export interface GroupInfo {
  readonly kind: "override" | "gap" | "unmappable";
  /** What the upstream frameworks (and the fixture) expect. */
  readonly upstream: string;
  /** What laravel-ts does. */
  readonly laravelTs: string;
  readonly reason: string;
  /** Gaps only: one line on what to do about it. */
  readonly recommendation?: string;
}

export interface Classification {
  readonly class: Exclude<CaseClass, "pass"> | "unclassified";
  readonly group: string;
}

const PRIMARY_KEYS = ["test_value", "value", "contact", "amount", "quantity", "event_date", "event_time"] as const;

function fieldValue(testCase: UpstreamCase): unknown {
  const input = testCase.raw.input as Record<string, unknown> | undefined;
  if (!input || typeof input !== "object") return undefined;
  for (const key of PRIMARY_KEYS) if (key in input) return input[key];
  return undefined;
}

// PHP's trim() set: Laravel treats a string made only of these characters as blank.
const isBlankString = (value: unknown): boolean => typeof value === "string" && /^[ \t\n\r\0\x0B]*$/.test(value);
const isPlainObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);
const isValid = (errors: ErrorMap): boolean => Object.keys(errors).length === 0;

interface FailureRule {
  readonly group: string;
  readonly test: (testCase: UpstreamCase, actual: ErrorMap, expected: ErrorMap) => boolean;
}

const decimalPlaces = (text: string): number => (text.includes(".") ? text.length - text.indexOf(".") - 1 : 0);

const FAILURE_RULES: readonly FailureRule[] = [
  {
    group: "override/blank-string-skipped",
    test: (c, actual, expected) => isValid(expected) && !isValid(actual) && isBlankString(fieldValue(c)),
  },
  {
    group: "override/no-implicit-coercion",
    test: (c) => {
      const value = fieldValue(c);
      const scalar = typeof value === "number" || typeof value === "boolean" || value === null;
      if (c.family === "numeric") return typeof value === "string" || scalar;
      return (c.family === "patterns" || c.family === "catalog") && scalar;
    },
  },
  {
    group: "override/decimal-json-numbers",
    test: (c) => c.family === "decimals" && typeof fieldValue(c) === "number",
  },
  {
    group: "gap/decimals/lexical-forms",
    test: (c) => {
      const value = fieldValue(c);
      return (
        c.family === "decimals" &&
        typeof value === "string" &&
        /^[+-]?(\d+\.?\d*|\.\d+)$/.test(value) &&
        !/^-?\d+(\.\d+)?$/.test(value)
      );
    },
  },
  {
    group: "override/decimal-up-to-scale",
    test: (c, actual, expected) => {
      if (c.family !== "decimals" || c.rule !== "decimal") return false;
      const value = fieldValue(c);
      const scale = (c.raw.args as number[])[0] ?? 0;
      return (
        isValid(actual) &&
        !isValid(expected) &&
        typeof value === "string" &&
        /^-?\d+(\.\d+)?$/.test(value) &&
        decimalPlaces(value) < scale
      );
    },
  },
  {
    group: "override/lists-are-arrays",
    test: (c) => c.family === "composition" && isPlainObject(fieldValue(c)),
  },
  {
    group: "override/zod-skips-refinements-after-type-failure",
    test: (c) => c.family === "bail",
  },
  {
    group: "override/object-key-order",
    test: (c) =>
      c.family === "catalog" &&
      (c.rule === "same" || c.rule === "different") &&
      isPlainObject(fieldValue(c)) &&
      isPlainObject((c.raw.input as Record<string, unknown>).other),
  },
  {
    group: "override/message-wording",
    test: (c) => c.family === "default-messages",
  },
  { group: "gap/addresses/email-grammar", test: (c) => c.family === "addresses" && c.rule === "email" },
  { group: "gap/addresses/url-default-schemes", test: (c) => c.family === "addresses" && c.rule === "url" },
  {
    group: "gap/datetime/timestamp-range",
    test: (c) => c.family === "datetime" && /^9999-/.test(String((c.raw.input as { event_time?: string }).event_time)),
  },
  { group: "override/blank-set-is-js-trim", test: (c) => c.family === "validation" },
  { group: "gap/patterns/regex-syntax", test: (c) => c.family === "patterns" && c.rule === "regex" },
];

export function classify(testCase: UpstreamCase, outcome: Outcome): Classification | undefined {
  if (outcome.status === "pass") return undefined;
  if (outcome.status === "unmapped") return { class: kindOf(outcome.group), group: outcome.group };
  for (const rule of FAILURE_RULES) {
    if (rule.test(testCase, outcome.actual, outcome.expected)) return { class: kindOf(rule.group), group: rule.group };
  }
  return { class: "unclassified", group: "unclassified" };
}

function kindOf(group: string): "override" | "gap" | "unmappable" {
  return group.split("/")[0] as "override" | "gap" | "unmappable";
}

// ---------------------------------------------------------------------------------------------
// Group documentation
// ---------------------------------------------------------------------------------------------

const EXPLICIT: Record<string, Omit<GroupInfo, "kind">> = {
  // Policy overrides ---------------------------------------------------------------------------
  "override/blank-string-skipped": {
    upstream: "A non-implicit rule skips an empty or whitespace-only string, so `\"\"` is valid for `email`, `url`, `uuid`, dates, bounds and so on.",
    laravelTs: "Schemas validate the value they are given: `\"\"` fails `rules.email()`. `defineInput` converts blank strings to `null` before validation (`trimAndConvertEmptyToNull`), and a nullable or optional schema then skips them.",
    reason: "Blank handling is an input-normalization step, not a property of each rule (docs/validation.md). The conformance test deliberately feeds fixtures straight to `validateWithStandardSchema`, as the Rust and Go tests feed `Rules::validate`, so this difference is visible here and nowhere in a request.",
  },
  "override/no-implicit-coercion": {
    upstream: "Laravel reads JSON scalars as PHP values: `\"5\"` is numeric, `1` and `true` stringify to `\"1\"`, `123` matches a regex, `null` is the empty string in a list.",
    laravelTs: "Types are enforced by Zod and TypeScript; JSON values are never coerced. A numeric string is not a `z.number()`, a number is not a `z.string()`, and `rules.inList` compares strings.",
    reason: "docs: no silent `\"123\"` -> `123` on JSON bodies; coercion is explicit (`z.coerce`) and limited to `defineQuery`.",
  },
  "override/decimal-json-numbers": {
    upstream: "`decimal` and `multiple_of` read JSON numbers (`12.5`) through the decoder's number text.",
    laravelTs: "`rules.decimal(scale)` accepts only strings. JavaScript numbers lose their spelling (`12.50` becomes `12.5`) and floating-point money is forbidden.",
    reason: "LTS006: monetary values are decimal strings parsed into `Decimal`, never `number`.",
  },
  "override/decimal-up-to-scale": {
    upstream: "`decimal:N` requires exactly N decimal places (`\"12\"` and `\"12.5\"` fail `decimal:2`).",
    laravelTs: "`rules.decimal(N)` accepts up to N places and normalizes to exactly N (`\"12.5\"` parses as `12.50`); more than N fails.",
    reason: "Documented wording and behaviour: `decimal: \"... a valid decimal with at most :scale decimal places\"` (validation-default-messages.json).",
  },
  "override/lists-are-arrays": {
    upstream: "A list is a PHP array: a JSON object with numeric keys (`{\"7\":\"a\",\"42\":\"b\"}`) is counted and validated like a list, and sparse keys are preserved in error paths.",
    laravelTs: "A list is a JavaScript array (`z.array`). An object with numeric keys is an object, not a list.",
    reason: "Typed shapes: `z.array(...)` for lists, `z.record(...)` for maps (docs: overloaded min/max replaced by explicit bounds).",
  },
  "override/zod-skips-refinements-after-type-failure": {
    upstream: "Without `bail`, every failing rule of a field reports (type error and `confirmed` mismatch together).",
    laravelTs: "Zod stops a field at its first type error and does not run object-level refinements such as `rules.confirmed` after it. `bail` is a validation-wide option, not a per-field rule position.",
    reason: "Standard Schema / Zod semantics are deliberately kept (docs: composable Zod schemas, `validateWithStandardSchema({ bail })`).",
  },
  "override/object-key-order": {
    upstream: "Classic compares arrays with PHP `===`, where key order matters; the Go variant of this case expects that and Go skips it, the Rust variant expects order-insensitive equality.",
    laravelTs: "Objects are unordered: `{b,a}` equals `{a,b}`, as in the Rust expectation, in `distinct`, and in JSON.",
    reason: "JSON objects have no meaningful key order in JavaScript; matches `rules.distinct` canonical equality.",
  },
  "override/message-wording": {
    upstream: "Laravel's default templates for `date`, `datetime` and `decimal`.",
    laravelTs: "Own wording: `must be a valid ISO date (YYYY-MM-DD)`, `... RFC 3339 timestamp with offset`, `... valid decimal with up to N decimal places`.",
    reason: "Wording is part of the stricter date/decimal policy and is documented in validation-default-messages.json (`iso_date`, `rfc3339`, `decimal`). The behaviour of these rules is compared separately (error keys), so only the wording is excluded.",
  },
  "override/blank-set-is-js-trim": {
    upstream: "Rust (captured from Classic) treats PHP's `trim()` set as blank: space, `\\t`, `\\n`, `\\r`, NUL and VT. NBSP and form feed are not blank. Go treats Unicode White_Space as blank (`strings.TrimSpace`).",
    laravelTs: "Blank means exactly what `String.prototype.trim()` strips: ECMAScript WhiteSpace and LineTerminator (TAB, LF, VT, FF, CR, space, NBSP, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF). `requiredString`, the rule helpers' blank checks and `defineInput`'s trimming use that one set.",
    reason: "User decision V-3: one definition of blank across validation and input trimming, with no hand-maintained character list. Against Rust it differs both ways: NUL is not blank here, while NBSP, form feed and the Unicode spaces (U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF) are. Against Go it differs at two code points only: U+0085 (NEL) is blank in Go and not in ECMAScript, and U+FEFF (BOM) is blank in ECMAScript and not in Go.",
  },
  // Unmappable ---------------------------------------------------------------------------------
  "unmappable/validation/untyped-required": {
    upstream: "`required` on an untyped value: any non-empty value passes (`0`, `false`, `[\"x\"]`, `{\"k\":\"v\"}`).",
    laravelTs: "No untyped required rule. Presence comes from the schema's type: a field is required unless `.optional()`/`.nullish()`; `rules.requiredString` is the typed form.",
    reason: "Type rules are enforced statically by TypeScript and Zod (docs).",
  },
  "unmappable/validation/untyped-max": {
    upstream: "`max:2` on an untyped value (string length, number magnitude or array count by value type).",
    laravelTs: "Explicit separate bounds: `rules.requiredString({ max })`, `z.number().max()`, `z.array().max()`.",
    reason: "Overloaded `min`/`max` is a documented policy difference.",
  },
  "unmappable/bail/untyped-rules": {
    upstream: "Pipe-delimited rule strings mixing untyped rules.",
    laravelTs: "No rule-string syntax; schemas are composed from Zod and `rules.*`.",
    reason: "Documented policy: no pipe-delimited rule strings.",
  },
  "unmappable/bail/sparse-list-keys": {
    upstream: "`tags.*` wildcard rules over a list given as an object with sparse numeric keys.",
    laravelTs: "No wildcard rule paths; list items are validated by `z.array(itemSchema)`, which needs an array.",
    reason: "Typed shapes, no wildcard paths; see override/lists-are-arrays.",
  },
  "unmappable/rules/custom-rule-trait": {
    upstream: "A custom rule object with `implicit()` (runs on missing, blank and null input) whose invocations are recorded and asserted (`calls`).",
    laravelTs: "No implicit-rule or call-recording concept: whether a check sees a missing, blank or null value follows the schema's `.optional()`/`.nullable()` wrapping, and every `rules.*` helper is a plain Zod schema or refinement.",
    reason: "Rust's custom `ValidationRule` trait has no TypeScript counterpart; the closest, `.refine()`/`superRefine`, has fixed execution semantics.",
  },
  "unmappable/rules/sparse-list-keys": {
    upstream: "Rules over a list given as an object with sparse numeric keys.",
    laravelTs: "Lists are arrays.",
    reason: "See override/lists-are-arrays.",
  },
  "unmappable/messages/custom-message-templates": {
    upstream: "Per-rule custom message templates (`value.max`, `tags.*.required`) with `:attribute`, `:max`, `:position`, `:index` placeholders and attribute labels.",
    laravelTs: "Messages are set per schema (`z.string({ error })`, `rules.*(field)`); there is no template engine, rule-keyed message map or wildcard label.",
    reason: "No Laravel-style message bag; Zod's `error` parameter is the customization point.",
  },
  "unmappable/numeric/beyond-float-precision": {
    upstream: "Bounds and values past IEEE-754 precision (`9007199254740993`, `1e308`-scale strings).",
    laravelTs: "JavaScript numbers are doubles; `z.number()` cannot hold the bound.",
    reason: "The Go test skips the same cases (`A bound past float64's precision can't be a Go number`).",
  },
  // Gaps that come from failing cases -----------------------------------------------------------
  "gap/decimals/lexical-forms": {
    upstream: "`decimal` accepts a leading sign, a bare fraction and a trailing dot (`+12.50`, `-.50`, `.5`, `12.`).",
    laravelTs: "`Decimal.fromString` accepts only `-?digits(.digits)?`.",
    reason: "Rust and Go agree on the lexical grammar; laravel-ts parses a stricter subset.",
    recommendation: "Accept `[+-]?(\\d+\\.?\\d*|\\.\\d+)` in `rules.decimal` before normalizing, keeping the place count check.",
  },
  "gap/addresses/email-grammar": {
    upstream: "One mailbox with Unicode local parts and IDNA domains, quoted local parts, single-label domains (`user@localhost`), 64-byte local and 254-byte address limits; rejects comments, domain literals, trailing-hyphen labels and 64+ character labels.",
    laravelTs: "`z.email()`'s pragmatic ASCII grammar: rejects Unicode and quoted local parts, accepts `user@example-.com`, over-long labels and over-long addresses.",
    reason: "laravel-ts delegates to Zod's email regex; both official frameworks follow Laravel's RFC-style validator.",
    recommendation: "Replace the Zod email regex with a small mailbox parser matching the Rust/Go addresses fixtures, or document Zod's grammar as a policy override.",
  },
  "gap/addresses/url-default-schemes": {
    upstream: "`url` defaults to `http` and `https` (Rust and Go agree; Classic accepts any scheme): `ftp://`, `file://` and `foo://` are invalid.",
    laravelTs: "`rules.url()` accepts any scheme.",
    reason: "Both official frameworks narrow the default; laravel-ts keeps Classic's permissive behaviour, so narrowing it is a breaking change.",
    recommendation: "Add `rules.url({ schemes })` defaulting to http/https once the breaking change is accepted (see gap/addresses/url-schemes).",
  },
  "gap/datetime/timestamp-range": {
    upstream: "Instants after `9999-12-30T22:00:00Z` are rejected (Rust's Jiff range, mirrored in Go).",
    laravelTs: "`rules.rfc3339` validates the text only and accepts `9999-12-31T23:59:59Z`.",
    reason: "Both official frameworks cap the instant; laravel-ts has no equivalent cap.",
    recommendation: "Decide whether TS adopts the cap (compute the UTC instant from date, time and offset), or drop it as Rust/Go-specific.",
  },
  "gap/patterns/regex-syntax": {
    upstream: "Patterns use Rust/PCRE syntax: `\\A` and `\\z` anchors and `\\p{L}` classes.",
    laravelTs: "`z.string().regex(new RegExp(pattern))`: `\\A` and `\\z` are not JavaScript anchors and `\\p{..}` needs the `u` flag.",
    reason: "No `rules.regex()` helper to translate Laravel-style patterns.",
    recommendation: "Add `rules.regex(pattern)` / `rules.notRegex(pattern)` that map `\\A`/`\\z` and compile with the `u` flag.",
  },
};

const THEMES: Array<{ rules: readonly string[]; upstream: string; recommendation: string }> = [
  {
    rules: ["filled", "present", "missing", "prohibited"],
    upstream: "Field-presence rule (key present/absent, blank or null).",
    recommendation: "Add presence helpers (`rules.filled/present/missing/prohibited`) as object-level refinements, or document `.optional()`/`z.never()` equivalents.",
  },
  {
    rules: ["accepted", "declined"],
    upstream: "Checkbox-style acceptance (`yes`, `on`, `1`, `true` / `no`, `off`, `0`, `false`).",
    recommendation: "Add `rules.accepted()` / `rules.declined()`.",
  },
  {
    rules: ["ascii", "alpha", "alpha_dash", "alpha_num", "lowercase", "uppercase", "hex_color", "base64", "json"],
    upstream: "String character-class or format rule.",
    recommendation: "Add the string-format helper to `rules.*` with Laravel's message (small, independent rules).",
  },
  {
    rules: ["ip", "ipv4", "ipv6", "mac_address", "ulid"],
    upstream: "Network or identifier format rule.",
    recommendation: "Add `rules.ip/ipv4/ipv6/macAddress/ulid` (Zod has `z.ipv4()`, `z.ipv6()`, `z.ulid()` with different edge cases and messages).",
  },
  {
    rules: ["digits", "digits_between", "min_digits", "max_digits"],
    upstream: "Digit-count rule over numeric text.",
    recommendation: "Add `rules.digits(n)` / `digitsBetween` / `minDigits` / `maxDigits`.",
  },
  {
    rules: ["starts_with", "ends_with", "doesnt_start_with", "doesnt_end_with"],
    upstream: "String prefix/suffix allowlist or blocklist.",
    recommendation: "Add `rules.startsWith/endsWith/doesntStartWith/doesntEndWith`.",
  },
  {
    rules: ["accepted_if", "declined_if", "present_if", "present_unless", "missing_if", "missing_unless", "required_if", "required_unless", "prohibited_if", "prohibited_unless", "required_if_accepted", "required_if_declined", "prohibited_if_accepted", "prohibited_if_declined"],
    upstream: "Conditional presence/acceptance driven by another field's value.",
    recommendation: "Add the conditional family as object-level refinements (`rules.requiredIf(other, value)` and siblings) in one change.",
  },
  {
    rules: ["required_with", "required_with_all", "required_without", "required_without_all", "present_with", "present_with_all", "missing_with", "missing_with_all", "prohibits"],
    upstream: "Presence driven by whether other fields are present.",
    recommendation: "Add `rules.requiredWith/requiredWithout/...` object-level refinements together with the conditional family.",
  },
  {
    rules: ["gt", "gte", "lt", "lte"],
    upstream: "Numeric comparison against another field's value.",
    recommendation: "Add `rules.gt/gte/lt/lte(otherField, field)` object refinements next to `same`/`different`.",
  },
  {
    rules: ["after", "after_or_equal", "before", "before_or_equal"],
    upstream: "Date or timestamp comparison against another field (instants at nanosecond precision).",
    recommendation: "Add `rules.after/before(otherField, field)` for `isoDate` and `rfc3339` values.",
  },
  {
    rules: ["contains", "doesnt_contain"],
    upstream: "A list must (not) contain given values, strict JSON comparison.",
    recommendation: "Add `rules.contains(values)` / `doesntContain(values)` array refinements.",
  },
  {
    rules: ["list", "allowed_keys", "required_keys"],
    upstream: "Collection shape: canonical list, allowed or required map keys, with `:unexpected` messages.",
    recommendation: "Add `rules.list()`, `rules.allowedKeys(keys)`, `rules.requiredKeys(keys)` or map them to `z.array`/`z.strictObject` with Laravel messages.",
  },
  {
    rules: ["multiple_of"],
    upstream: "Exact decimal divisibility (`multiple_of`), including zero and negative divisors.",
    recommendation: "Add `rules.multipleOf(divisor)` using `Decimal` arithmetic (no floats).",
  },
];

const OTHER_GAPS: Record<string, { upstream: string; recommendation: string }> = {
  "gap/addresses/url-schemes": {
    upstream: "`url` restricted to explicit schemes (`https`, `ftp`, `foo`).",
    recommendation: "Add `rules.url({ schemes })` (case-insensitive scheme allowlist).",
  },
  "gap/patterns/not_regex": {
    upstream: "`not_regex`: the value must not match the pattern.",
    recommendation: "Add `rules.notRegex(pattern)`.",
  },
  "gap/decimals/decimal-range": {
    upstream: "`decimal:min,max` accepts a range of decimal places.",
    recommendation: "Add `rules.decimalBetween(min, max)` (or a `{ min, max }` form of `rules.decimal`).",
  },
  "gap/composition/conditional-presence": {
    upstream: "`required_if`, `required_with`, `prohibited_if` and their JSON/boolean/null reference forms.",
    recommendation: "See the conditional-presence rule groups; implement with the `requiredIf` family.",
  },
  "gap/nested/conditional-and-sparse": {
    upstream: "Nested request: recursive `required`, conditional and `confirmed` rules scoped per list entry, with sparse list keys.",
    recommendation: "Re-run after the conditional family lands; entry scoping already follows Zod object nesting.",
  },
  "gap/messages/conditional-labels": {
    upstream: "Default messages for conditional rules using friendly attribute and reference labels.",
    recommendation: "Ships with the conditional family (`rules.requiredIf` messages with `:other` labels).",
  },
  "gap/default-messages": {
    upstream: "Laravel's default message template for a rule laravel-ts does not have.",
    recommendation: "Add each template together with its rule (see the rule's own gap group).",
  },
};

export function groupInfo(group: string): GroupInfo {
  const explicit = EXPLICIT[group];
  if (explicit) return { kind: kindOf(group), ...explicit };
  const rule = group.split("/").at(-1)!;
  const other = OTHER_GAPS[group];
  if (other) {
    return {
      kind: "gap",
      upstream: other.upstream,
      laravelTs: "No rule or helper.",
      reason: "laravel-ts has no equivalent yet.",
      recommendation: other.recommendation,
    };
  }
  const theme = THEMES.find((entry) => entry.rules.includes(rule));
  if (theme) {
    return {
      kind: "gap",
      upstream: `\`${rule}\`: ${theme.upstream}`,
      laravelTs: "No rule or helper.",
      reason: "laravel-ts has no equivalent yet; the rule exists in both the Rust and the Go framework.",
      recommendation: theme.recommendation,
    };
  }
  return {
    kind: kindOf(group),
    upstream: group,
    laravelTs: "No rule or helper.",
    reason: "laravel-ts has no equivalent yet.",
    recommendation: "Review upstream behaviour and add a rule.",
  };
}
