import { describe, expect, test } from "bun:test";
import { corsMiddleware, json, redirect, securityHeadersMiddleware } from "../src";
import { RadixRouter } from "../src/radix-router";
import { call, makeApp } from "./helpers";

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

    // rust each_method_matches_its_own_paths: OPTIONS answers with the same Allow list.
    const options = await call(app, "OPTIONS", "/onboarding/basics");
    expect(options.status).toBe(200);
    expect(options.headers.get("allow")).toBe("GET, HEAD, POST");
    expect(await options.text()).toBe("");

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

// H-03: OPTIONS on a path that exists for other methods is answered with its Allow list, not a 405.
describe("OPTIONS on an existing path", () => {
  const routes = {
    web(web: any) {
      web.get("/posts", () => new Response("list"));
      web.post("/posts", () => new Response("created"));
      web.delete("/posts/:id", () => new Response("deleted"));
    },
    api(api: any) {
      api.get("/items", () => json({ items: [] }));
      api.put("/items", () => json({ saved: true }));
    },
  };

  test("web and api paths answer 200 with Allow and an empty body", async () => {
    const app = await makeApp(routes);
    const web = await call(app, "OPTIONS", "/posts");
    expect(web.status).toBe(200);
    expect(web.headers.get("allow")).toBe("GET, HEAD, POST");
    expect(await web.text()).toBe("");

    const param = await call(app, "OPTIONS", "/posts/7");
    expect(param.status).toBe(200);
    expect(param.headers.get("allow")).toBe("DELETE");

    const api = await call(app, "OPTIONS", "/api/items");
    expect(api.status).toBe(200);
    expect(api.headers.get("allow")).toBe("GET, HEAD, PUT");
    expect(await api.text()).toBe("");
  });

  test("an unknown path is still a 404, and other wrong methods are still 405", async () => {
    const app = await makeApp(routes);
    expect((await call(app, "OPTIONS", "/nothing-here")).status).toBe(404);
    expect((await call(app, "OPTIONS", "/api/nothing-here")).status).toBe(404);
    const patch = await call(app, "PATCH", "/posts");
    expect(patch.status).toBe(405);
    expect(patch.headers.get("allow")).toBe("GET, HEAD, POST");
  });

  test("CORS middleware answers its group's preflight first", async () => {
    const app = await makeApp(routes, {
      definition: { middleware: { api: [corsMiddleware({ origins: "https://app.example.com" })] } } as never,
    });
    const preflight = await call(app, "OPTIONS", "/api/items", { headers: { origin: "https://app.example.com" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflight.headers.get("allow")).toBeNull();
    // The web group has no CORS middleware, so its OPTIONS reports the methods.
    const web = await call(app, "OPTIONS", "/posts");
    expect(web.status).toBe(200);
    expect(web.headers.get("allow")).toBe("GET, HEAD, POST");
  });

  test("it carries the security headers of its group and needs no CSRF token", async () => {
    const app = await makeApp(routes, {
      definition: { middleware: { web: [securityHeadersMiddleware()] } } as never,
      options: { skipCsrf: false },
    });
    const res = await call(app, "OPTIONS", "/posts");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });
});
