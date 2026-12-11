import { z } from "zod/v4";
import { Decimal } from "./decimal.js";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 0 || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= daysInMonth;
}

function isBlankInput(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.length === 0) ||
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0)
  );
}

/**
 * Blank means what `String.prototype.trim()` strips (ECMAScript WhiteSpace and LineTerminator), the same set
 * `defineInput` trims and `rules.requiredString` rejects.
 */
function isBlankString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length === 0;
}

// Characters Laravel's url rule allows in each part of a URL, besides percent-encoded octets.
const URL_PATH_CHAR = String.raw`(?:[\p{L}\p{N}\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})`;
const URL_QUERY_CHAR = String.raw`(?:[\p{L}\p{N}\-._~!$&'()*+,;=:@/?\[\]{}]|%[0-9A-Fa-f]{2})`;
const URL_FRAGMENT_CHAR = String.raw`(?:[\p{L}\p{N}\-._~!$&'()*+,;=:@/?]|%[0-9A-Fa-f]{2})`;
const URL_RE = new RegExp(
  String.raw`^[A-Za-z][A-Za-z0-9+.-]*://([^/?#\s\\"<>]+)((?:/${URL_PATH_CHAR}*)*)(?:\?${URL_QUERY_CHAR}*)?(?:#${URL_FRAGMENT_CHAR}*)?$`,
  "u",
);

/**
 * A URL with an explicit `scheme://host` whose scheme is allowed, no whitespace or control characters, only the
 * characters Laravel allows in its path, query and fragment, and a host the platform parser accepts.
 */
function isValidUrl(value: string, schemes: ReadonlySet<string>): boolean {
  if (!URL_RE.test(value)) return false;
  if (!schemes.has(value.slice(0, value.indexOf("://")).toLowerCase())) return false;
  try {
    const host = new URL(value).hostname;
    const bare = host.endsWith(".") ? host.slice(0, -1) : host;
    return bare.length > 0 && bare.split(".").every((label) => label.length > 0);
  } catch {
    return false;
  }
}

/**
 * Counts Unicode scalar values (code points), matching Laravel's mb_strlen semantics
 * rather than JavaScript UTF-16 code units.
 */
export function unicodeLength(input: string): number {
  let count = 0;
  for (const _cp of input) {
    count++;
  }
  return count;
}

export type UuidVersion = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export const rules = {
  /**
   * Required non-blank string with Unicode codepoint min/max bounds.
   */
  requiredString(options: { min?: number; max?: number; field?: string } = {}) {
    const label = options.field ?? "value";
    return z
      .string({
        error: (issue) =>
          issue.code === "invalid_type" && isBlankInput(issue.input)
            ? `The ${label} field is required.`
            : `The ${label} field must be a string.`,
      })
      .refine((v) => v.trim().length > 0, { message: `The ${label} field is required.` })
      .refine(
        (v) => options.min === undefined || unicodeLength(v) >= options.min,
        { message: `The ${label} field must be at least ${options.min} characters.` },
      )
      .refine(
        (v) => options.max === undefined || unicodeLength(v) <= options.max,
        { message: `The ${label} field must not be greater than ${options.max} characters.` },
      );
  },

  /**
   * Strict ISO calendar date (`YYYY-MM-DD`) — rejects loose Date.parse and impossible dates like 2026-02-29.
   */
  isoDate(field = "date") {
    return z.string({ error: `The ${field} field must be a valid YYYY-MM-DD date.` }).refine(
      (v) => {
        const m = ISO_DATE_RE.exec(v);
        if (!m) return false;
        const year = Number(m[1]);
        return year >= 1 && isValidCalendarDate(year, Number(m[2]), Number(m[3]));
      },
      { message: `The ${field} field must be a valid ISO date (YYYY-MM-DD).` },
    );
  },

  /**
   * Strict RFC 3339 timestamp with explicit timezone offset (`Z` or `±HH:MM`).
   */
  rfc3339(field = "datetime") {
    return z.string({ error: `The ${field} field must be a valid RFC 3339 timestamp.` }).refine(
      (v) => {
        const m = RFC3339_RE.exec(v);
        if (!m) return false;
        const year = Number(m[1]);
        const month = Number(m[2]);
        const day = Number(m[3]);
        const hour = Number(m[4]);
        const minute = Number(m[5]);
        const second = Number(m[6]);
        if (!isValidCalendarDate(year, month, day)) return false;
        if (hour > 23 || minute > 59 || second > 59) return false;
        const tz = m[7]!;
        if (tz.toUpperCase() !== "Z") {
          const tzH = Number(tz.slice(1, 3));
          const tzM = Number(tz.slice(4, 6));
          if (tzH > 23 || tzM > 59) return false;
        }
        return true;
      },
      { message: `The ${field} field must be a valid RFC 3339 timestamp with offset.` },
    );
  },

  /**
   * Exact fixed-scale Decimal string parser — avoids IEEE-754 float drift for monetary values.
   * The string must have exactly `scale` decimal places (`"12.50"` for scale 2; `"12"` and `"12.5"` are rejected).
   */
  decimal(scale = 2, field = "amount") {
    return z.string({ error: `The ${field} field must be a decimal string.` }).transform((v, ctx) => {
      try {
        if (v !== v.trim()) throw new Error("Decimal strings are not trimmed");
        const places = v.includes(".") ? v.length - v.indexOf(".") - 1 : 0;
        if (places !== scale) throw new Error(`Decimal "${v}" does not have ${scale} decimal places`);
        return Decimal.fromString(v, scale);
      } catch {
        ctx.addIssue({
          code: "custom",
          message: `The ${field} field must have ${scale} decimal places.`,
        });
        return z.NEVER;
      }
    });
  },

  email(field = "email") {
    return z.email({ error: `The ${field} field must be a valid email address.` });
  },

  /**
   * A URL with an explicit `scheme://host`. Only `http` and `https` are allowed unless `schemes` lists others
   * (case-insensitive; an empty list means the default), as in Laravel for Rust and Go.
   */
  url(field = "url", options: { readonly schemes?: readonly string[] } = {}) {
    const message = `The ${field} field must be a valid URL.`;
    const schemes = new Set((options.schemes?.length ? options.schemes : ["http", "https"]).map((s) => s.toLowerCase()));
    // A plain string schema: `z.url()` would hand later checks the WHATWG-normalized URL, hiding
    // whitespace, tabs and newlines that Laravel rejects.
    return z.string({ error: message }).refine((v) => isValidUrl(v, schemes), { message });
  },

  extensions(allowed: readonly string[], field = "file") {
    const normalized = allowed.map((ext) => ext.trim().replace(/^\.+/, "").toLowerCase());
    const hasEmptyConfig = normalized.length === 0 || normalized.some((ext) => ext.length === 0);
    return z.custom<string | { readonly originalName?: string; readonly name?: string }>(
      (val) => {
        if (hasEmptyConfig) return false;
        const filename =
          typeof val === "string"
            ? val
            : val && typeof val === "object"
              ? ((val as { originalName?: unknown; name?: unknown }).originalName ??
                (val as { originalName?: unknown; name?: unknown }).name)
              : undefined;
        if (typeof filename !== "string") return false;
        const dotIdx = filename.lastIndexOf(".");
        if (dotIdx <= 0 || dotIdx === filename.length - 1) return false;
        const ext = filename.slice(dotIdx + 1).toLowerCase();
        return normalized.includes(ext);
      },
      {
        message: `The ${field} field must have a file of type: ${normalized.filter(Boolean).join(", ")}.`,
      },
    );
  },

  /**
   * Canonical hyphenated UUID. With `version`, only that RFC 9562 version (1-8, RFC variant) is accepted;
   * version `0` accepts only the nil UUID.
   */
  uuid<V extends UuidVersion | undefined = undefined>(
    field = "uuid",
    options: { readonly version?: V } = {},
  ): V extends undefined ? z.ZodUUID : z.ZodString {
    const message = `The ${field} field must be a valid UUID.`;
    const version = options.version;
    if (version === undefined) return z.uuid({ error: message }) as never;
    const pattern =
      version === 0
        ? /^0{8}-0{4}-0{4}-0{4}-0{12}$/
        : new RegExp(`^[0-9a-f]{8}-[0-9a-f]{4}-${version}[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`, "i");
    return z.string({ error: message }).refine((v) => pattern.test(v), { message }) as never;
  },

  inList<const T extends readonly [string, ...string[]]>(allowed: T, field = "value") {
    return z.enum(allowed, { error: `The selected ${field} is invalid.` });
  },

  notInList<T extends string | number>(disallowed: readonly T[], field = "value") {
    const blocked = new Set<unknown>(disallowed);
    return z.custom<T>((v) => !blocked.has(v), {
      message: `The selected ${field} is invalid.`,
    });
  },

  distinct<T extends z.ZodTypeAny>(itemSchema: T, field = "items") {
    return z.array(itemSchema).refine(
      (items) => {
        const seen = new Set<string>();
        for (const item of items) {
          const key = canonicalJson(item);
          if (seen.has(key)) return false;
          seen.add(key);
        }
        return true;
      },
      { message: `The ${field} field has a duplicate value.` },
    );
  },

  /**
   * Object refinement checking `<field>_confirmation === <field>` (including Decimal/bigint vs string comparison).
   * Blank values are skipped; a missing confirmation equals a `null` value.
   */
  confirmed<T extends Record<string, unknown>>(field: string) {
    const confirmationKey = `${field}_confirmation`;
    return (data: T, ctx: z.RefinementCtx) => {
      if (isBlankString(data[field])) return;
      if (!valuesMatchForComparison(nullAsMissing(data[field]), nullAsMissing(data[confirmationKey]))) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `The ${field} field confirmation does not match.`,
        });
      }
    };
  },

  /**
   * Object refinement checking two fields match (including Decimal/bigint vs string comparison).
   * Blank values are skipped; a missing other field equals a `null` value.
   */
  same<T extends Record<string, unknown>>(otherField: string, field: string) {
    return (data: T, ctx: z.RefinementCtx) => {
      if (isBlankString(data[field])) return;
      if (!valuesMatchForComparison(nullAsMissing(data[field]), nullAsMissing(data[otherField]))) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `The ${field} field must match ${otherField}.`,
        });
      }
    };
  },

  /**
   * Object refinement checking two fields differ (including Decimal/bigint vs string comparison).
   * Blank values are skipped; an absent other field always differs.
   */
  different<T extends Record<string, unknown>>(otherField: string, field: string) {
    return (data: T, ctx: z.RefinementCtx) => {
      if (isBlankString(data[field])) return;
      if (valuesMatchForComparison(data[field], data[otherField])) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `The ${field} field and ${otherField} must be different.`,
        });
      }
    };
  },
};

function nullAsMissing(value: unknown): unknown {
  return value === null ? undefined : value;
}

export function valuesMatchForComparison(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  const aSpecial = a instanceof Decimal || typeof a === "bigint";
  const bSpecial = b instanceof Decimal || typeof b === "bigint";
  if ((aSpecial || bSpecial) && (aSpecial || typeof a === "string") && (bSpecial || typeof b === "string")) {
    return String(a) === String(b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => valuesMatchForComparison(item, b[index]))
    );
  }
  if (typeof a === "object" && typeof b === "object" && !aSpecial && !bSpecial) {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = Object.keys(left);
    return (
      keys.length === Object.keys(right).length &&
      keys.every((key) => key in right && valuesMatchForComparison(left[key], right[key]))
    );
  }
  return false;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}
