import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { rules, trimAndConvertEmptyToNull, validateWithStandardSchema, ValidationError } from "../src";

async function errorsOf(schema: z.ZodType, input: unknown): Promise<Record<string, string[]>> {
  try {
    await validateWithStandardSchema(schema as never, input as never);
    return {};
  } catch (error) {
    if (error instanceof ValidationError) return error.errors as Record<string, string[]>;
    throw error;
  }
}

// V-3 (user decision): blank is exactly what String.prototype.trim() strips, in rules and in input trimming.
describe("blank strings are what trim() strips", () => {
  // ECMAScript WhiteSpace + LineTerminator.
  const blank = [
    "\t", "\n", "\v", "\f", "\r", " ", " ", " ", " ", " ", " ", " ", " ",
    " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", "　", "﻿",
  ];
  // Not stripped by trim(): NUL (PHP and Rust trim it), NEL (Go trims it), the Mongolian vowel separator and zero-width space.
  const notBlank = ["\u0000", "\u0085", "᠎", "​"];
  const required = z.object({ name: rules.requiredString({ field: "name" }) });

  test("the set agrees with String.prototype.trim()", () => {
    for (let cp = 0; cp <= 0xffff; cp++) {
      const ch = String.fromCharCode(cp);
      expect(blank.includes(ch)).toBe(ch.trim() === "" && !(cp >= 0xd800 && cp <= 0xdfff));
    }
  });

  test("requiredString rejects strings made only of those characters", async () => {
    for (const ch of blank) {
      expect(await errorsOf(required, { name: `${ch}${ch}` })).toEqual({ name: ["The name field is required."] });
    }
  });

  test("requiredString accepts NUL, NEL, U+180E and U+200B", async () => {
    for (const ch of notBlank) expect(await errorsOf(required, { name: ch })).toEqual({});
  });

  test("defineInput's trimming turns the same strings into null and leaves the rest", () => {
    for (const ch of blank) expect(trimAndConvertEmptyToNull({ name: ` ${ch} ` })).toEqual({ name: null });
    for (const ch of notBlank) expect(trimAndConvertEmptyToNull({ name: ch })).toEqual({ name: ch });
  });
});
