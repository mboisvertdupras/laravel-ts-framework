import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import {
  CsrfMismatchError,
  Decimal,
  FakeClock,
  FakeHttp,
  Num,
  Str,
  TokenMismatchError,
  createSignedUrl,
  minutes,
  redactUrl,
  rules,
  verifySignedUrl,
} from "../src";

describe("@tamarak/laravel-ts-core v0.3.0 Parity", () => {
  test("TokenMismatchError returns 403 and X-CSRF-Error: token-mismatch (aliased as CsrfMismatchError)", () => {
    const err = new TokenMismatchError();
    expect(err.status).toBe(403);
    expect(err.headers["x-csrf-error"]).toBe("token-mismatch");
    expect(new CsrfMismatchError()).toBeInstanceOf(TokenMismatchError);
  });

  test("createSignedUrl and verifySignedUrl preserve query parameters and #fragment", async () => {
    const clock = new FakeClock(new Date("2026-12-08T12:00:00.000Z"));
    const key = "signed-url-test-key-minimum-32chars";

    const signedRel = await createSignedUrl(key, clock, "/posts/42?tab=comments#reply-9", {
      expiresIn: minutes(10),
    });
    expect(signedRel).toContain("tab=comments");
    expect(signedRel).toContain("#reply-9");
    expect(await verifySignedUrl(key, clock, `https://app.test${signedRel}`)).toBe(true);

    const signedAbs = await createSignedUrl(key, clock, "/docs?lang=ts#section-2", {
      baseUrl: "https://laravel.ts",
      expiresIn: minutes(5),
    });
    expect(signedAbs.endsWith("#section-2")).toBe(true);
    expect(await verifySignedUrl(key, clock, signedAbs)).toBe(true);
    expect(await verifySignedUrl(key, clock, signedAbs.replace("lang=ts", "lang=go"))).toBe(false);
  });

  test("validation rules: empty host label rejection, extensions normalization, Decimal/bigint comparison", () => {
    // rules.url rejects empty labels
    expect(rules.url().safeParse("https://laravel.ts/docs").success).toBe(true);
    expect(rules.url().safeParse("https://example..com").success).toBe(false);
    expect(rules.url().safeParse("https://.example.com").success).toBe(false);
    // A single trailing dot is a valid absolute host (rust-framework validation-addresses.json, #759: errors {}).
    expect(rules.url().safeParse("https://example.com.").success).toBe(true);
    expect(rules.url().safeParse("https://example.com..").success).toBe(false);

    // rules.extensions strips leading dots and rejects empty config/ext
    const imgRule = rules.extensions([".PNG", "jpg"]);
    expect(imgRule.safeParse("photo.png").success).toBe(true);
    expect(imgRule.safeParse({ originalName: "HERO.JPG" }).success).toBe(true);
    expect(imgRule.safeParse("readme").success).toBe(false);
    expect(imgRule.safeParse("dot.").success).toBe(false);
    expect(rules.extensions(["", "png"]).safeParse("a.png").success).toBe(false);

    // Decimal zero formatting & comparison against strings
    expect(Decimal.fromString("0.00", 2).toString()).toBe("0.00");
    expect(Decimal.fromString("0", 0).toString()).toBe("0");

    const schema = z
      .object({
        total: z.custom<Decimal>(),
        total_confirmation: z.string(),
        expected: z.string(),
        different_val: z.string(),
        big: z.bigint(),
        big_copy: z.string(),
      })
      .superRefine(rules.confirmed("total"))
      .superRefine(rules.same("expected", "total"))
      .superRefine(rules.different("different_val", "total"))
      .superRefine(rules.same("big_copy", "big"));

    expect(
      schema.safeParse({
        total: Decimal.fromString("12.50", 2),
        total_confirmation: "12.50",
        expected: "12.50",
        different_val: "99.00",
        big: 9007199254740993n,
        big_copy: "9007199254740993",
      }).success,
    ).toBe(true);

    expect(
      schema.safeParse({
        total: Decimal.fromString("12.50", 2),
        total_confirmation: "12.51",
        expected: "12.50",
        different_val: "12.50",
        big: 9007199254740993n,
        big_copy: "9007199254740993",
      }).success,
    ).toBe(false);
  });

  test("Str acronym plural/singular and Num rounding rollover & negative-zero prevention", () => {
    expect(Str.plural("URL")).toBe("URLs");
    expect(Str.plural("API")).toBe("APIs");
    expect(Str.plural("KEY")).toBe("KEYs");
    expect(Str.plural("UserID")).toBe("UserIDs");
    expect(Str.singular("URLs")).toBe("URL");
    expect(Str.singular("APIs")).toBe("API");
    expect(Str.singular("UserIDs")).toBe("UserID");

    expect(Num.fileSize(1023.99 * 1024, 1)).toBe("1 MB");
    expect(Num.abbreviate(999.99, 1)).toBe("1K");
    expect(Num.forHumans(999_999, 1)).toBe("1 million");
    expect(Num.abbreviate(-0.001, 1)).toBe("0");
    expect(Num.percentage(-0.001, 1)).toBe("0.0%");
    expect(Num.format(-0.0001, { maximumFractionDigits: 2 })).toBe("0");
  });

  test("HttpClient.redactUrl strips secret webhook paths on responses and errors", async () => {
    const clock = new FakeClock();
    const fake = new FakeHttp(clock);
    fake.stub("https://hooks.slack.com/*", { status: 400, body: { ok: false } });

    const secretUrl = "https://hooks.slack.com/services/T000/B000/SECRET_TOKEN";
    expect(redactUrl(secretUrl)).toBe("https://hooks.slack.com/[redacted]");

    const res = await fake.asClient().redactUrl().post(secretUrl, { text: "hi" });
    expect(res.url).toBe("https://hooks.slack.com/[redacted]");
    expect(() => res.throw()).toThrow("https://hooks.slack.com/[redacted]");
    try {
      res.throw();
    } catch (err) {
      expect((err as Error).message).not.toContain("SECRET_TOKEN");
    }
  });
});
