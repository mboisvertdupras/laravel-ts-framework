import { describe, expect, test } from "bun:test";
import { FakeClock, bootApp, defineApp } from "@laravel-ts/core";
import { createHttpApplication, json, redirect, type RouteGroup } from "../src";
import { RadixRouter } from "../src/radix-router";

const envSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    types: undefined as unknown as { input: Record<string, unknown>; output: Record<string, unknown> },
    validate: (v: unknown) => ({ value: (v && typeof v === "object" ? v : {}) as Record<string, unknown> }),
  },
};

async function makeApp(routes: { web?: (web: RouteGroup<any>) => void; api?: (api: RouteGroup<any>) => void }) {
  const def = defineApp({
    env: envSchema,
    schema: {},
    services: () => ({}),
    routes: { web: routes.web ?? (() => {}), api: routes.api ?? (() => {}) },
  });
  const booted = await bootApp(def, { name: "test", env: {}, db: {}, clock: new FakeClock(new Date("2026-12-10T00:00:00Z")) });
  return createHttpApplication(booted, { skipCsrf: true });
}

const call = (app: Awaited<ReturnType<typeof makeApp>>, method: string, path: string) =>
  app.fetch(new Request(`http://localhost${path}`, { method }));

describe("routing per method (rust each_method_matches_its_own_paths)", () => {
  test("a static route for one method does not shadow a parameter route for another", async () => {
    const app = await makeApp({
      web(web) {
        web.get("/onboarding/:step", (ctx) => new Response(`step:${ctx.params.step}`));
        web.post("/onboarding/basics", () => new Response("saved basics"));
        web.get("/posts/:post", (ctx) => new Response(`show:${ctx.params.post}`));
        web.delete("/posts/:id", (ctx) => new Response(`delete:${ctx.params.id}`));
      },
    });

    const get = await call(app, "GET", "/onboarding/basics");
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("step:basics");

    const post = await call(app, "POST", "/onboarding/basics");
    expect(post.status).toBe(200);
    expect(await post.text()).toBe("saved basics");

    expect((await call(app, "HEAD", "/onboarding/basics")).status).toBe(200);

    const del = await call(app, "DELETE", "/onboarding/basics");
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("GET, HEAD, POST");

    const show = await call(app, "GET", "/posts/7");
    expect(await show.text()).toBe("show:7");
    const destroy = await call(app, "DELETE", "/posts/7");
    expect(destroy.status).toBe(200);
    expect(await destroy.text()).toBe("delete:7");
  });

  test("the same holds for api routes, with a JSON 405", async () => {
    const app = await makeApp({
      api(api) {
        api.get("/items/:item", (ctx) => json({ item: ctx.params.item }));
        api.post("/items/special", () => json({ special: true }));
      },
    });

    const get = await call(app, "GET", "/api/items/special");
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual({ item: "special" });

    const post = await call(app, "POST", "/api/items/special");
    expect(post.status).toBe(200);
    expect(await post.json()).toEqual({ special: true });

    const del = await call(app, "DELETE", "/api/items/special");
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("GET, HEAD, POST");
    expect(await del.json()).toEqual({ message: "Method Not Allowed" });
  });

  test("405 only when some node matches the path but none handles the method; otherwise 404", async () => {
    const app = await makeApp({
      web(web) {
        web.post("/only-post", () => new Response("ok"));
      },
    });
    expect((await call(app, "GET", "/only-post")).status).toBe(405);
    expect((await call(app, "GET", "/missing")).status).toBe(404);
  });

  test("Allow is the union over every node matching the path, static, parameter and wildcard", async () => {
    const router = new RadixRouter<string>();
    const add = (method: string, path: string) =>
      router.add({ method, path, handler: `${method} ${path}`, middleware: [], group: "web" });
    add("GET", "/things/:id");
    add("PUT", "/things/special");
    add("DELETE", "/things/*rest");
    add("PATCH", "/things/*rest");

    const result = router.match("POST", "/things/special");
    expect(result.kind).toBe("method_not_allowed");
    if (result.kind === "method_not_allowed") {
      // `/things/special` reaches the static node (PUT), the parameter node (GET) and the catch-all (DELETE, PATCH).
      expect(result.allowedMethods).toEqual(["DELETE", "GET", "HEAD", "PATCH", "PUT"]);
    }
  });

  test("backtracks from a static dead end into the parameter and wildcard routes", async () => {
    const router = new RadixRouter<string>();
    router.add({ method: "GET", path: "/a/b/c", handler: "static", middleware: [], group: "web" });
    router.add({ method: "GET", path: "/a/:x/d", handler: "param", middleware: [], group: "web" });
    router.add({ method: "GET", path: "/a/*rest", handler: "wild", middleware: [], group: "web" });

    const pick = (path: string) => {
      const r = router.match("GET", path);
      return r.kind === "matched" ? [r.match.entry.handler, r.match.params] : r.kind;
    };
    expect(pick("/a/b/c")).toEqual(["static", {}]);
    expect(pick("/a/b/d")).toEqual(["param", { x: "b" }]);
    expect(pick("/a/b/e")).toEqual(["wild", { rest: "b/e" }]);
    expect(pick("/a/b/c/d")).toEqual(["wild", { rest: "b/c/d" }]);
  });
});

describe("HEAD reaches the route GET reaches (rust head_reaches_the_route_that_get_reaches)", () => {
  test("HEAD follows a static GET route, a redirect, an any() route and the fallback", async () => {
    const app = await makeApp({
      web(web) {
        web.get("/blog/feed", () => new Response("feed"));
        web.get("/blog/:slug", (ctx) => redirect.to(`/posts/${ctx.params.slug}`, 302));
        web.get("/hooks/status", () => new Response("status"));
        web.any("/hooks/:provider", () => new Response(null, { status: 202 }));
        web.fallback(() => new Response("fallback", { status: 200 }));
      },
    });

    expect((await call(app, "GET", "/blog/feed")).status).toBe(200);
    expect((await call(app, "HEAD", "/blog/feed")).status).toBe(200);
    expect((await call(app, "HEAD", "/blog/hello")).status).toBe(302);

    expect((await call(app, "GET", "/hooks/status")).status).toBe(200);
    expect((await call(app, "HEAD", "/hooks/status")).status).toBe(200);
    expect((await call(app, "HEAD", "/hooks/github")).status).toBe(202);

    expect((await call(app, "HEAD", "/no/such/page")).status).toBe(200);
  });

  test("HEAD takes the more specific of a clashing HEAD route and GET route", () => {
    const router = new RadixRouter<string>();
    const add = (method: string, path: string, handler: string) =>
      router.add({ method, path, handler, middleware: [], group: "web" });
    add("GET", "/files/:id/download", "get download");
    add("HEAD", "/files/*rest", "head catch-all");
    add("POST", "/files/*rest", "post catch-all");
    add("GET", "/archive/*path", "get archive");
    add("HEAD", "/archive/:year", "head year");

    const head = (path: string) => {
      const r = router.match("HEAD", path);
      return r.kind === "matched" ? r.match.entry.handler : r.kind;
    };
    expect(head("/files/7/download")).toBe("get download");
    expect(head("/files/7/preview")).toBe("head catch-all");
    expect(head("/archive/2026")).toBe("head year");
    expect(head("/archive/2026/12")).toBe("get archive");
  });

  test("an explicit HEAD route wins over GET on the same path (rust head_follows_..._explicit_head_routes)", async () => {
    const router = new RadixRouter<string>();
    router.add({ method: "GET", path: "/users", handler: "get", middleware: [], group: "web" });
    router.add({ method: "HEAD", path: "/users", handler: "head", middleware: [], group: "web" });

    const handler = (method: string) => {
      const r = router.match(method, "/users");
      return r.kind === "matched" ? r.match.entry.handler : r.kind;
    };
    expect(handler("GET")).toBe("get");
    expect(handler("HEAD")).toBe("head");
  });

  test("HEAD is listed in Allow only when GET exists", () => {
    const router = new RadixRouter<string>();
    router.add({ method: "POST", path: "/submit", handler: "post", middleware: [], group: "web" });
    router.add({ method: "GET", path: "/read", handler: "get", middleware: [], group: "web" });
    router.add({ method: "HEAD", path: "/probe", handler: "head", middleware: [], group: "web" });

    const allowed = (path: string) => {
      const r = router.match("DELETE", path);
      return r.kind === "method_not_allowed" ? r.allowedMethods : r.kind;
    };
    expect(allowed("/submit")).toEqual(["POST"]);
    expect(allowed("/read")).toEqual(["GET", "HEAD"]);
    expect(allowed("/probe")).toEqual(["HEAD"]);
  });
});
