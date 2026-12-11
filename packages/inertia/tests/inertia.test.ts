import { describe, expect, test } from "bun:test";
import {
  InertiaDevtoolsRecorder,
  inertia,
  matchesHostPattern,
  parseDevtoolsHosts,
  renderViteTags,
  resolveInertiaResponse,
} from "../src";

describe("Suite 8: Inertia v3 & Vite Plus Protocol", () => {
  test("returns 409 Conflict with X-Inertia-Location on asset version mismatch", async () => {
    const payload = inertia.render("Posts/Index", { count: 10 });
    const req = new Request("http://localhost/posts?page=2", {
      headers: {
        "x-inertia": "true",
        "x-inertia-version": "old-hash",
      },
    });

    const res = await resolveInertiaResponse({
      payload,
      request: req,
      url: new URL(req.url),
      config: { version: "new-hash" },
    });

    expect(res.status).toBe(409);
    expect(res.headers.get("x-inertia-location")).toBe("/posts?page=2");
  });

  test("handles deferred, optional, and always props across initial and partial reloads", async () => {
    let deferredEvaluations = 0;
    let optionalEvaluations = 0;

    const makePayload = () =>
      inertia.render("Dashboard", {
        summary: { users: 42 },
        analytics: inertia.defer(() => {
          deferredEvaluations++;
          return { views: 999 };
        }, "metrics"),
        heavyReport: inertia.optional(() => {
          optionalEvaluations++;
          return { rows: [1, 2, 3] };
        }),
        appVersion: inertia.always("0.1.0"),
      });

    // 1. Initial Inertia visit omits deferred/optional values and exposes deferredProps metadata
    const initialReq = new Request("http://localhost/dashboard", {
      headers: { "x-inertia": "true", "x-inertia-version": "v1" },
    });
    const initialRes = await resolveInertiaResponse({
      payload: makePayload(),
      request: initialReq,
      url: new URL(initialReq.url),
      config: { version: "v1" },
    });
    const initialPage = (await initialRes.json()) as {
      component: string;
      props: Record<string, unknown>;
      deferredProps?: Record<string, string[]>;
    };

    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get("x-inertia")).toBe("true");
    expect(initialPage.props.summary).toEqual({ users: 42 });
    expect(initialPage.props.appVersion).toBe("0.1.0");
    expect(initialPage.props.analytics).toBeUndefined();
    expect(initialPage.props.heavyReport).toBeUndefined();
    expect(initialPage.deferredProps).toEqual({ metrics: ["analytics"] });
    expect(deferredEvaluations).toBe(0);
    expect(optionalEvaluations).toBe(0);

    // 2. Partial reload requesting analytics + heavyReport evaluates them lazily and keeps always props
    const partialReq = new Request("http://localhost/dashboard", {
      headers: {
        "x-inertia": "true",
        "x-inertia-version": "v1",
        "x-inertia-partial-component": "Dashboard",
        "x-inertia-partial-data": "analytics,heavyReport",
      },
    });
    const partialRes = await resolveInertiaResponse({
      payload: makePayload(),
      request: partialReq,
      url: new URL(partialReq.url),
      config: { version: "v1" },
    });
    const partialPage = (await partialRes.json()) as {
      props: Record<string, unknown>;
      deferredProps?: Record<string, string[]>;
    };

    expect(partialPage.props.summary).toBeUndefined();
    expect(partialPage.props.analytics).toEqual({ views: 999 });
    expect(partialPage.props.heavyReport).toEqual({ rows: [1, 2, 3] });
    expect(partialPage.props.appVersion).toBe("0.1.0");
    expect(partialPage.deferredProps).toBeUndefined();
    expect(deferredEvaluations).toBe(1);
    expect(optionalEvaluations).toBe(1);
  });

  test("injects Vite Plus dev and production manifest tags and supports SSR", async () => {
    const devTags = renderViteTags({
      devServerUrl: "http://localhost:5173",
      entry: "resources/js/app.tsx",
    });
    expect(devTags).toContain("http://localhost:5173/@vite/client");
    expect(devTags).toContain("http://localhost:5173/resources/js/app.tsx");

    const prodTags = renderViteTags({
      entry: "resources/js/app.tsx",
      manifest: {
        "resources/js/app.tsx": {
          file: "assets/app-abc123.js",
          css: ["assets/app-def456.css"],
          isEntry: true,
        },
      },
    });
    expect(prodTags).toContain('href="/build/assets/app-def456.css"');
    expect(prodTags).toContain('src="/build/assets/app-abc123.js"');

    const req = new Request("http://localhost/");
    const ssrRes = await resolveInertiaResponse({
      payload: inertia.render("Welcome", { greeting: "Hi" }),
      request: req,
      url: new URL(req.url),
      config: {
        vite: {
          entry: "resources/js/app.tsx",
          manifest: {
            "resources/js/app.tsx": { file: "assets/app-abc123.js", isEntry: true },
          },
        },
        async ssr(page) {
          return {
            head: [`<meta name="x-ssr" content="${page.component}">`],
            body: `<div id="app"><h1>SSR:${page.props.greeting}</h1></div>`,
          };
        },
      },
    });

    const htmlText = await ssrRes.text();
    expect(htmlText).toContain('<meta name="x-ssr" content="Welcome">');
    expect(htmlText).toContain("<h1>SSR:Hi</h1>");
    expect(htmlText).toContain('src="/build/assets/app-abc123.js"');
  });

  test("persists clearHistory and preserveFragment across redirects until next render and records DevTools only on local loopback", async () => {
    const bag = new Map<string, unknown>();
    const session = {
      put: (k: string, v: unknown) => {
        bag.set(k, v);
      },
      pull: <T = unknown>(k: string) => {
        const val = bag.get(k) as T | undefined;
        bag.delete(k);
        return val;
      },
    };

    inertia.clearHistory(session);
    inertia.preserveFragment(session);

    const recorder = new (await import("../src")).InertiaDevtoolsRecorder();
    const res1 = await resolveInertiaResponse({
      payload: inertia.render("Login", { ok: true }),
      request: new Request("http://localhost/login", { headers: { "x-inertia": "true" } }),
      url: new URL("http://localhost/login"),
      session,
      appEnv: "local",
      routePath: "/login",
      config: { encryptHistory: true, devtools: true, devtoolsRecorder: recorder },
    });
    const page1 = (await res1.json()) as {
      encryptHistory?: boolean;
      clearHistory?: boolean;
      preserveFragment?: boolean;
    };
    expect(page1.encryptHistory).toBe(true);
    expect(page1.clearHistory).toBe(true);
    expect(page1.preserveFragment).toBe(true);
    expect(recorder.entries()).toHaveLength(1);
    expect(recorder.entries()[0]!.route).toBe("/login");

    // Consumed once -> omitted on next render
    const res2 = await resolveInertiaResponse({
      payload: inertia.render("Home", {}),
      request: new Request("http://localhost/", { headers: { "x-inertia": "true" } }),
      url: new URL("http://localhost/"),
      session,
      appEnv: "production",
      config: { devtools: true, devtoolsRecorder: recorder },
    });
    const page2 = (await res2.json()) as {
      clearHistory?: boolean;
      preserveFragment?: boolean;
    };
    expect(page2.clearHistory).toBeUndefined();
    expect(page2.preserveFragment).toBeUndefined();
    // Non-local env does not record
    expect(recorder.entries()).toHaveLength(1);

    // Non-loopback host in local env does not record
    await resolveInertiaResponse({
      payload: inertia.render("Home", {}),
      request: new Request("https://staging.example.com/", { headers: { "x-inertia": "true" } }),
      url: new URL("https://staging.example.com/"),
      appEnv: "local",
      config: { devtools: true, devtoolsRecorder: recorder },
    });
    expect(recorder.entries()).toHaveLength(1);
  });

  // rust devtools_records_listed_hosts_from_any_address, go TestInertiaDevToolsRecordsListedHostsFromAnyAddress.
  describe("INERTIA_DEVTOOLS_HOSTS", () => {
    const recordsOn = async (
      origin: string,
      devtoolsHosts: string | readonly string[] | undefined,
      options: { appEnv?: string; devtools?: boolean } = {},
    ) => {
      const recorder = new InertiaDevtoolsRecorder();
      await resolveInertiaResponse({
        payload: inertia.render("Settings", { name: "Avery" }),
        request: new Request(`${origin}/settings`, { headers: { "x-inertia": "true" } }),
        url: new URL(`${origin}/settings`),
        appEnv: options.appEnv ?? "local",
        devtoolsHosts,
        config: { devtools: options.devtools ?? true, devtoolsRecorder: recorder },
      });
      return recorder.entries().length === 1;
    };

    test("records on a listed wildcard host from any address, and not on lookalikes", async () => {
      expect(await recordsOn("https://dev.tunnel.test", "*.tunnel.test")).toBe(true);
      expect(await recordsOn("https://a.b.tunnel.test", "*.tunnel.test")).toBe(true);
      expect(await recordsOn("https://tunnel.test.example", "*.tunnel.test")).toBe(false);
      expect(await recordsOn("https://tunnel.test", "*.tunnel.test")).toBe(false);
      expect(await recordsOn("https://eviltunnel.test", "*.tunnel.test")).toBe(false);
      expect(await recordsOn("https://dev.tunnel.test.evil.com", "*.tunnel.test")).toBe(false);
      expect(await recordsOn("https://staging.example.com", undefined)).toBe(false);
    });

    test("matches exact hosts case-insensitively, ignoring the port, from a comma-separated list", async () => {
      const list = " Dev.Example.COM , *.tunnel.test ,, ";
      expect(await recordsOn("https://dev.example.com", list)).toBe(true);
      expect(await recordsOn("https://dev.example.com:8443", list)).toBe(true);
      expect(await recordsOn("https://DEV.example.com", list)).toBe(true);
      expect(await recordsOn("https://x.dev.example.com", list)).toBe(false);
      expect(await recordsOn("https://x.tunnel.test", ["*.Tunnel.Test"])).toBe(true);
    });

    test("loopback still records, and a listed host records only in the local environment with DevTools on", async () => {
      expect(await recordsOn("http://localhost:3000", "*.tunnel.test")).toBe(true);
      expect(await recordsOn("https://dev.tunnel.test", "*.tunnel.test", { appEnv: "production" })).toBe(false);
      expect(await recordsOn("https://dev.tunnel.test", "*.tunnel.test", { devtools: false })).toBe(false);
    });

    test("an empty list adds nothing", async () => {
      expect(await recordsOn("https://dev.tunnel.test", "")).toBe(false);
      expect(await recordsOn("https://dev.tunnel.test", " , ")).toBe(false);
      expect(parseDevtoolsHosts("a, b ,,c")).toEqual(["a", "b", "c"]);
      expect(matchesHostPattern("*", "anything.test")).toBe(false);
    });
  });

  // go TestServerSideRenderingKeepsTheServersTitle: the server's title wins and the SSR head still contributes
  // everything else.
  describe("SSR title", () => {
    const variants: Array<[name: string, title: string]> = [
      ["empty key", '<title data-inertia="">SSR title</title>'],
      ["different key", '<title data-inertia="client-title">SSR title</title>'],
      ["matching key", '<title data-inertia="title">SSR title</title>'],
      ["without key", "<title>SSR title</title>"],
      ["uppercase", '<TITLE data-inertia="">SSR title</TITLE>'],
      ["leading whitespace", "\n  <title inertia>SSR title</title>"],
    ];

    for (const [name, ssrTitle] of variants) {
      test(`${name}: one <title>, the server's, and the other head elements stay`, async () => {
        const req = new Request("http://localhost/");
        const res = await resolveInertiaResponse({
          payload: inertia.render("Welcome", {}),
          request: req,
          url: new URL(req.url),
          config: {
            title: "Home · Acme",
            async ssr() {
              return {
                head: [
                  ssrTitle,
                  '<meta data-inertia="description" name="description" content="SSR description">',
                  '<meta data-inertia="client-extra" name="client-extra" content="Keep me">',
                  '<link rel="preconnect" href="https://example.com">',
                  "<titles-like>not a title</titles-like>",
                ],
                body: '<div id="app">Welcome</div>',
              };
            },
          },
        });
        const html = await res.text();
        expect(html.match(/<title[\s>]/gi)).toHaveLength(1);
        expect(html).toContain("<title>Home · Acme</title>");
        expect(html).not.toContain("SSR title");
        expect(html).toContain('<meta data-inertia="description" name="description" content="SSR description">');
        expect(html).toContain('<meta data-inertia="client-extra" name="client-extra" content="Keep me">');
        expect(html).toContain('<link rel="preconnect" href="https://example.com">');
        expect(html).toContain("<titles-like>not a title</titles-like>");
        expect(html).toContain('<body><div id="app">Welcome</div></body>');
      });
    }

    test("an SSR head without a title is unchanged", async () => {
      const req = new Request("http://localhost/");
      const res = await resolveInertiaResponse({
        payload: inertia.render("Welcome", {}),
        request: req,
        url: new URL(req.url),
        config: { async ssr() { return { head: ['<meta name="x" content="y">'], body: "<p>hi</p>" }; } },
      });
      expect(await res.text()).toBe(
        '<!doctype html><html><head><meta charset="utf-8"><title>Laravel TS</title><meta name="x" content="y"></head><body><p>hi</p></body></html>',
      );
    });
  });
});
