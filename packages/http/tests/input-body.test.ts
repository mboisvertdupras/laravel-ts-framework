import { describe, expect, test } from "bun:test";
import { defineInput } from "@tamarak/laravel-ts-core";
import { json } from "../src";
import { call, makeApp } from "./helpers";

const anything = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    types: undefined as unknown as { input: unknown; output: unknown },
    validate: (value: unknown) => ({ value }),
  },
};

describe("defineInput normalization of JSON bodies", () => {
  const Plain = defineInput({ authorize: "anyone", schema: anything });
  const Excepting = defineInput({ authorize: "anyone", schema: anything, exceptTrim: ["0.sku", "*.note"] });

  async function app() {
    return makeApp({
      api(api) {
        api.post("/plain", async (ctx) => json({ body: await ctx.validate(Plain) }));
        api.post("/excepting", async (ctx) => json({ body: await ctx.validate(Excepting) }));
      },
    });
  }

  const post = async (path: string, body: unknown) => {
    const res = await call(await app(), "POST", path, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return ((await res.json()) as { body: unknown }).body;
  };

  // rust json_lists_pass_through_the_input_middleware, go TestJSONBodiesOfAnyShapeAreTrimmedAndConverted.
  test("a top-level list is trimmed and blanks become null", async () => {
    expect(await post("/api/plain", [{ sku: "  A  " }, { sku: "B ", note: "" }])).toEqual([
      { sku: "A" },
      { sku: "B", note: null },
    ]);
  });

  test("a top-level string is trimmed, and a blank one becomes null", async () => {
    expect(await post("/api/plain", "  hello  ")).toBe("hello");
    expect(await post("/api/plain", "   ")).toBeNull();
  });

  // rust json_list_transforms_respect_except_paths..., go TestJSONBodiesOfAnyShapeAreTrimmedAndConverted
  // (TrimStrings{Except: "0.sku", "*.note"}). `exceptTrim` leaves a path exactly as submitted, so unlike the
  // two upstream middleware it also keeps a blank `note` as "" instead of converting it to null.
  test("exceptTrim paths apply to list items by index and wildcard", async () => {
    expect(
      await post("/api/excepting", [
        { sku: "  A  ", note: "" },
        { sku: "  B  ", note: "  hi  " },
      ]),
    ).toEqual([
      { sku: "  A  ", note: "" },
      { sku: "B", note: "  hi  " },
    ]);
  });

  test("a form body and a JSON object body still work", async () => {
    expect(await post("/api/plain", { a: "  x  ", b: { c: " " } })).toEqual({ a: "x", b: { c: null } });
  });
});
