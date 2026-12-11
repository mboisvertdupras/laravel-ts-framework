import { z } from "zod/v4";
import { Decimal } from "./decimal.js";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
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

export const rules = {
  /**
   * Required non-blank string with Unicode codepoint min/max bounds.
   */
  requiredString(options: { min?: number; max?: number; field?: string } = {}) {
    const label = options.field ?? "value";
    return z
      .string({ error: `The ${label} field must be a string.` })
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
        return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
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
   */
  decimal(scale = 2, field = "amount") {
    return z.string({ error: `The ${field} field must be a decimal string.` }).transform((v, ctx) => {
      try {
        return Decimal.fromString(v, scale);
      } catch {
        ctx.addIssue({
          code: "custom",
          message: `The ${field} field must be a valid decimal with up to ${scale} decimal places.`,
        });
        return z.NEVER;
      }
    });
  },

  email(field = "email") {
    return z.email({ error: `The ${field} field must be a valid email address.` });
  },

  url(field = "url") {
    return z
      .url({ error: `The ${field} field must be a valid URL.` })
      .refine(
        (v) => {
          try {
            const host = new URL(v).hostname;
            return host.length > 0 && !host.startsWith(".") && !host.endsWith(".") && !host.includes("..");
          } catch {
            return false;
          }
        },
        { message: `The ${field} field must be a valid URL.` },
      );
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

  uuid(field = "uuid") {
    return z.uuid({ error: `The ${field} field must be a valid UUID.` });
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
   */
  confirmed<T extends Record<string, unknown>>(field: string) {
    const confirmationKey = `${field}_confirmation`;
    return (data: T, ctx: z.RefinementCtx) => {
      if (!valuesMatchForComparison(data[field], data[confirmationKey])) {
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
   */
  same<T extends Record<string, unknown>>(otherField: string, field: string) {
    return (data: T, ctx: z.RefinementCtx) => {
      if (!valuesMatchForComparison(data[field], data[otherField])) {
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
   */
  different<T extends Record<string, unknown>>(otherField: string, field: string) {
    return (data: T, ctx: z.RefinementCtx) => {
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

export function valuesMatchForComparison(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  const aSpecial = a instanceof Decimal || typeof a === "bigint";
  const bSpecial = b instanceof Decimal || typeof b === "bigint";
  if ((aSpecial || bSpecial) && (aSpecial || typeof a === "string") && (bSpecial || typeof b === "string")) {
    return String(a) === String(b);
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
