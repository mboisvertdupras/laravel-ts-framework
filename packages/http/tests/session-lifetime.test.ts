import { describe, expect, test } from "bun:test";
import { MemorySessionDriver, json, resolveSessionMaxAge } from "../src";
import { call, makeApp } from "./helpers";

// rust session_cookies_last_the_lifetime_unless_they_expire_on_close (Max-Age 120 minutes, none on close) and
// go middleware/session_test.go (SESSION_LIFETIME in minutes, no Max-Age when the session expires on close).
async function sessionApp(env: Record<string, unknown> = {}, sessionDriver?: MemorySessionDriver) {
  return makeApp(
    {
      web(web) {
        web.get("/remember", (ctx) => {
          ctx.session.put("note", "kept");
          return json({ ok: true });
        });
        web.get("/note", (ctx) => json({ note: ctx.session.get("note") ?? null }));
        web.get("/nothing", () => json({ ok: true }));
      },
    },
    { env, options: { sessionDriver } },
  );
}

const cookieOf = (res: Response): string | null => {
  const header = res.headers.get("set-cookie");
  return header ? header.split(";")[0]! : null;
};

describe("the session cookie lasts SESSION_LIFETIME minutes", () => {
  test("120 minutes by default", async () => {
    const app = await sessionApp();
    const res = await call(app, "GET", "/remember");
    const header = res.headers.get("set-cookie")!;
    expect(header).toContain("laravel_session=");
    expect(header).toContain("Max-Age=7200");
    expect(header).toContain("HttpOnly");
  });

  test("SESSION_LIFETIME is minutes, as a string or a number", async () => {
    for (const [value, seconds] of [["30", 1800], [45, 2700], ["1.5", 90]] as const) {
      const app = await sessionApp({ SESSION_LIFETIME: value });
      expect((await call(app, "GET", "/remember")).headers.get("set-cookie")).toContain(`Max-Age=${seconds}`);
    }
  });

  test("an unusable SESSION_LIFETIME falls back to 120 minutes", async () => {
    for (const value of ["", "soon", "0", "-5", "2h", "Infinity"]) {
      const app = await sessionApp({ SESSION_LIFETIME: value });
      expect((await call(app, "GET", "/remember")).headers.get("set-cookie")).toContain("Max-Age=7200");
    }
  });

  test("SESSION_EXPIRE_ON_CLOSE leaves the cookie without Max-Age or Expires", async () => {
    for (const value of [true, "true", "1", "yes", "ON"]) {
      const app = await sessionApp({ SESSION_EXPIRE_ON_CLOSE: value, SESSION_LIFETIME: "30" });
      const header = (await call(app, "GET", "/remember")).headers.get("set-cookie")!;
      expect(header).toContain("laravel_session=");
      expect(header).not.toContain("Max-Age");
      expect(header).not.toContain("Expires");
    }
    const kept = await sessionApp({ SESSION_EXPIRE_ON_CLOSE: "false" });
    expect((await call(kept, "GET", "/remember")).headers.get("set-cookie")).toContain("Max-Age=7200");
  });

  test("a driver-backed session cookie has it too", async () => {
    const app = await sessionApp({ SESSION_LIFETIME: "10" }, new MemorySessionDriver());
    expect((await call(app, "GET", "/remember")).headers.get("set-cookie")).toContain("Max-Age=600");
  });

  test("resolveSessionMaxAge", () => {
    expect(resolveSessionMaxAge({})).toBe(7200);
    expect(resolveSessionMaxAge(undefined)).toBe(7200);
    expect(resolveSessionMaxAge({ SESSION_LIFETIME: "60" })).toBe(3600);
    expect(resolveSessionMaxAge({ SESSION_EXPIRE_ON_CLOSE: "true" })).toBeUndefined();
  });
});

describe("the lifetime counts from the last request", () => {
  test("an unchanged session gets the same cookie back with a fresh Max-Age", async () => {
    for (const driver of [undefined, new MemorySessionDriver()]) {
      const app = await sessionApp({}, driver);
      const first = await call(app, "GET", "/remember");
      const cookie = cookieOf(first)!;

      const second = await call(app, "GET", "/note", { headers: { cookie } });
      expect(await second.json()).toEqual({ note: "kept" });
      const renewed = second.headers.get("set-cookie")!;
      expect(renewed.split(";")[0]).toBe(cookie);
      expect(renewed).toContain("Max-Age=7200");

      // The renewed cookie still opens the session.
      const third = await call(app, "GET", "/note", { headers: { cookie: cookieOf(second)! } });
      expect(await third.json()).toEqual({ note: "kept" });
    }
  });

  test("not with expire-on-close, and not for a visitor without a session cookie", async () => {
    const closing = await sessionApp({ SESSION_EXPIRE_ON_CLOSE: "true" });
    const cookie = cookieOf(await call(closing, "GET", "/remember"))!;
    expect((await call(closing, "GET", "/note", { headers: { cookie } })).headers.get("set-cookie")).toBeNull();

    const app = await sessionApp();
    expect((await call(app, "GET", "/nothing")).headers.get("set-cookie")).toBeNull();
  });
});
