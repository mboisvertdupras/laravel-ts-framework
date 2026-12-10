/**
 * Maps upstream validation fixtures onto laravel-ts's public validation API and
 * compares the observable result.
 *
 * Semantics (shared with the Rust and Go tests that consume the same files):
 *  - the fixture `input` object is validated as submitted: no input normalization
 *    runs first, exactly as `Rules::validate` / `validation.Validator` receive it;
 *  - a rule is declared on one field; the field is optional (an absent key is
 *    skipped), and `nullable: true` additionally allows an explicit `null`;
 *  - the expected result is `expected_errors` when present (the framework's own
 *    policy), otherwise `errors` (what Laravel Classic reports);
 *  - `labels` / the fixture's fixed label become the attribute name that rules
 *    interpolate (`rules.email("Contact address")`).
 *
 * A mapping either compares keys only (`keys`), keys and the number of messages per
 * key (`counts`), or keys and exact message text (`exact`). `exact` is used only
 * when the case is expressed with a `rules.*` helper whose Laravel-style wording is
 * part of laravel-ts's contract; plain Zod primitives carry Zod's wording and are
 * judged on behaviour.
 */
import { z } from "zod/v4";
import { ValidationError, rules, validateWithStandardSchema, type UuidVersion } from "../../src";
import { type ErrorMap, type UpstreamCase, expectedErrors } from "./upstream-cases";

export type CompareMode = "keys" | "counts" | "exact";

export type Outcome =
  | { readonly status: "pass" }
  | {
      readonly status: "fail";
      readonly reason: string;
      readonly actual: ErrorMap;
      readonly expected: ErrorMap;
    }
  | {
      /** The case has no mapping onto laravel-ts yet. `group` names its classification group. */
      readonly status: "unmapped";
      readonly group: string;
    };

interface Mapped {
  readonly schema: z.ZodTypeAny;
  readonly mode: CompareMode;
  readonly options?: { readonly bail?: boolean };
  /** Compare only whether validation fails (e.g. `distinct`, whose error placement differs upstream). */
  readonly passFailOnly?: boolean;
  /** Expected errors, when not simply the fixture's. */
  readonly expected?: ErrorMap;
}

class Unmapped {
  constructor(readonly group: string) {}
}
const unmapped = (group: string): Unmapped => new Unmapped(group);

type Field = z.ZodTypeAny;

/** An optional field; an explicit `null` is only valid when the fixture says nullable. */
function optionalField(inner: Field, nullable: boolean): Field {
  return nullable ? inner.nullable().optional() : inner.optional();
}

function single(key: string, inner: Field, nullable: boolean): z.ZodTypeAny {
  return z.object({ [key]: optionalField(inner, nullable) });
}

function numberOrUndefined(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && String(parsed) === value) return parsed;
  }
  return undefined;
}

function mapCase(testCase: UpstreamCase): Mapped | Unmapped {
  const raw = testCase.raw;
  const nullable = raw.nullable === true;
  switch (testCase.family) {
    case "validation":
      return mapClassicRuleString(raw);
    case "bail":
      return mapBail(raw);
    case "addresses": {
      const label = "Contact address";
      if (raw.rule === "email") {
        return { schema: single("contact", rules.email(label), nullable), mode: "exact" };
      }
      if ((raw.schemes as string[]).length > 0) return unmapped("gap/addresses/url-schemes");
      return { schema: single("contact", rules.url(label), nullable), mode: "exact" };
    }
    case "patterns": {
      if (raw.rule === "uuid") {
        const version = raw.argument as UuidVersion | null;
        const inner = version === null ? rules.uuid("Value") : rules.uuid("Value", { version });
        return { schema: single("value", inner, nullable), mode: "exact" };
      }
      if (raw.rule === "regex") {
        let pattern: RegExp;
        try {
          pattern = new RegExp(raw.argument as string);
        } catch {
          return unmapped("gap/patterns/regex-syntax");
        }
        return { schema: single("value", z.string().regex(pattern), nullable), mode: "keys" };
      }
      return unmapped("gap/patterns/not_regex");
    }
    case "dates":
      if (raw.rule === "date") {
        return { schema: single("event_date", rules.isoDate("Event date"), nullable), mode: "keys" };
      }
      return unmapped(`gap/dates/${raw.rule}`);
    case "datetime":
      if (raw.rule === "datetime") {
        return { schema: single("event_time", rules.rfc3339("Event time"), nullable), mode: "keys" };
      }
      return unmapped(`gap/datetime/${raw.rule}`);
    case "decimals": {
      const args = raw.args as unknown[];
      if (raw.rule === "decimal" && args.length === 1) {
        return { schema: single("amount", rules.decimal(args[0] as number, "Amount"), nullable), mode: "keys" };
      }
      if (raw.rule === "decimal") return unmapped("gap/decimals/decimal-range");
      return unmapped("gap/decimals/multiple_of");
    }
    case "numeric": {
      const args = raw.args as unknown[];
      const low = numberOrUndefined(args[0]);
      const high = args.length > 1 ? numberOrUndefined(args[1]) : undefined;
      if (low === undefined || (args.length > 1 && high === undefined)) {
        return unmapped("unmappable/numeric/beyond-float-precision");
      }
      let schema = z.number();
      if (raw.rule === "min_value") schema = schema.min(low);
      else if (raw.rule === "max_value") schema = schema.max(low);
      else schema = schema.min(low).max(high!);
      return { schema: single("quantity", schema, nullable), mode: "keys" };
    }
    case "comparisons":
      return unmapped(`gap/comparisons/${raw.rule}`);
    case "membership":
      return unmapped(`gap/membership/${raw.rule}`);
    case "shapes":
      return unmapped(`gap/shapes/${raw.rule}`);
    case "composition":
      return mapComposition(raw);
    case "catalog":
      return mapCatalog(raw);
    case "nested":
      return unmapped("gap/nested/conditional-and-sparse");
    case "rules":
      return mapRules(raw);
    case "messages":
      return mapMessages(raw);
    default:
      return unmapped(`gap/${testCase.family}`);
  }
}

/** `validation.json`: `rules` is a pipe-delimited Classic rule string over one field `value`. */
function mapClassicRuleString(raw: Record<string, any>): Mapped | Unmapped {
  const tokens = (raw.rules as string).split("|");
  const has = (token: string) => tokens.includes(token);
  const max = tokens.find((token) => token.startsWith("max:"));
  const bound = max ? Number(max.slice(4)) : undefined;
  const nullable = has("nullable");
  const required = has("required");
  const string = has("string");
  if (required && string) {
    const options = bound === undefined ? { field: "value" } : { field: "value", max: bound };
    return { schema: z.object({ value: rules.requiredString(options) }), mode: "exact" };
  }
  if (string && !required) {
    const inner = bound === undefined ? z.string() : z.string().max(bound);
    return { schema: single("value", inner, nullable), mode: "keys" };
  }
  return required ? unmapped("unmappable/validation/untyped-required") : unmapped("unmappable/validation/untyped-max");
}

/** `validation-bail.json`: per-field Classic rule strings; `bail` anywhere in a field's list stops at its first failure. */
function mapBail(raw: Record<string, any>): Mapped | Unmapped {
  const specs = raw.rules as Record<string, string>;
  if ("tags.*" in specs) return unmapped("unmappable/bail/sparse-list-keys");
  const shape: Record<string, Field> = {};
  let bail = false;
  let confirmedField: string | undefined;
  for (const [name, spec] of Object.entries(specs)) {
    const tokens = spec.split("|");
    if (tokens.includes("bail")) bail = true;
    const nullable = tokens.includes("nullable");
    const max = tokens.find((token) => token.startsWith("max:"));
    const bound = max ? Number(max.slice(4)) : undefined;
    const required = tokens.includes("required");
    const string = tokens.includes("string");
    if (tokens.includes("confirmed")) confirmedField = name;
    if (required && string) {
      shape[name] = rules.requiredString({ field: name, ...(bound === undefined ? {} : { max: bound }) });
    } else if (required) {
      return unmapped("unmappable/validation/untyped-required");
    } else if (string) {
      shape[name] = optionalField(bound === undefined ? z.string() : z.string().max(bound), nullable);
    } else {
      return unmapped("unmappable/bail/untyped-rules");
    }
  }
  if (confirmedField) shape[`${confirmedField}_confirmation`] = z.unknown().optional();
  let schema: z.ZodTypeAny = z.object(shape);
  if (confirmedField) {
    schema = (schema as z.ZodObject<any>).superRefine(rules.confirmed(confirmedField));
  }
  return { schema, mode: "counts", options: bail ? { bail: true } : {} };
}

function mapComposition(raw: Record<string, any>): Mapped | Unmapped {
  switch (raw.kind) {
    case "min_items":
      return { schema: single("value", z.array(z.unknown()).min(1), false), mode: "keys" };
    case "max_items":
      return { schema: single("value", z.array(z.unknown()).max(2), false), mode: "keys" };
    case "confirmed":
      return {
        schema: z
          .object({ value: z.unknown().optional(), value_confirmation: z.unknown().optional() })
          .superRefine(rules.confirmed("value")),
        mode: "exact",
      };
    case "distinct":
      return {
        schema: z.object({ value: rules.distinct(z.unknown(), "value").optional() }),
        mode: "keys",
        passFailOnly: true,
        expected: raw.passes === true ? {} : { value: ["duplicate"] },
      };
    default:
      return unmapped("gap/composition/conditional-presence");
  }
}

function mapCatalog(raw: Record<string, any>): Mapped | Unmapped {
  const labels = (raw.labels ?? {}) as Record<string, string>;
  const label = labels.test_value ?? "test value";
  const nullable = raw.nullable === true;
  const args = (raw.args ?? []) as unknown[];
  switch (raw.rule) {
    case "same":
    case "different": {
      const other = args[0] as string;
      const refine = raw.rule === "same" ? rules.same(other, "test_value") : rules.different(other, "test_value");
      // The object-level refinements name the field by its key, so only error keys are compared.
      return {
        schema: z
          .object({
            test_value: optionalField(z.unknown(), nullable),
            [other]: z.unknown().optional(),
          })
          .superRefine(refine),
        mode: "keys",
      };
    }
    case "uuid":
      return { schema: single("test_value", rules.uuid(label), nullable), mode: "exact" };
    case "one_of":
      return {
        schema: single("test_value", rules.inList(args as unknown as readonly [string, ...string[]], label), nullable),
        mode: "exact",
      };
    case "not_one_of":
      return { schema: single("test_value", rules.notInList(args as string[], label), nullable), mode: "exact" };
    case "min_length":
    case "max_length": {
      // `string|min:N`: the string rule precedes the bound, so a null value fails as "not a string".
      const bound = args[0] as number;
      const options = raw.rule === "min_length" ? { min: bound, field: label } : { max: bound, field: label };
      return { schema: single("test_value", rules.requiredString(options), nullable), mode: "keys" };
    }
    case "string":
      return { schema: single("test_value", z.string(), nullable), mode: "keys" };
    case "confirmed":
      return {
        schema: z
          .object({ test_value: optionalField(z.unknown(), nullable), test_value_confirmation: z.unknown().optional() })
          .superRefine(rules.confirmed("test_value")),
        mode: "keys",
      };
    case "required":
      return unmapped("unmappable/validation/untyped-required");
    default:
      return unmapped(`gap/catalog/${raw.rule}`);
  }
}

function mapRules(raw: Record<string, any>): Mapped | Unmapped {
  if (raw.kind === "custom") return unmapped("unmappable/rules/custom-rule-trait");
  if (!Array.isArray((raw.input as any)?.items)) return unmapped("unmappable/rules/sparse-list-keys");
  return {
    schema: z.object({
      items: z.array(z.object({ name: rules.requiredString({ max: 2, field: "name" }) })),
    }),
    mode: "keys",
  };
}

function mapMessages(raw: Record<string, any>): Mapped | Unmapped {
  const hasOverrides = !Array.isArray(raw.messages) || (raw.messages as unknown[]).length > 0;
  if (hasOverrides) return unmapped("unmappable/messages/custom-message-templates");
  const labels = (raw.labels ?? {}) as Record<string, string>;
  if (raw.kind === "scalar") {
    const label = labels.value ?? "value";
    return {
      schema: z.object({ value: rules.requiredString({ max: 2, field: label }) }),
      mode: "exact",
    };
  }
  return unmapped("gap/messages/conditional-labels");
}

function compare(actual: ErrorMap, expected: ErrorMap, mode: CompareMode): string | undefined {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    return `error keys differ: got [${actualKeys.join(", ")}], want [${expectedKeys.join(", ")}]`;
  }
  if (mode === "keys") return undefined;
  for (const key of expectedKeys) {
    const got = actual[key]!;
    const want = expected[key]!;
    if (mode === "counts" && got.length !== want.length) {
      return `${key}: ${got.length} message(s), want ${want.length}`;
    }
    if (mode === "exact" && JSON.stringify(got) !== JSON.stringify(want)) {
      return `${key}: messages differ`;
    }
  }
  return undefined;
}

export async function runValidation(
  schema: z.ZodTypeAny,
  input: unknown,
  options?: { readonly bail?: boolean },
): Promise<ErrorMap> {
  try {
    await validateWithStandardSchema(schema, input, options);
    return {};
  } catch (error) {
    if (error instanceof ValidationError) return error.errors;
    throw error;
  }
}

export async function evaluate(testCase: UpstreamCase): Promise<Outcome> {
  if (testCase.family === "default-messages") return evaluateDefaultMessage(testCase);
  const mapped = mapCase(testCase);
  if (mapped instanceof Unmapped) return { status: "unmapped", group: mapped.group };
  const expected = mapped.expected ?? expectedErrors(testCase.raw);
  const actual = await runValidation(mapped.schema, testCase.raw.input, mapped.options);
  const reason = mapped.passFailOnly
    ? Object.keys(actual).length === 0 === (Object.keys(expected).length === 0)
      ? undefined
      : `distinct verdict differs: got ${Object.keys(actual).length === 0 ? "valid" : "invalid"}`
    : compare(actual, expected, mapped.mode);
  return reason === undefined ? { status: "pass" } : { status: "fail", reason, actual, expected };
}

/** Default message templates: a rule's laravel-ts message must equal the upstream template. */
const DEFAULT_MESSAGE_PROBES: Record<string, { schema: z.ZodTypeAny; input: unknown; substitute?: Record<string, string> }> = {
  required: { schema: z.object({ attr: rules.requiredString({ field: "ATTR" }) }), input: { attr: "" } },
  string: { schema: z.object({ attr: rules.requiredString({ field: "ATTR" }) }), input: { attr: 1 } },
  min_length: {
    schema: z.object({ attr: rules.requiredString({ field: "ATTR", min: 3 }) }),
    input: { attr: "a" },
    substitute: { ":min": "3" },
  },
  max_length: {
    schema: z.object({ attr: rules.requiredString({ field: "ATTR", max: 3 }) }),
    input: { attr: "aaaa" },
    substitute: { ":max": "3" },
  },
  email: { schema: z.object({ attr: rules.email("ATTR") }), input: { attr: "x" } },
  url: { schema: z.object({ attr: rules.url("ATTR") }), input: { attr: "x" } },
  uuid: { schema: z.object({ attr: rules.uuid("ATTR") }), input: { attr: "x" } },
  date: { schema: z.object({ attr: rules.isoDate("ATTR") }), input: { attr: "x" } },
  datetime: { schema: z.object({ attr: rules.rfc3339("ATTR") }), input: { attr: "x" } },
  decimal: {
    schema: z.object({ attr: rules.decimal(2, "ATTR") }),
    input: { attr: "1.234" },
    substitute: { ":decimal": "2" },
  },
  one_of: { schema: z.object({ attr: rules.inList(["a"] as const, "ATTR") }), input: { attr: "x" } },
  selected: { schema: z.object({ attr: rules.inList(["a"] as const, "ATTR") }), input: { attr: "x" } },
  not_one_of: { schema: z.object({ attr: rules.notInList(["x"], "ATTR") }), input: { attr: "x" } },
  distinct: { schema: z.object({ attr: rules.distinct(z.string(), "ATTR") }), input: { attr: ["a", "a"] } },
  confirmed: {
    schema: z.object({ ATTR: z.string(), ATTR_confirmation: z.string() }).superRefine(rules.confirmed("ATTR")),
    input: { ATTR: "a", ATTR_confirmation: "b" },
  },
  same: {
    schema: z.object({ ATTR: z.string(), other: z.string() }).superRefine(rules.same("other", "ATTR")),
    input: { ATTR: "a", other: "b" },
    substitute: { ":other": "other" },
  },
  different: {
    schema: z.object({ ATTR: z.string(), other: z.string() }).superRefine(rules.different("other", "ATTR")),
    input: { ATTR: "a", other: "a" },
    substitute: { ":other": "other" },
  },
};

async function evaluateDefaultMessage(testCase: UpstreamCase): Promise<Outcome> {
  const probe = DEFAULT_MESSAGE_PROBES[testCase.rule];
  if (!probe) return { status: "unmapped", group: "gap/default-messages" };
  let expectedMessage = (testCase.raw.template as string).replaceAll(":attribute", "ATTR");
  for (const [placeholder, value] of Object.entries(probe.substitute ?? {})) {
    expectedMessage = expectedMessage.replaceAll(placeholder, value);
  }
  const actual = await runValidation(probe.schema, probe.input);
  const messages = Object.values(actual).flat();
  const expected: ErrorMap = { [Object.keys(actual)[0] ?? "attr"]: [expectedMessage] };
  return messages.length === 1 && messages[0] === expectedMessage
    ? { status: "pass" }
    : { status: "fail", reason: `message differs: got ${JSON.stringify(messages)}`, actual, expected };
}
