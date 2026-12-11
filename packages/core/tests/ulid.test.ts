import { describe, expect, test } from "bun:test";
import { FakeClock, Str, seconds } from "../src";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** The milliseconds a ULID's first 10 characters hold. */
const decodeTime = (ulid: string) => [...ulid.slice(0, 10)].reduce((ms, c) => ms * 32 + ALPHABET.indexOf(c), 0);

// rust/go: ULIDs are lowercase by default (str.ULID, factory Faker.ULID, Laravel's HasUlids).
describe("Str.ulid", () => {
  test("is 26 lowercase Crockford base32 characters starting 0-7", () => {
    for (let i = 0; i < 500; i++) {
      expect(Str.ulid()).toMatch(/^[0-7][0-9a-hjkmnp-tv-z]{25}$/);
    }
  });

  test("its time part decodes to the time it was made", () => {
    const before = Date.now();
    const id = Str.ulid();
    const ms = decodeTime(id);
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(Date.now());
  });

  test("uses the clock it is given, and sorts by time", () => {
    const clock = new FakeClock(new Date("2026-01-01T00:00:00.123Z"));
    const first = Str.ulid(clock);
    clock.travel(seconds(1));
    const second = Str.ulid(clock);

    expect(decodeTime(first)).toBe(Date.parse("2026-01-01T00:00:00.123Z"));
    expect(first.startsWith("01kdvdna3v")).toBe(true); // go TestFakeNumbersTimes...: the same instant
    expect(decodeTime(second)).toBe(Date.parse("2026-01-01T00:00:01.123Z"));
    expect(first < second).toBe(true);
    expect(Str.ulid(clock)).not.toBe(Str.ulid(clock));
  });
});
