import { describe, expect, test } from "bun:test";
import { trimAndConvertEmptyToNull } from "../src";

// Str::is / Str::resembles semantics, as exercised by rust str/text.rs `patterns_match_with_wildcards`
// and go TestResembles through the except entries.
describe("trimAndConvertEmptyToNull except paths", () => {
  const hit = (path: string, pattern: string) => {
    const out = trimAndConvertEmptyToNull({ [path]: "  x  " }, [pattern]);
    return (out as Record<string, unknown>)[path] === "  x  ";
  };

  test("a bare entry matches the whole top-level path, not a leaf deeper down", () => {
    expect(trimAndConvertEmptyToNull({ bio: "  x  " }, ["bio"])).toEqual({ bio: "  x  " });
    expect(trimAndConvertEmptyToNull({ profile: { bio: "  x  " } }, ["bio"])).toEqual({ profile: { bio: "x" } });
    expect(trimAndConvertEmptyToNull({ profile: { bio: "  x  " } }, ["profile.bio"])).toEqual({
      profile: { bio: "  x  " },
    });
  });

  test("* matches any characters, including none and dots", () => {
    expect(hit("0.sku", "*.sku")).toBe(true);
    expect(hit("0.note", "*.sku")).toBe(false);
    expect(hit("a.b.sku", "*.sku")).toBe(true);
    expect(hit("a", "a*")).toBe(true);
    expect(hit("a", "a*a")).toBe(false);
    expect(hit("ab", "a**b")).toBe(true);
    expect(hit("ac", "a*b*c")).toBe(false);
    expect(hit("axbyc", "a*b*c")).toBe(true);
    expect(hit("Foo", "foo")).toBe(false);
    expect(hit("ä/", "ä*")).toBe(true);
  });

  test("array items are keyed 0, 1, ... under their parent", () => {
    const body = { tags: ["  a  ", "  b  "], rows: [{ sku: "  s  ", note: "  n  " }] };
    expect(trimAndConvertEmptyToNull(body, ["tags.1", "rows.*.sku"])).toEqual({
      tags: ["a", "  b  "],
      rows: [{ sku: "  s  ", note: "n" }],
    });
  });

  test("password fields stay untouched at any depth, with or without an except list", () => {
    const body = {
      password: "  p  ",
      user: { current_password: "  c  ", password_confirmation: "  q  ", name: "  n  " },
      rows: [{ password: " " }],
    };
    const expected = {
      password: "  p  ",
      user: { current_password: "  c  ", password_confirmation: "  q  ", name: "n" },
      rows: [{ password: " " }],
    };
    expect(trimAndConvertEmptyToNull(body)).toEqual(expected);
    expect(trimAndConvertEmptyToNull(body, ["other"])).toEqual(expected);
  });
});

describe("trimAndConvertEmptyToNull body shapes", () => {
  test("a list body is transformed, its items keyed 0, 1, ...", () => {
    expect(trimAndConvertEmptyToNull([{ sku: "  A  " }, { sku: "B " }])).toEqual([{ sku: "A" }, { sku: "B" }]);
    expect(trimAndConvertEmptyToNull(["  a  ", "   ", ["  b  "]])).toEqual(["a", null, ["b"]]);
  });

  test("a single string body is the value at path 0", () => {
    expect(trimAndConvertEmptyToNull("  hello  ")).toBe("hello");
    expect(trimAndConvertEmptyToNull("   ")).toBeNull();
    expect(trimAndConvertEmptyToNull("  hello  ", ["0"])).toBe("  hello  ");
  });

  test("other scalars pass through", () => {
    expect(trimAndConvertEmptyToNull(5)).toBe(5);
    expect(trimAndConvertEmptyToNull(null)).toBeNull();
    expect(trimAndConvertEmptyToNull(true)).toBe(true);
  });

  test("blank means what String.prototype.trim() strips", () => {
    expect(trimAndConvertEmptyToNull({ a: "  ﻿\t\n\r " })).toEqual({ a: null });
    expect(trimAndConvertEmptyToNull({ a: "\u0000x\u0000" })).toEqual({ a: "\u0000x\u0000" });
  });
});
