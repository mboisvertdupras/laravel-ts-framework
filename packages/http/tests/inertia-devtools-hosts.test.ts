import { describe, expect, test } from "bun:test";
import { InertiaDevtoolsRecorder, inertia, inertiaMiddleware } from "../src";
import { makeApp } from "./helpers";

describe("INERTIA_DEVTOOLS_HOSTS through the kernel", () => {
  async function recordedHosts(env: Record<string, unknown>) {
    const recorder = new InertiaDevtoolsRecorder();
    const app = await makeApp(
      {
        web(web) {
          web.get("/settings", () => inertia.render("Settings", { name: "Avery" }));
        },
      },
      {
        env,
        definition: { middleware: { web: [inertiaMiddleware({ devtools: true, devtoolsRecorder: recorder })] } } as never,
      },
    );
    const visit = async (host: string) => {
      const before = recorder.entries().length;
      const res = await app.fetch(new Request(`http://${host}/settings`, { headers: { "x-inertia": "true" } }));
      expect(res.status).toBe(200);
      return recorder.entries().length > before;
    };
    return { visit };
  }

  test("records on a host listed in the env, not on others", async () => {
    const { visit } = await recordedHosts({ APP_ENV: "local", INERTIA_DEVTOOLS_HOSTS: "*.tunnel.test, dev.example.com" });
    expect(await visit("localhost:3000")).toBe(true);
    expect(await visit("a.tunnel.test")).toBe(true);
    expect(await visit("Dev.Example.com")).toBe(true);
    expect(await visit("tunnel.test.example")).toBe(false);
    expect(await visit("staging.example.com")).toBe(false);
  });

  test("a listed host is ignored outside the local environment and without the setting", async () => {
    const production = await recordedHosts({ APP_ENV: "production", INERTIA_DEVTOOLS_HOSTS: "*.tunnel.test" });
    expect(await production.visit("a.tunnel.test")).toBe(false);
    const unset = await recordedHosts({ APP_ENV: "local" });
    expect(await unset.visit("a.tunnel.test")).toBe(false);
    expect(await unset.visit("127.0.0.1:3000")).toBe(true);
  });
});
