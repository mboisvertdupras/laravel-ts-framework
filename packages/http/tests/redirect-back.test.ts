import { describe, expect, test } from "bun:test";
import { ValidationError } from "@tamarak/laravel-ts-core";
import { inertia, redirect, safeRedirectBack } from "../src";
import { call, makeApp } from "./helpers";

// go TestBackOnlyFollowsReferersOnTheApplicationsOrigin, rust redirects_back_ignore_referers_from_other_sites.
const ACCEPTED: ReadonlyArray<readonly [referer: string, location: string]> = [
  ["/", "/"],
  ["/posts?page=2#top", "/posts?page=2#top"],
  ["http://localhost/posts?page=2#top", "/posts?page=2#top"],
];

const REJECTED = [
  "http://evil.example/phish",
  "https://evil.example/phish",
  "http://localhost.evil.example/phish",
  "http://localhost@evil.example/phish",
  "http://localhost\\@evil.example/phish",
  "https://localhost/posts",
  "http://localhost:8080/posts",
  "//evil.example/phish",
  "/\\evil.example/phish",
  "/\t/evil.example/phish",
  "posts/edit",
  "javascript:alert(1)",
];

// `Request` refuses CR and LF in header values, but a runtime adapter might hand one through, so check the function directly.
const WITH_LINE_BREAKS = ["/\r/evil.example/phish", "/\n/evil.example/phish"];

const request = (referer?: string) =>
  new Request("http://localhost/theme/dark", { headers: referer === undefined ? {} : { referer } });

describe("safeRedirectBack", () => {
  for (const [referer, location] of ACCEPTED) {
    test(`follows ${JSON.stringify(referer)}`, () => {
      expect(safeRedirectBack(request(referer), "/fallback")).toBe(location);
    });
  }

  for (const referer of REJECTED) {
    test(`ignores ${JSON.stringify(referer)}`, () => {
      expect(safeRedirectBack(request(referer), "/fallback")).toBe("/fallback");
    });
  }

  for (const referer of WITH_LINE_BREAKS) {
    test(`ignores ${JSON.stringify(referer)}`, () => {
      const fake = {
        url: "http://localhost/theme/dark",
        headers: { get: (name: string) => (name === "referer" ? referer : null) },
      } as unknown as Request;
      expect(safeRedirectBack(fake, "/fallback")).toBe("/fallback");
    });
  }

  test("uses the fallback without a referer", () => {
    expect(safeRedirectBack(request(), "/fallback")).toBe("/fallback");
  });
});

describe("redirect.back() through the kernel", () => {
  const routes = {
    web(web: any) {
      web.post("/back", () => redirect.back("/safe-default"));
      web.put("/inertia-back", () => redirect.back("/safe-default"));
      web.post("/inertia-page", () => inertia.render("Home", {}));
      web.post("/invalid", () => {
        throw new ValidationError({ email: ["Required."] });
      });
    },
  };

  test("a plain redirect.back() follows accepted referers and ignores the rest", async () => {
    const app = await makeApp(routes);
    for (const [referer, location] of ACCEPTED) {
      const res = await call(app, "POST", "/back", { headers: { referer } });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(location);
    }
    for (const referer of REJECTED) {
      const res = await call(app, "POST", "/back", { headers: { referer } });
      expect(res.headers.get("location")).toBe("/safe-default");
    }
  });

  test("an Inertia visit goes back through the same check", async () => {
    const app = await makeApp(routes);
    const good = await call(app, "PUT", "/inertia-back", { headers: { "x-inertia": "true", referer: "/posts?page=2" } });
    expect(good.status).toBe(303);
    expect(good.headers.get("location")).toBe("/posts?page=2");

    for (const referer of REJECTED) {
      const res = await call(app, "PUT", "/inertia-back", { headers: { "x-inertia": "true", referer } });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/safe-default");
    }
  });

  test("a failed validation redirects back only to accepted referers (otherwise to /)", async () => {
    const app = await makeApp(routes);
    const good = await call(app, "POST", "/invalid", { headers: { referer: "/sign-up", accept: "text/html" } });
    expect(good.status).toBe(303);
    expect(good.headers.get("location")).toBe("/sign-up");

    for (const referer of REJECTED) {
      const res = await call(app, "POST", "/invalid", { headers: { referer, accept: "text/html" } });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("/");
    }
  });
});
