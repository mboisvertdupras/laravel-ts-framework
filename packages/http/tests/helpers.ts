import { FakeClock, bootApp, defineApp, type AnyAppDefinition } from "@tamarak/laravel-ts-core";
import { createHttpApplication, type HttpKernelOptions, type RouteGroup } from "../src";

export const envSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    types: undefined as unknown as { input: Record<string, unknown>; output: Record<string, unknown> },
    validate: (v: unknown) => ({ value: (v && typeof v === "object" ? v : {}) as Record<string, unknown> }),
  },
};

export interface TestRoutes {
  readonly web?: (web: RouteGroup<any>) => void;
  readonly api?: (api: RouteGroup<any>) => void;
}

/** Boots a minimal app with the given routes and returns its HTTP application (CSRF off unless overridden). */
export async function makeApp(
  routes: TestRoutes,
  extra: { readonly definition?: Partial<AnyAppDefinition>; readonly env?: Record<string, unknown>; readonly options?: HttpKernelOptions } = {},
) {
  const def = defineApp({
    env: envSchema,
    schema: {},
    services: () => ({}),
    ...extra.definition,
    routes: { web: routes.web ?? (() => {}), api: routes.api ?? (() => {}) },
  } as any);
  const booted = await bootApp(def, {
    name: "test",
    env: extra.env ?? {},
    db: {},
    clock: new FakeClock(new Date("2026-12-10T00:00:00Z")),
  });
  return createHttpApplication(booted, { skipCsrf: true, ...extra.options });
}

export type TestHttpApp = Awaited<ReturnType<typeof makeApp>>;

export const call = (app: TestHttpApp, method: string, path: string, init: RequestInit = {}) =>
  app.fetch(new Request(`http://localhost${path}`, { method, ...init }));
