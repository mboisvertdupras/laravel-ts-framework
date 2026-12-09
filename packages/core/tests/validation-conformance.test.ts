import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import fixtureCases from "./fixtures/validation-cases.json";
import defaultMessages from "./fixtures/validation-default-messages.json";
import {
  Decimal,
  ValidationError,
  rules,
  sometimes,
  trimAndConvertEmptyToNull,
  unicodeLength,
  validateWithStandardSchema,
} from "../src";

async function expectValidationErrors(schema: z.ZodTypeAny, data: unknown): Promise<Record<string, string[]>> {
  try {
    await validateWithStandardSchema(schema, data);
    throw new Error("Expected ValidationError to be thrown, but validation succeeded.");
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    return err.errors;
  }
}

describe("Suite 2: Validation Behavioral Conformance", () => {
  test("required boundaries: missing, null, blank, zero, false, string zero", async () => {
    const schema = z.object({ value: rules.requiredString({ max: 2 }) });

    expect(await expectValidationErrors(schema, {})).toHaveProperty("value");
    expect(await expectValidationErrors(schema, { value: null })).toHaveProperty("value");
    expect(await expectValidationErrors(schema, { value: " \t\n\r" })).toHaveProperty("value");

    // "0" is valid and non-empty
    expect(await validateWithStandardSchema(schema, { value: "0" })).toEqual({ value: "0" });

    // Numeric 0 and boolean false satisfy required typed fields
    const nonStringSchema = z.object({
      count: z.number(),
      active: z.boolean(),
    });
    expect(await validateWithStandardSchema(nonStringSchema, { count: 0, active: false })).toEqual({
      count: 0,
      active: false,
    });
  });

  test("Unicode codepoint length boundaries (ASCII, accented chars, surrogate-pair emoji)", async () => {
    const schema = z.object({ value: rules.requiredString({ min: 2, max: 2 }) });

    expect(unicodeLength("🎉🎉")).toBe(2);
    expect("🎉🎉".length).toBe(4); // UTF-16 code units differ; rules must use codepoints!

    expect(await validateWithStandardSchema(schema, { value: "ab" })).toEqual({ value: "ab" });
    expect(await validateWithStandardSchema(schema, { value: "éé" })).toEqual({ value: "éé" });
    expect(await validateWithStandardSchema(schema, { value: "🎉🎉" })).toEqual({ value: "🎉🎉" });

    const overAscii = await expectValidationErrors(schema, { value: "abc" });
    expect(overAscii.value?.[0]).toContain("not be greater than 2 characters");

    const overUnicode = await expectValidationErrors(schema, { value: "🎉🎉🎉" });
    expect(overUnicode.value?.[0]).toContain("not be greater than 2 characters");
  });

  test("tri-state sometimes() across omitted, explicit null, nullable, and invalid values", async () => {
    const schema = z.object({
      title: sometimes(rules.requiredString({ max: 10 })),
      subtitle: sometimes(z.string().max(10).nullable()),
    });

    expect(await validateWithStandardSchema(schema, {})).toEqual({
      title: { kind: "missing" },
      subtitle: { kind: "missing" },
    });

    expect(await validateWithStandardSchema(schema, { subtitle: null })).toEqual({
      title: { kind: "missing" },
      subtitle: { kind: "null" },
    });

    expect(await validateWithStandardSchema(schema, { title: "Valid", subtitle: "Sub" })).toEqual({
      title: { kind: "value", value: "Valid" },
      subtitle: { kind: "value", value: "Sub" },
    });

    const nullOnNonNullable = await expectValidationErrors(schema, { title: null });
    expect(nullOnNonNullable).toHaveProperty("title");
  });

  test("trimAndConvertEmptyToNull normalizes nested inputs while skipping password fields", () => {
    const normalized = trimAndConvertEmptyToNull({
      title: "  Hello  ",
      subtitle: "   ",
      password: "  keep spaces  ",
      password_confirmation: "  keep spaces  ",
      nested: { tag: "  bun  ", empty: "" },
      list: ["  a  ", "   "],
    });

    expect(normalized).toEqual({
      title: "Hello",
      subtitle: null,
      password: "  keep spaces  ",
      password_confirmation: "  keep spaces  ",
      nested: { tag: "bun", empty: null },
      list: ["a", null],
    });
  });

  test("nested object and array index error paths", async () => {
    const schema = z.object({
      author: z.object({ email: rules.email() }),
      items: z.array(z.object({ title: rules.requiredString({ min: 3, field: "title" }) })),
    });

    const errors = await expectValidationErrors(schema, {
      author: { email: "not-an-email" },
      items: [{ title: "Valid" }, { title: "x" }],
    });

    expect(errors["author.email"]?.length).toBeGreaterThan(0);
    expect(errors["items.1.title"]?.length).toBeGreaterThan(0);
  });

  test("strict ISO dates and RFC 3339 datetimes reject invalid calendar dates and missing offsets", async () => {
    const dateSchema = z.object({ date: rules.isoDate() });
    const dtSchema = z.object({ at: rules.rfc3339("at") });

    expect(await validateWithStandardSchema(dateSchema, { date: "2024-02-29" })).toEqual({ date: "2024-02-29" });
    expect(await expectValidationErrors(dateSchema, { date: "2026-02-29" })).toHaveProperty("date");
    expect(await expectValidationErrors(dateSchema, { date: "tomorrow" })).toHaveProperty("date");

    expect(await validateWithStandardSchema(dtSchema, { at: "2026-12-07T14:30:00Z" })).toEqual({
      at: "2026-12-07T14:30:00Z",
    });
    expect(await validateWithStandardSchema(dtSchema, { at: "2026-12-07T14:30:00-05:00" })).toEqual({
      at: "2026-12-07T14:30:00-05:00",
    });
    expect(await expectValidationErrors(dtSchema, { at: "2026-12-07T14:30:00" })).toHaveProperty("at");
  });

  test("exact Decimal validation, membership, distinct canonical equality, and confirmed", async () => {
    const moneySchema = z.object({ amount: rules.decimal(2) });
    const parsed = await validateWithStandardSchema(moneySchema, { amount: "42.50" });
    expect(parsed.amount).toBeInstanceOf(Decimal);
    expect(parsed.amount.toString()).toBe("42.50");
    expect(await expectValidationErrors(moneySchema, { amount: "42.501" })).toHaveProperty("amount");
    expect(await expectValidationErrors(moneySchema, { amount: "1e5" })).toHaveProperty("amount");

    const membershipSchema = z.object({
      role: rules.inList(["admin", "editor"] as const, "role"),
      blocked: rules.notInList(["root", "system"] as const, "blocked"),
      entries: rules.distinct(z.object({ a: z.number(), b: z.number() }), "entries"),
    });

    expect(
      await validateWithStandardSchema(membershipSchema, {
        role: "admin",
        blocked: "guest",
        entries: [{ a: 1, b: 2 }, { a: 2, b: 1 }],
      }),
    ).toBeDefined();

    // Key-order-independent duplicate detection
    const dupErrors = await expectValidationErrors(membershipSchema, {
      role: "owner",
      blocked: "root",
      entries: [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    });
    expect(dupErrors).toHaveProperty("role");
    expect(dupErrors).toHaveProperty("blocked");
    expect(dupErrors).toHaveProperty("entries");

    const passwordSchema = z
      .object({
        password: z.string().min(8),
        password_confirmation: z.string(),
      })
      .superRefine(rules.confirmed("password"));

    expect(
      await validateWithStandardSchema(passwordSchema, {
        password: "secret-password",
        password_confirmation: "secret-password",
      }),
    ).toBeDefined();

    const mismatch = await expectValidationErrors(passwordSchema, {
      password: "secret-password",
      password_confirmation: "wrong-password",
    });
    expect(mismatch.password?.[0]).toContain("confirmation does not match");
  });

  test("formats: email, url, uuid", async () => {
    const schema = z.object({
      email: rules.email(),
      website: rules.url("website"),
      id: rules.uuid("id"),
    });

    expect(
      await validateWithStandardSchema(schema, {
        email: "dev@laravel.ts",
        website: "https://laravel.com/docs",
        id: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toBeDefined();

    const errs = await expectValidationErrors(schema, {
      email: "bad",
      website: "not-a-url",
      id: "1234",
    });
    expect(errs).toHaveProperty("email");
    expect(errs).toHaveProperty("website");
    expect(errs).toHaveProperty("id");
  });

  test("data-driven JSON validation fixtures, default message snapshot, and bail option", async () => {
    const suites: Record<string, z.ZodTypeAny> = {
      required_max2: z.object({ value: rules.requiredString({ max: 2 }) }),
      iso_date: z.object({ date: rules.isoDate() }),
      rfc3339: z.object({ at: rules.rfc3339("at") }),
      decimal2: z.object({ amount: rules.decimal(2) }),
      membership: z.object({
        role: rules.inList(["admin", "editor"] as const, "role"),
        blocked: rules.notInList(["root", "system"] as const, "blocked"),
        entries: rules.distinct(z.object({ a: z.number(), b: z.number() }), "entries"),
      }),
      formats: z.object({
        email: rules.email(),
        website: rules.url("website"),
        id: rules.uuid("id"),
      }),
      numeric_bounds: z.object({
        age: z.number().int().min(1).max(120),
        score: z.number().min(0).max(100),
      }),
      confirmed: z
        .object({
          password: z.string().min(8),
          password_confirmation: z.string(),
        })
        .superRefine(rules.confirmed("password")),
      nested_shapes: z.object({
        author: z.object({ email: rules.email() }),
        items: z.array(z.object({ title: rules.requiredString({ min: 3, field: "title" }) })).min(1),
      }),
      sometimes_patch: z.object({
        title: sometimes(rules.requiredString({ max: 10 })),
        subtitle: sometimes(z.string().max(10).nullable()),
      }),
      address: z.object({
        street: rules.requiredString({ min: 2, max: 120, field: "street" }),
        postalCode: rules.requiredString({ min: 3, max: 16, field: "postalCode" }),
        country: z.string().regex(/^[A-Z]{2}$/),
      }),
    };

    expect(fixtureCases.length).toBeGreaterThanOrEqual(80);
    expect(defaultMessages.required).toContain(":attribute");
    expect(defaultMessages.confirmed).toContain("confirmation does not match");

    for (const tc of fixtureCases) {
      const schema = suites[tc.suite];
      if (!schema) throw new Error(`Unknown fixture suite: ${tc.suite}`);
      if (tc.valid) {
        expect(await validateWithStandardSchema(schema, tc.input)).toBeDefined();
      } else {
        const errors = await expectValidationErrors(schema, tc.input);
        expect(Object.keys(errors).sort()).toEqual([...tc.errorKeys].sort());
      }
    }

    // bail: true keeps only the first error per field
    const multiRule = z.object({
      code: z.string().min(5, "Too short").regex(/^[A-Z]+$/, "Must be uppercase"),
    });
    try {
      await validateWithStandardSchema(multiRule, { code: "a" }, { bail: true });
      throw new Error("Expected ValidationError");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).errors.code).toEqual(["Too short"]);
    }
  });
});
