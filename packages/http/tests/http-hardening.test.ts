import { describe, expect, test } from "bun:test";
import { FakeClock, MemoryCacheStore, bootApp, defineApp, defineInput, minutes, seconds } from "@tamarak/laravel-ts-core";
import {
  HeadManager,
  MemorySessionDriver,
  corsMiddleware,
  createHttpApplication,
  defineLayout,
  isPrefetchRequest,
  clientIp,
  json,
  rawHtml,
  redirect,
  securityHeadersMiddleware,
  view,
} from "../src";

describe("HTTP Production Hardening: Multipart Uploads, CORS, Security Headers, Signed Middleware, Views", () => {
  test("multipart/form-data upload, CORS preflight, security headers, signed middleware & CacheStore rate limiter", async () => {
    const clock = new FakeClock(new Date("2026-12-08T12:00:00.000Z"));
    const sharedCache = new MemoryCacheStore(clock);

    const UploadInput = defineInput({
      authorize: "anyone",
      schema: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          types: undefined as unknown as { input: { label: string }; output: { label: string } },
          validate(val: unknown) {
            const o = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
            if (typeof o.label !== "string" || !o.label) {
              return { issues: [{ message: "Label required", path: ["label"] }] };
            }
            return { value: { label: o.label } };
          },
        },
      },
    });

    const appDef = defineApp({
      env: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          types: undefined as unknown as { input: Record<string, unknown>; output: Record<string, unknown> },
          validate: (v: unknown) => ({ value: (v && typeof v === "object" ? v : {}) as Record<string, unknown> }),
        },
      },
      schema: {},
      services: () => ({}),
      middleware: {
        api: [corsMiddleware({ origins: "https://app.example.com", credentials: true }), securityHeadersMiddleware({ hsts: true })],
        web: [securityHeadersMiddleware()],
      },
      rateLimiters: {
        strict: () => ({ limit: 2, window: minutes(1) }),
      },
      routes: {
        api(api) {
          api.post("/upload", async (ctx) => {
            const input = await ctx.validate(UploadInput);
            const file = ctx.file("avatar");
            if (!file) return json({ error: "missing file" }, 400);
            return json({
              label: input.label,
              name: file.originalName,
              ext: file.extension(),
              mime: file.mimeType,
              text: await file.text(),
            });
          });

          api.get("/signed-ping", (ctx) => json({ ok: true, at: ctx.clock.now().toISOString() }))
            .middleware("signed");

          api.get("/limited", () => json({ ok: true })).middleware("throttle:strict");
        },
        web(web) {
          web.get("/view-demo", () => {
            const head = new HeadManager()
              .title("Dashboard <Unsafe>")
              .meta("description", 'Quoted "meta"')
              .canonical("https://laravel.ts/dashboard");
            const layout = defineLayout((body, h) => `<section>${h}${body}</section>`);
            return view("<p>Hi {{ user }} {{{ badge }}}</p>", {
              user: "<script>alert(1)</script>",
              badge: rawHtml("<b>PRO</b>"),
            }, { head, layout });
          });
        },
      },
    });

    const booted = await bootApp(appDef, { name: "test", env: {}, db: {}, clock, cache: sharedCache });
    const http = createHttpApplication(booted);

    // CORS preflight OPTIONS -> 204 with allow headers
    const preflight = await http.fetch(
      new Request("http://localhost/api/upload", {
        method: "OPTIONS",
        headers: { origin: "https://app.example.com" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");

    // Multipart upload parsing File + text field
    const fd = new FormData();
    fd.set("label", "Profile Photo");
    fd.set("avatar", new File(["PNG_DATA"], "avatar.png", { type: "image/png" }));
    const uploadRes = await http.fetch(new Request("http://localhost/api/upload", { method: "POST", body: fd }));
    expect(uploadRes.status).toBe(200);
    expect(await uploadRes.json()).toEqual({
      label: "Profile Photo",
      name: "avatar.png",
      ext: "png",
      mime: "image/png",
      text: "PNG_DATA",
    });
    expect(uploadRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(uploadRes.headers.get("strict-transport-security")).toContain("max-age=31536000");

    // "signed" middleware passes valid URL and rejects tampered / expired URLs
    const signedUrl = await http.signedUrl("/api/signed-ping?user=5", { expiresIn: seconds(60) });
    expect((await http.fetch(new Request(`http://localhost${signedUrl}`))).status).toBe(200);
    expect((await http.fetch(new Request(`http://localhost${signedUrl}&tamper=1`))).status).toBe(403);
    clock.travel(seconds(61));
    expect((await http.fetch(new Request(`http://localhost${signedUrl}`))).status).toBe(403);

    // Distributed CacheStore-backed RateLimiter shared across two separate BootedApps
    const booted2 = await bootApp(appDef, { name: "test-node-2", env: {}, db: {}, clock, cache: sharedCache });
    const http2 = createHttpApplication(booted2);
    expect((await http.fetch(new Request("http://localhost/api/limited"))).status).toBe(200);
    expect((await http2.fetch(new Request("http://localhost/api/limited"))).status).toBe(200);
    expect((await http.fetch(new Request("http://localhost/api/limited"))).status).toBe(429);

    // View + HeadManager XSS escaping
    const viewRes = await http.fetch(new Request("http://localhost/view-demo"));
    expect(viewRes.status).toBe(200);
    const htmlBody = await viewRes.text();
    expect(htmlBody).toContain("<title>Dashboard &lt;Unsafe&gt;</title>");
    expect(htmlBody).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(htmlBody).toContain("<b>PRO</b>");
  });

  test("v0.3.0 hardening: 403 CSRF, GET/HEAD fallbacks, API 404/405 JSON, session minting, safe back(), og:image, prefetch, clientIp, CSP nonce", async () => {
    const clock = new FakeClock(new Date("2026-12-08T12:00:00.000Z"));
    const sessionDriver = new MemorySessionDriver();
    let fallbackHit = 0;

    const appDef = defineApp({
      env: {
        "~standard": {
          version: 1 as const,
          vendor: "test",
          types: undefined as unknown as { input: Record<string, unknown>; output: Record<string, unknown> },
          validate: (v: unknown) => ({ value: (v && typeof v === "object" ? v : {}) as Record<string, unknown> }),
        },
      },
      schema: {},
      services: () => ({}),
      middleware: {
        web: [
          securityHeadersMiddleware({
            contentSecurityPolicy: "default-src 'self'; style-src 'nonce-{nonce}'",
            cspNonce: () => "nonce-xyz-123",
          }),
        ],
      },
      routes: {
        web(web) {
          web.get("/ok", () => json({ ok: true }));
          web.post("/submit", () => json({ saved: true }));
          web.post("/go-back", () => redirect.back("/safe-default"));
          web.get("/boom", () => {
            throw new Error("boom");
          });
          web.fallback((ctx) => {
            fallbackHit++;
            return json({ fallback: ctx.params.fallback }, 404);
          });
        },
        api(api) {
          api.get("/items", () => json({ items: [] }));
        },
      },
    });

    const booted = await bootApp(appDef, { name: "test", env: {}, db: {}, clock });
    const http = createHttpApplication(booted, { sessionDriver });

    // 1. CSRF mismatch -> 403 + X-CSRF-Error: token-mismatch
    const csrfFail = await http.fetch(
      new Request("http://localhost/submit", { method: "POST", headers: { accept: "application/json" } }),
    );
    expect(csrfFail.status).toBe(403);
    expect(csrfFail.headers.get("x-csrf-error")).toBe("token-mismatch");

    // Mint fresh session cookie when store has no entry for an incoming session cookie
    const seedDriver = new MemorySessionDriver();
    const s1 = await (await import("../src")).SessionStore.fromCookie(booted.appKey, undefined, seedDriver);
    s1.put("init", true);
    const seedHeader = await s1.toSetCookieHeader(booted.appKey, clock.unixSeconds());
    const seedCookie = seedHeader.split(";")[0]!;
    // sessionDriver does NOT have s1.id -> must mint a new session ID and emit Set-Cookie
    const mintedRes = await http.fetch(
      new Request("http://localhost/ok", { headers: { cookie: seedCookie } }),
    );
    expect(mintedRes.status).toBe(200);
    const setCookieHeader = mintedRes.headers.get("set-cookie");
    expect(setCookieHeader).toContain("laravel_session=");
    expect(setCookieHeader).not.toContain(seedCookie);

    // Built-in HTML error page carries CSP nonce
    const htmlCsrfFail = await http.fetch(
      new Request("http://localhost/submit", {
        method: "POST",
        headers: { accept: "text/html" },
      }),
    );
    expect(htmlCsrfFail.status).toBe(403);
    expect(htmlCsrfFail.headers.get("x-csrf-error")).toBe("token-mismatch");
    expect(await htmlCsrfFail.text()).toContain('<style nonce="nonce-xyz-123">');

    // 2. Fallback handles GET/HEAD only; POST to unknown route -> 404 without hitting fallback or CSRF
    const getFallback = await http.fetch(new Request("http://localhost/unknown-page"));
    expect(getFallback.status).toBe(404);
    expect(await getFallback.json()).toEqual({ fallback: "unknown-page" });
    expect(fallbackHit).toBe(1);

    const postMissing = await http.fetch(new Request("http://localhost/unknown-page", { method: "POST" }));
    expect(postMissing.status).toBe(404);
    expect(fallbackHit).toBe(1);

    // 3. Auto API JSON 404 fallback & JSON 405
    const api404 = await http.fetch(new Request("http://localhost/api/does-not-exist"));
    expect(api404.status).toBe(404);
    expect(await api404.json()).toEqual({ message: "Not Found" });
    expect(api404.headers.get("set-cookie")).toBeNull();

    const api405 = await http.fetch(new Request("http://localhost/api/items", { method: "DELETE" }));
    expect(api405.status).toBe(405);
    expect(api405.headers.get("allow")).toContain("GET");
    expect(await api405.json()).toEqual({ message: "Method Not Allowed" });

    // 4. redirect.back ignores cross-origin Referer and allows same-origin Referer
    const httpNoCsrf = createHttpApplication(booted, { sessionDriver, skipCsrf: true });
    const crossOriginBack = await httpNoCsrf.fetch(
      new Request("http://localhost/go-back", {
        method: "POST",
        headers: { referer: "https://evil.example/phish" },
      }),
    );
    expect(crossOriginBack.status).toBe(303);
    expect(crossOriginBack.headers.get("location")).toBe("/safe-default");

    const sameOriginBack = await httpNoCsrf.fetch(
      new Request("http://localhost/go-back", {
        method: "POST",
        headers: { referer: "http://localhost/posts?page=2#top" },
      }),
    );
    expect(sameOriginBack.status).toBe(303);
    expect(sameOriginBack.headers.get("location")).toBe("/posts?page=2#top");

    // 5. Custom errors.render intercepts TokenMismatchError for Inertia visits
    const httpCustomErr = createHttpApplication(booted, {
      sessionDriver,
      errors: {
        render(err, req) {
          if (err instanceof Error && err.name === "TokenMismatchError" && req.headers.get("x-inertia") === "true") {
            return redirect.back("/login", 303, { status: "Expired" });
          }
          return null;
        },
      },
    });
    const inertiaExpired = await httpCustomErr.fetch(
      new Request("http://localhost/submit", {
        method: "POST",
        headers: { "x-inertia": "true", referer: "http://localhost/form" },
      }),
    );
    expect(inertiaExpired.status).toBe(303);
    expect(inertiaExpired.headers.get("location")).toBe("/form");

    // 6. HeadManager og:image replacement
    const head = new HeadManager()
      .meta("og:image", "https://example.test/old.png")
      .property("og:image", "https://example.test/new.png");
    const renderedHead = head.renderHtml();
    expect(renderedHead).not.toContain("old.png");
    expect(renderedHead).toContain('property="og:image" content="https://example.test/new.png"');

    // 7. isPrefetchRequest & clientIp
    expect(isPrefetchRequest(new Request("http://localhost/", { headers: { "sec-purpose": "prefetch;anonymous-client-ip" } }))).toBe(true);
    expect(isPrefetchRequest(new Request("http://localhost/", { headers: { "sec-purpose": "navigate, prefetch" } }))).toBe(true);
    expect(isPrefetchRequest(new Request("http://localhost/", { headers: { "sec-purpose": "prerender" } }))).toBe(false);

    const xffReq = new Request("http://localhost/", {
      headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.5, 10.0.0.2" },
    });
    expect(clientIp(xffReq, "*")).toBe("10.0.0.2");
    expect(clientIp(xffReq, ["10.0.0.2"])).toBe("203.0.113.5");
  });
});
