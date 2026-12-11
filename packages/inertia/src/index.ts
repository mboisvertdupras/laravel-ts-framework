import type { JsonSafe, ValidationErrorMap } from "@tamarak/laravel-ts-core";

export interface DeferredProp<T = unknown> {
  readonly __inertiaPropKind: "deferred";
  readonly group: string;
  readonly resolve: () => Promise<T> | T;
}

export interface OptionalProp<T = unknown> {
  readonly __inertiaPropKind: "optional";
  readonly resolve: () => Promise<T> | T;
}

export interface AlwaysProp<T = unknown> {
  readonly __inertiaPropKind: "always";
  readonly value: T;
}

export type PropValue<T> = T | DeferredProp<T> | OptionalProp<T> | AlwaysProp<T>;

export interface InertiaResponsePayload<TProps = Record<string, unknown>> {
  readonly kind: "inertia";
  readonly component: string;
  readonly props: TProps;
  readonly status: number;
}

export interface ViteManifestEntry {
  readonly file: string;
  readonly css?: readonly string[];
  readonly isEntry?: boolean;
}

export interface ViteAssetConfig {
  readonly devServerUrl?: string;
  readonly entry?: string;
  readonly manifest?: Record<string, ViteManifestEntry>;
  readonly basePath?: string;
}

export interface InertiaPageObject {
  readonly component: string;
  readonly props: Record<string, unknown>;
  readonly url: string;
  readonly version: string;
  readonly deferredProps?: Record<string, string[]>;
  readonly encryptHistory?: boolean;
  readonly clearHistory?: boolean;
  readonly preserveFragment?: boolean;
}

export interface InertiaDevtoolsEntry {
  readonly timestamp: number;
  readonly method: string;
  readonly url: string;
  readonly route: string;
  readonly status: number;
  readonly component: string;
  readonly props: Record<string, unknown>;
  readonly isInertia: boolean;
}

/**
 * In-memory ring buffer for local Inertia DevTools inspection (only records when APP_ENV=local, on a loopback host
 * or one listed in `INERTIA_DEVTOOLS_HOSTS`).
 */
export class InertiaDevtoolsRecorder {
  private readonly items: InertiaDevtoolsEntry[] = [];

  constructor(private readonly maxEntries = 50) {}

  record(entry: InertiaDevtoolsEntry): void {
    this.items.push(entry);
    if (this.items.length > this.maxEntries) {
      this.items.shift();
    }
  }

  entries(): readonly InertiaDevtoolsEntry[] {
    return [...this.items];
  }

  clear(): void {
    this.items.length = 0;
  }
}

export interface InertiaSsrResult {
  readonly head: readonly string[];
  readonly body: string;
}

export interface InertiaMiddlewareConfig<TCtx = any> {
  readonly errorPage?: string;
  readonly version?: string | (() => string);
  readonly title?: string;
  readonly vite?: ViteAssetConfig;
  readonly ssr?: (page: InertiaPageObject) => Promise<InertiaSsrResult | null>;
  readonly share?: (ctx: TCtx) => Record<string, unknown>;
  readonly encryptHistory?: boolean;
  readonly devtools?: boolean;
  readonly devtoolsRecorder?: InertiaDevtoolsRecorder;
}

export function inertiaMiddleware<TCtx = any>(
  config: InertiaMiddlewareConfig<TCtx> = {},
): InertiaMiddlewareConfig<TCtx> {
  return config;
}

function isDeferredProp(val: unknown): val is DeferredProp {
  return typeof val === "object" && val !== null && (val as DeferredProp).__inertiaPropKind === "deferred";
}

function isOptionalProp(val: unknown): val is OptionalProp {
  return typeof val === "object" && val !== null && (val as OptionalProp).__inertiaPropKind === "optional";
}

function isAlwaysProp(val: unknown): val is AlwaysProp {
  return typeof val === "object" && val !== null && (val as AlwaysProp).__inertiaPropKind === "always";
}

type SafeInertiaProps<T extends Record<string, unknown>> = {
  [K in keyof T]: T[K] extends DeferredProp<infer V>
    ? DeferredProp<JsonSafe<V>>
    : T[K] extends OptionalProp<infer V>
      ? OptionalProp<JsonSafe<V>>
      : T[K] extends AlwaysProp<infer V>
        ? AlwaysProp<JsonSafe<V>>
        : JsonSafe<T[K]>;
};

export const inertia = {
  render<TProps extends Record<string, unknown>>(
    component: string,
    props: SafeInertiaProps<TProps>,
    status = 200,
  ): InertiaResponsePayload<TProps> {
    return {
      kind: "inertia",
      component,
      props: props as TProps,
      status,
    };
  },

  defer<T>(resolve: () => Promise<JsonSafe<T>> | JsonSafe<T>, group = "default"): DeferredProp<T> {
    return {
      __inertiaPropKind: "deferred",
      group,
      resolve: resolve as () => Promise<T> | T,
    };
  },

  optional<T>(resolve: () => Promise<JsonSafe<T>> | JsonSafe<T>): OptionalProp<T> {
    return {
      __inertiaPropKind: "optional",
      resolve: resolve as () => Promise<T> | T,
    };
  },

  always<T>(value: JsonSafe<T>): AlwaysProp<T> {
    return {
      __inertiaPropKind: "always",
      value: value as T,
    };
  },

  clearHistory(session: { put(key: string, value: unknown): void }): void {
    session.put("__inertia_clear_history", true);
  },

  preserveFragment(session: { put(key: string, value: unknown): void }): void {
    session.put("__inertia_preserve_fragment", true);
  },
};

type UnwrapPromise<T> = T extends Promise<infer U> ? U : T;

type UnwrapInertiaProp<T> = T extends DeferredProp<infer V>
  ? V | undefined
  : T extends OptionalProp<infer V>
    ? V | undefined
    : T extends AlwaysProp<infer V>
      ? V
      : T;

/**
 * Extracts resolved React page props directly from a backend handler (`InferPageProps<typeof show>`).
 */
export type InferPageProps<THandler extends (...args: any[]) => any> =
  UnwrapPromise<ReturnType<THandler>> extends InertiaResponsePayload<infer TProps>
    ? { [K in keyof TProps]: UnwrapInertiaProp<TProps[K]> }
    : never;

export function renderViteTags(vite?: ViteAssetConfig): string {
  if (!vite) return "";
  const entry = vite.entry ?? "resources/js/app.tsx";

  if (vite.devServerUrl) {
    const base = vite.devServerUrl.replace(/\/+$/, "");
    return [
      `<script type="module" src="${base}/@vite/client"></script>`,
      `<script type="module" src="${base}/${entry.replace(/^\/+/, "")}"></script>`,
    ].join("\n");
  }

  if (vite.manifest) {
    const manifestEntry = vite.manifest[entry];
    if (!manifestEntry) return "";
    const prefix = (vite.basePath ?? "/build").replace(/\/+$/, "");
    const tags: string[] = [];
    for (const cssFile of manifestEntry.css ?? []) {
      tags.push(`<link rel="stylesheet" href="${prefix}/${cssFile.replace(/^\/+/, "")}">`);
    }
    tags.push(`<script type="module" src="${prefix}/${manifestEntry.file.replace(/^\/+/, "")}"></script>`);
    return tags.join("\n");
  }

  return "";
}

/**
 * An SSR head element that is a `<title>`, whatever its `data-inertia` key or case. The server renders the page's
 * title, so a title coming back from SSR would be a second `<title>` that browsers ignore; every other SSR head
 * element is kept.
 */
const TITLE_ELEMENT = /^\s*<title(?:\s|>)/i;

export interface ResolveInertiaOptions {
  readonly payload: InertiaResponsePayload<Record<string, unknown>>;
  readonly request: Request;
  readonly url: URL;
  readonly shared?: Record<string, unknown>;
  readonly errors?: ValidationErrorMap;
  readonly config?: InertiaMiddlewareConfig<any>;
  readonly session?: { pull<T = unknown>(key: string): T | undefined } | null;
  readonly appEnv?: string;
  readonly routePath?: string;
  /**
   * `INERTIA_DEVTOOLS_HOSTS`: hosts besides loopback that DevTools records on in the local environment, as a
   * comma-separated string or a list. Entries match the request host case-insensitively; `*.example.com` matches
   * every subdomain of `example.com` (not `example.com` itself).
   */
  readonly devtoolsHosts?: string | readonly string[];
}

/** Splits `INERTIA_DEVTOOLS_HOSTS` (or a list of patterns) into trimmed, non-empty host patterns. */
export function parseDevtoolsHosts(value: string | readonly string[] | null | undefined): string[] {
  const parts = typeof value === "string" ? value.split(",") : (value ?? []);
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** Whether `host` (no port) matches a host pattern: an exact host, or `*.example.com` for any subdomain. */
export function matchesHostPattern(pattern: string, host: string): boolean {
  const candidate = host.toLowerCase();
  const wanted = pattern.toLowerCase();
  if (wanted.startsWith("*.")) {
    const parent = wanted.slice(2);
    return parent !== "" && candidate.length > parent.length + 1 && candidate.endsWith(`.${parent}`);
  }
  return candidate === wanted;
}

function isDevtoolsHost(url: URL, listed: string | readonly string[] | undefined): boolean {
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1") return true;
  return parseDevtoolsHosts(listed).some((pattern) => matchesHostPattern(pattern, url.hostname));
}

/**
 * Full Inertia v3 protocol resolver:
 * - 409 Conflict + X-Inertia-Location on asset version mismatch
 * - Partial reloads (X-Inertia-Partial-Component / Data / Except)
 * - Deferred props (`deferredProps` metadata on initial load, lazy eval on partial reload)
 * - Optional & Always props
 * - Vite Plus dev/manifest HTML tags & optional SSR hook
 */
export async function resolveInertiaResponse(options: ResolveInertiaOptions): Promise<Response> {
  const { payload, request, url, shared = {}, errors, config, session, appEnv, routePath, devtoolsHosts } = options;
  const version = typeof config?.version === "function" ? config.version() : (config?.version ?? "1");
  const isInertia = request.headers.get("x-inertia") === "true";

  // 1. Version mismatch -> 409 Conflict with X-Inertia-Location
  if (isInertia && request.method.toUpperCase() === "GET") {
    const clientVersion = request.headers.get("x-inertia-version");
    if (clientVersion !== null && clientVersion !== version) {
      return new Response(null, {
        status: 409,
        headers: {
          "x-inertia-location": url.pathname + url.search,
          vary: "X-Inertia",
        },
      });
    }
  }

  // 2. Partial reload negotiation
  const partialComponent = request.headers.get("x-inertia-partial-component");
  const isPartial = isInertia && partialComponent === payload.component;
  const onlyHeader = request.headers.get("x-inertia-partial-data");
  const exceptHeader = request.headers.get("x-inertia-partial-except");
  const onlyKeys = onlyHeader
    ? new Set(onlyHeader.split(",").map((k) => k.trim()).filter(Boolean))
    : null;
  const exceptKeys = exceptHeader
    ? new Set(exceptHeader.split(",").map((k) => k.trim()).filter(Boolean))
    : null;

  const rawCombined: Record<string, unknown> = {
    ...shared,
    errors: inertia.always((errors ?? {}) as JsonSafe<ValidationErrorMap>),
    ...payload.props,
  };

  const resolvedProps: Record<string, unknown> = {};
  const deferredGroups: Record<string, string[]> = {};

  for (const [key, rawVal] of Object.entries(rawCombined)) {
    if (isAlwaysProp(rawVal)) {
      resolvedProps[key] = rawVal.value;
      continue;
    }

    if (isDeferredProp(rawVal)) {
      if (isPartial) {
        const included = (!onlyKeys || onlyKeys.has(key)) && (!exceptKeys || !exceptKeys.has(key));
        if (included) {
          resolvedProps[key] = await rawVal.resolve();
        }
      } else {
        if (!deferredGroups[rawVal.group]) {
          deferredGroups[rawVal.group] = [];
        }
        deferredGroups[rawVal.group]!.push(key);
      }
      continue;
    }

    if (isOptionalProp(rawVal)) {
      if (isPartial && onlyKeys?.has(key) && (!exceptKeys || !exceptKeys.has(key))) {
        resolvedProps[key] = await rawVal.resolve();
      }
      continue;
    }

    if (isPartial) {
      const included = (!onlyKeys || onlyKeys.has(key)) && (!exceptKeys || !exceptKeys.has(key));
      if (!included) continue;
    }

    resolvedProps[key] = typeof rawVal === "function" ? await (rawVal as () => unknown)() : rawVal;
  }

  const shouldClearHistory = Boolean(session?.pull<boolean>("__inertia_clear_history"));
  const shouldPreserveFragment = Boolean(session?.pull<boolean>("__inertia_preserve_fragment"));

  const pageObject: InertiaPageObject = {
    component: payload.component,
    props: resolvedProps,
    url: url.pathname + url.search,
    version,
    ...(!isPartial && Object.keys(deferredGroups).length > 0 ? { deferredProps: deferredGroups } : {}),
    ...(config?.encryptHistory ? { encryptHistory: true } : {}),
    ...(shouldClearHistory ? { clearHistory: true } : {}),
    ...(shouldPreserveFragment ? { preserveFragment: true } : {}),
  };

  if (
    config?.devtools &&
    config.devtoolsRecorder &&
    appEnv === "local" &&
    isDevtoolsHost(url, devtoolsHosts)
  ) {
    config.devtoolsRecorder.record({
      timestamp: Date.now(),
      method: request.method.toUpperCase(),
      url: url.pathname + url.search,
      route: routePath ?? url.pathname,
      status: payload.status,
      component: pageObject.component,
      props: pageObject.props,
      isInertia,
    });
  }

  if (isInertia) {
    return new Response(JSON.stringify(pageObject), {
      status: payload.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-inertia": "true",
        vary: "X-Inertia",
      },
    });
  }

  // 3. Initial HTML render (optional SSR + Vite Plus tags)
  const viteTags = renderViteTags(config?.vite);
  const title = config?.title ?? "Laravel TS";

  if (config?.ssr) {
    const ssrResult = await config.ssr(pageObject);
    if (ssrResult) {
      const ssrHead = ssrResult.head.filter((element) => !TITLE_ELEMENT.test(element)).join("");
      const htmlBody = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${ssrHead}${viteTags}</head><body>${ssrResult.body}</body></html>`;
      return new Response(htmlBody, {
        status: payload.status,
        headers: {
          "content-type": "text/html; charset=utf-8",
          vary: "X-Inertia",
        },
      });
    }
  }

  const escaped = JSON.stringify(pageObject).replace(/'/g, "&#39;");
  const htmlBody = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${viteTags}</head><body><div id="app" data-page='${escaped}'></div></body></html>`;
  return new Response(htmlBody, {
    status: payload.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      vary: "X-Inertia",
    },
  });
}
