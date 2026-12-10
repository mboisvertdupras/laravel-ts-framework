import { describe, expect, test } from "bun:test";
import { ValidationError } from "@laravel-ts/core";
import { inertia, inertiaMiddleware, json, redirect, securityHeadersMiddleware } from "../src";
import { call, makeApp } from "./helpers";

const BASELINE = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "SAMEORIGIN",
  "referrer-policy": "strict-origin-when-cross-origin",
};

function expectHeaders(res: Response, expected: Record<string, string> = BASELINE) {
  for (const [name, value] of Object.entries(expected)) {
    expect(res.headers.get(name)).toBe(value);
  }
}

async function webApp(options: Parameters<typeof securityHeadersMiddleware>[0] = {}, skipCsrf = true) {
  return makeApp(
    {
      web(web) {
        web.get("/page", () => inertia.render("Page", { n: 1 }));
        web.get("/ok", () => json({ ok: true }));
        web.get("/go", () => redirect.to("/ok"));
        web.post("/submit", () => json({ saved: true }));
        web.post("/invalid", () => {
          throw new ValidationError({ name: ["Name is required."] });
        });
        web.get("/boom", () => {
          throw new Error("boom");
        });
      },
      api(api) {
        api.get("/items", () => json({ items: [] }));
      },
    },
    {
      definition: { middleware: { web: [securityHeadersMiddleware(options), inertiaMiddleware()] } } as never,
      options: { skipCsrf },
    },
  );
}

// H-01: the headers belong on every response of the group, not only the ones the handler produced as a Response or json.
describe("securityHeadersMiddleware() covers every web response", () => {
  test("an Inertia page, as a visit and as a full document", async () => {
    const app = await webApp();
    const visit = await call(app, "GET", "/page", { headers: { "x-inertia": "true" } });
    expect(visit.status).toBe(200);
    expectHeaders(visit);
    const document = await call(app, "GET", "/page", { headers: { accept: "text/html" } });
    expect(document.status).toBe(200);
    expect(document.headers.get("content-type")).toContain("text/html");
    expectHeaders(document);
  });

  test("a redirect, and a redirect that validation produces", async () => {
    const app = await webApp();
    const go = await call(app, "GET", "/go");
    expect(go.status).toBe(303);
    expect(go.headers.get("location")).toBe("/ok");
    expectHeaders(go);

    const invalid = await call(app, "POST", "/invalid", { headers: { accept: "text/html", referer: "http://localhost/form" } });
    expect(invalid.status).toBe(303);
    expect(invalid.headers.get("location")).toBe("/form");
    expectHeaders(invalid);
  });

  test("a CSRF failure, a missing route, a wrong method and an unhandled error", async () => {
    const app = await webApp({}, false);
    const csrf = await call(app, "POST", "/submit", { headers: { accept: "application/json" } });
    expect(csrf.status).toBe(403);
    expect(csrf.headers.get("x-csrf-error")).toBe("token-mismatch");
    expectHeaders(csrf);

    const missing = await call(app, "GET", "/nope");
    expect(missing.status).toBe(404);
    expectHeaders(missing);

    const wrongMethod = await call(app, "DELETE", "/ok");
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toContain("GET");
    expectHeaders(wrongMethod);

    const boom = await call(app, "GET", "/boom");
    expect(boom.status).toBe(500);
    expectHeaders(boom);
  });

  test("the middleware's options reach those responses too: HSTS, Referrer-Policy, frame options", async () => {
    const app = await webApp({ hsts: true, frameOptions: "DENY", referrerPolicy: "no-referrer" });
    const expected = {
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
    };
    expectHeaders(await call(app, "GET", "/go"), expected);
    expectHeaders(await call(app, "GET", "/nope"), expected);
    expectHeaders(await call(app, "GET", "/page", { headers: { "x-inertia": "true" } }), expected);
  });

  test("a CSP nonce is substituted into the header on each of them", async () => {
    let issued = 0;
    const app = await webApp({
      contentSecurityPolicy: "default-src 'self'; style-src 'nonce-{nonce}'",
      cspNonce: () => `n${++issued}`,
    });
    const redirected = await call(app, "GET", "/go");
    expect(redirected.headers.get("content-security-policy")).toBe("default-src 'self'; style-src 'nonce-n1'");
    const page = await call(app, "GET", "/page", { headers: { "x-inertia": "true" } });
    expect(page.headers.get("content-security-policy")).toBe("default-src 'self'; style-src 'nonce-n2'");
    // No middleware ran for a missing route: the kernel still fills the placeholder with a fresh nonce.
    const missing = await call(app, "GET", "/nope");
    expect(missing.headers.get("content-security-policy")).toBe("default-src 'self'; style-src 'nonce-n3'");
  });

  test("a group that does not register it is left alone", async () => {
    const app = await webApp();
    const api = await call(app, "GET", "/api/items");
    expect(api.status).toBe(200);
    expect(api.headers.get("x-content-type-options")).toBeNull();
    const apiMissing = await call(app, "GET", "/api/nope");
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.headers.get("x-frame-options")).toBeNull();
  });

  test("it applies to the api group, 404 and 405 included, when registered there", async () => {
    const app = await makeApp(
      {
        api(api) {
          api.get("/items", () => json({ items: [] }));
        },
      },
      { definition: { middleware: { api: [securityHeadersMiddleware({ hsts: true })] } } as never },
    );
    const expected = { ...BASELINE, "strict-transport-security": "max-age=31536000; includeSubDomains" };
    expectHeaders(await call(app, "GET", "/api/items"), expected);
    expectHeaders(await call(app, "GET", "/api/nope"), expected);
    expectHeaders(await call(app, "POST", "/api/items"), expected);
    const web = await call(app, "GET", "/nope");
    expect(web.headers.get("x-content-type-options")).toBeNull();
  });
});
