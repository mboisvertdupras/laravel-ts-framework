import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { Decimal, rules, validateWithStandardSchema, ValidationError } from "../src";

async function errorsOf(schema: z.ZodType, input: unknown): Promise<Record<string, string[]>> {
  try {
    await validateWithStandardSchema(schema as never, input as never);
    return {};
  } catch (error) {
    if (error instanceof ValidationError) return error.errors as Record<string, string[]>;
    throw error;
  }
}

// V-1 (user decision): rust validation-decimals.json and go TestDecimal*: `decimal:N` takes exactly N places.
describe("rules.decimal(n) requires exactly n decimal places", () => {
  const amount = z.object({ amount: rules.decimal(2, "Amount") });

  test("exactly 2 places pass and parse to a Decimal", async () => {
    for (const value of ["12.50", "0.00", "-0.50", "1000000.99"]) {
      const parsed = await validateWithStandardSchema(amount, { amount: value });
      expect(parsed.amount).toBeInstanceOf(Decimal);
      expect(parsed.amount.toString()).toBe(value);
    }
  });

  test("fewer places fail, and so do more", async () => {
    for (const value of ["12", "12.5", "-0.5", "0", "12.505", "12."]) {
      expect(await errorsOf(amount, { amount: value })).toEqual({
        amount: ["The Amount field must have 2 decimal places."],
      });
    }
  });

  test("scale 0 means no fraction, scale 1 exactly one place", async () => {
    expect(await errorsOf(z.object({ n: rules.decimal(0, "N") }), { n: "12" })).toEqual({});
    expect((await errorsOf(z.object({ n: rules.decimal(0, "N") }), { n: "12.0" })).n).toBeDefined();
    expect(await errorsOf(z.object({ n: rules.decimal(1, "N") }), { n: "12.5" })).toEqual({});
    expect((await errorsOf(z.object({ n: rules.decimal(1, "N") }), { n: "12" })).n).toBeDefined();
  });
});
