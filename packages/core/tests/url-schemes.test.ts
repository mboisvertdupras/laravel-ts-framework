import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { rules, validateWithStandardSchema, ValidationError } from "../src";

async function errorsOf(schema: z.ZodType, input: unknown): Promise<Record<string, string[]>> {
  try {
    await validateWithStandardSchema(schema as never, input as never);
    return {};
  } catch (error) {
    if (error instanceof ValidationError) return error.errors as Record<string, string[]>;
    throw error;
  }
}

// V-2 (user decision): rust validation-addresses.json / go url cases: `url` defaults to http and https.
describe("rules.url() allows http and https unless told otherwise", () => {
  const field = z.object({ contact: rules.url("Contact address") });
  const message = "The Contact address field must be a valid URL.";

  test("http and https pass in any case; other schemes fail", async () => {
    for (const value of ["http://example.com", "https://example.com/a?b=c#d", "HTTPS://localhost", "Http://example.com"]) {
      expect(await errorsOf(field, { contact: value })).toEqual({});
    }
    for (const value of ["ftp://example.com/file", "foo://example.com", "file://example.com/path", "javascript://x/%0aalert(1)"]) {
      expect(await errorsOf(field, { contact: value })).toEqual({ contact: [message] });
    }
  });

  test("`schemes` replaces the default list, case-insensitively", async () => {
    const httpsOnly = z.object({ contact: rules.url("Contact address", { schemes: ["https"] }) });
    expect(await errorsOf(httpsOnly, { contact: "https://example.com" })).toEqual({});
    expect(await errorsOf(httpsOnly, { contact: "HTTPS://localhost" })).toEqual({});
    expect(await errorsOf(httpsOnly, { contact: "http://example.com" })).toEqual({ contact: [message] });

    const ftp = z.object({ contact: rules.url("Contact address", { schemes: ["FTP", "foo"] }) });
    expect(await errorsOf(ftp, { contact: "ftp://example.com/file" })).toEqual({});
    expect(await errorsOf(ftp, { contact: "foo://example.com" })).toEqual({});
    expect(await errorsOf(ftp, { contact: "https://example.com" })).toEqual({ contact: [message] });
  });

  test("an empty `schemes` list means the default, not nothing", async () => {
    const schema = z.object({ contact: rules.url("Contact address", { schemes: [] }) });
    expect(await errorsOf(schema, { contact: "https://example.com" })).toEqual({});
    expect(await errorsOf(schema, { contact: "ftp://example.com" })).toEqual({ contact: [message] });
  });
});
