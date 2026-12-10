import {
  AuthenticationError,
  AuthorizationError,
  ContextStore,
  HttpAbortError,
  ModelNotFoundError,
  TokenMismatchError,
  TooManyRequestsError,
  ValidationError,
  allowIf,
  createSignedUrl,
  formatTraceparent,
  issueApiToken,
  randomHex,
  trimAndConvertEmptyToNull,
  validateWithStandardSchema,
  verifyApiToken,
  verifySignedUrl,
  type Access,
  type AppContext,
  type BootedApp,
  type InputDefinition,
  type IssueApiTokenOptions,
  type PolicyFn,
  type QueryDefinition,
  type SignedUrlOptions,
} from "@laravel-ts/core";
import {
  InertiaDevtoolsRecorder,
  inertiaMiddleware,
  resolveInertiaResponse,
  type InertiaMiddlewareConfig,
} from "@laravel-ts/inertia";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { parseCookieHeader, sealCookieValue, serializeCookie, unsealCookieValue } from "./cookies";
import { RequestBodyTimeoutError, readRequestBody, resolveBodyTimeoutMs } from "./body";
import { createCsrfToken, verifyCsrfRequest } from "./csrf";
import {
  resolveBuiltInMiddleware,
  runMiddlewarePipeline,
  withMissingResponseHeaders,
  type MiddlewareConfig,
  type MiddlewareFn,
  type ResponseHeadersHook,
} from "./middleware";
import { RadixRouter } from "./radix-router";
import type { HandlerResponse, RedirectResponsePayload } from "./responses";
import { RouteGroup, type RouteHandler } from "./route-group";
import { SESSION_COOKIE_NAME, SessionStore, resolveSessionMaxAge, type SessionDriver } from "./session";
import { UploadedFile } from "./uploads";
import { renderBuiltInErrorPage } from "./view";

export { InertiaDevtoolsRecorder, inertiaMiddleware, type InertiaMiddlewareConfig };

export interface RouteModelResolver<TDb = any> {
  readonly findByKey: (db: TDb, value: string) => Promise<unknown | null>;
  readonly name?: string;
}

export interface RequestContext<TEnv = any, TDb = any, TServices = any, TUser = any>
  extends AppContext<TEnv, TDb, TServices, TUser> {
  readonly request: Request;
  readonly url: URL;
  readonly params: Record<string, string>;
  readonly session: SessionStore;
  readonly cookies: {
    get(name: string): string | undefined;
    getEncrypted(name: string): Promise<string | null>;
    setEncrypted(name: string, value: string, maxAge?: number): Promise<void>;
  };
  readonly auth: {
    user(): TUser | null;
    userOrFail(): TUser;
    login(user: TUser): void;
    logout(): void;
    issueToken(user: TUser, options?: IssueApiTokenOptions): Promise<string>;
  };
  csrfToken(): Promise<string>;
  route(name: string, params?: Record<string, string | number>): string;
  signedUrl(pathAndQuery: string, options?: SignedUrlOptions): Promise<string>;
  verifySignedUrl(): Promise<boolean>;
  query<TSchema extends StandardSchemaV1>(
    def: QueryDefinition<TSchema>,
  ): Promise<StandardSchemaV1.InferOutput<TSchema>>;
  validate<TSchema extends StandardSchemaV1, TTarget = undefined>(
    def: InputDefinition<TSchema, RequestContext<TEnv, TDb, TServices, TUser>, TTarget>,
    target?: TTarget,
  ): Promise<StandardSchemaV1.InferOutput<TSchema>>;
  authorize<TTarget = undefined>(
    policy: PolicyFn<TUser, TTarget> | ((user: TUser, target: TTarget) => Access | boolean | Promise<Access | boolean>),
    target?: TTarget,
  ): Promise<void>;
  allows(ability: string, target?: unknown): Promise<boolean>;
  denies(ability: string, target?: unknown): Promise<boolean>;
  authorizeGate(ability: string, target?: unknown): Promise<void>;
  routeModel<TRecord = any>(resolver: RouteModelResolver<TDb>, paramName: string): Promise<TRecord>;
  file(field: string): UploadedFile | null;
  files(field: string): UploadedFile[];
  readonly cspNonce?: string;
}

export interface HttpRoutesConfig {
  readonly web?: (group: RouteGroup<any>) => void;
  readonly api?: (group: RouteGroup<any>) => void;
  readonly health?: string;
}

export interface HttpErrorOptions {
  readonly render?: (
    error: unknown,
    request: Request,
    session: SessionStore | null,
  ) => Response | RedirectResponsePayload | null | undefined | Promise<Response | RedirectResponsePayload | null | undefined>;
}

export interface HttpKernelOptions {
  readonly skipCsrf?: boolean;
  readonly sessionDriver?: SessionDriver;
  readonly errors?: HttpErrorOptions;
}

export interface HttpApplication<TEnv = any, TDb = any, TServices = any, TUser = any> {
  readonly booted: BootedApp<TEnv, TDb, TServices, TUser>;
  readonly router: RadixRouter<RouteHandler<RequestContext<TEnv, TDb, TServices, TUser>>>;
  fetch(
    request: Request,
    runtime?: { scheduleBackground?: (promise: Promise<unknown>) => void },
  ): Promise<Response>;
  route(name: string, params?: Record<string, string | number>): string;
  signedUrl(pathAndQuery: string, options?: SignedUrlOptions): Promise<string>;
}

function isInertiaConfig(val: unknown): val is InertiaMiddlewareConfig {
  return typeof val === "object" && val !== null && typeof val !== "function";
}

export function createHttpApplication<TEnv = any, TDb = any, TServices = any, TUser = any>(
  booted: BootedApp<TEnv, TDb, TServices, TUser>,
  options: HttpKernelOptions = {},
): HttpApplication<TEnv, TDb, TServices, TUser> {
  const router = new RadixRouter<RouteHandler<RequestContext<TEnv, TDb, TServices, TUser>>>();
  const routesCfg = (booted.definition.routes ?? {}) as HttpRoutesConfig;

  const packages = booted.definition.packages ?? [];

  const webGroup = new RouteGroup<RequestContext<TEnv, TDb, TServices, TUser>>("web");
  for (const pkg of packages) {
    pkg.routes?.web?.(webGroup);
  }
  if (routesCfg.web) {
    routesCfg.web(webGroup);
  }
  for (const entry of webGroup.compile()) {
    router.add(entry);
  }
  const webFallback = webGroup.compileFallback();
  if (webFallback) {
    router.setFallback(webFallback);
  }

  const apiGroup = new RouteGroup<RequestContext<TEnv, TDb, TServices, TUser>>("api", "/api");
  for (const pkg of packages) {
    pkg.routes?.api?.(apiGroup);
  }
  if (routesCfg.api) {
    routesCfg.api(apiGroup);
  }
  const apiEntries = apiGroup.compile();
  for (const entry of apiEntries) {
    router.add(entry);
  }
  const apiFallback = apiGroup.compileFallback();
  if (apiFallback) {
    router.setFallback(apiFallback);
  } else if (apiEntries.length > 0) {
    router.setFallback({
      method: "GET",
      path: "/api/*fallback",
      name: "api.fallback",
      group: "api",
      middleware: [],
      isFallback: true,
      handler: () =>
        new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
    });
  }

  const healthPath = routesCfg.health ?? "/up";
  router.add({
    method: "GET",
    path: healthPath,
    name: "health",
    group: "api",
    middleware: [],
    handler: () =>
      new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
  });

  const middlewareCfg = (booted.definition.middleware ?? {}) as MiddlewareConfig<
    RequestContext<TEnv, TDb, TServices, TUser>
  >;
  const aliases = middlewareCfg.aliases ?? {};
  const webMiddlewareItems = middlewareCfg.web ?? [];
  const inertiaCfg = webMiddlewareItems.find(isInertiaConfig);
  const webGlobalFns = webMiddlewareItems.filter((m): m is MiddlewareFn<any> => typeof m === "function");
  const apiGlobalFns = middlewareCfg.api ?? [];

  // Hooks of middleware such as `securityHeadersMiddleware()`: they decorate every response of a group, also
  // the ones no middleware pipeline produced (404, 405, preflight, body timeout) and the ones that are not
  // plain `Response` payloads (Inertia pages, redirects).
  const hooksOf = (fns: readonly (MiddlewareFn<any> | undefined)[]): ResponseHeadersHook[] =>
    fns.flatMap((fn) => (fn?.responseHeaders ? [fn.responseHeaders] : []));
  const webHeaderHooks = hooksOf(webGlobalFns);
  const apiHeaderHooks = hooksOf(apiGlobalFns);
  const withHookHeaders = (response: Response, hooks: readonly ResponseHeadersHook[], nonce?: string): Response => {
    if (hooks.length === 0) return response;
    const extra: Record<string, string> = {};
    for (const hook of hooks) {
      const own = nonce ?? hook.cspNonce?.();
      for (const [name, value] of Object.entries(hook.headers(own))) {
        if (!(name in extra)) extra[name] = value;
      }
    }
    return withMissingResponseHeaders(response, extra);
  };

  const appEnv =
    typeof (booted.env as Record<string, unknown> | undefined)?.APP_ENV === "string"
      ? String((booted.env as Record<string, unknown>).APP_ENV)
      : "production";
  const errorHooks =
    options.errors ?? ((booted.definition as { errors?: HttpErrorOptions }).errors);
  const bodyTimeoutMs = resolveBodyTimeoutMs(booted.env);
  const sessionMaxAge = resolveSessionMaxAge(booted.env);
  const devtoolsHosts = (booted.env as Record<string, unknown> | undefined)?.INERTIA_DEVTOOLS_HOSTS as
    | string
    | readonly string[]
    | undefined;

  const getLoginUrl = (): string => {
    try {
      return router.url("login");
    } catch {
      return "/login";
    }
  };

  const app: HttpApplication<TEnv, TDb, TServices, TUser> = {
    booted,
    router,
    route(name, params) {
      return router.url(name, params);
    },
    signedUrl(pathAndQuery, opts) {
      return createSignedUrl(booted.appKey, booted.clock, pathAndQuery, opts);
    },
    async fetch(request, runtime) {
      const url = new URL(request.url);
      const isApiPath = url.pathname === "/api" || url.pathname.startsWith("/api/");
      const pathHeaderHooks = isApiPath ? apiHeaderHooks : webHeaderHooks;
      if (request.method.toUpperCase() === "OPTIONS") {
        const preflightMiddlewares = isApiPath ? apiGlobalFns : webGlobalFns;
        const corsFn = preflightMiddlewares.find((fn) => fn.isCors);
        if (corsFn) {
          const res = await corsFn({ request } as any, async () => new Response(null, { status: 204 }));
          if (res instanceof Response) return withHookHeaders(res, pathHeaderHooks);
        }
      }

      const lookup = router.match(request.method, url.pathname);

      if (lookup.kind === "not_found") {
        return withHookHeaders(
          await renderError(
            new ModelNotFoundError("Route"),
            request,
            null,
            getLoginUrl,
            inertiaCfg,
            isApiPath ? "api" : "web",
            undefined,
            errorHooks,
          ),
          pathHeaderHooks,
        );
      }

      if (lookup.kind === "method_not_allowed") {
        const allow = lookup.allowedMethods.join(", ");
        const wantsJson =
          lookup.group === "api" ||
          isApiPath ||
          (request.headers.get("accept") ?? "").includes("application/json");
        const hooks = lookup.group === "api" ? apiHeaderHooks : webHeaderHooks;
        if (request.method.toUpperCase() === "OPTIONS") {
          // The path exists; `OPTIONS` asks which methods it takes (a CORS preflight was answered above).
          return withHookHeaders(new Response(null, { status: 200, headers: { Allow: allow } }), hooks);
        }
        if (wantsJson) {
          return withHookHeaders(
            new Response(JSON.stringify({ message: "Method Not Allowed" }), {
              status: 405,
              headers: {
                "content-type": "application/json; charset=utf-8",
                Allow: allow,
              },
            }),
            hooks,
          );
        }
        return withHookHeaders(
          new Response("Method Not Allowed", {
            status: 405,
            headers: { Allow: allow },
          }),
          hooks,
        );
      }

      const { entry, params } = lookup.match;
      const isApi = entry.group === "api";
      const headerHooks = hooksOf([
        ...(isApi ? apiGlobalFns : webGlobalFns),
        ...entry.middleware.map((name) => aliases[name]),
      ]);

      // Stateless API fast path: skip cookie parsing, session decryption, and CSRF work entirely.
      let incomingCookies: Map<string, string> | null = null;
      let session: SessionStore | null = null;

      if (!isApi) {
        incomingCookies = parseCookieHeader(request.headers.get("cookie"));
        session = await SessionStore.fromCookie(
          booted.appKey,
          incomingCookies.get(SESSION_COOKIE_NAME),
          options.sessionDriver,
        );
      }

      let currentUser: TUser | null = null;
      const bearerHeader = request.headers.get("authorization");
      let rawBodyText: string | null = null;
      let multipartFields: Record<string, unknown> | null = null;
      const uploadedFiles = new Map<string, UploadedFile[]>();
      const upperMethod = request.method.toUpperCase();
      const contentType = request.headers.get("content-type") ?? "";
      if (
        (upperMethod === "POST" || upperMethod === "PUT" || upperMethod === "PATCH" || upperMethod === "DELETE") &&
        request.body
      ) {
        try {
          const bytes = await readRequestBody(request, bodyTimeoutMs);
          if (contentType.includes("multipart/form-data")) {
            const form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
            multipartFields = {};
            for (const [key, val] of form.entries()) {
              if (typeof val === "string") {
                multipartFields[key] = val;
              } else {
                const list = uploadedFiles.get(key) ?? [];
                list.push(new UploadedFile(val as File));
                uploadedFiles.set(key, list);
              }
            }
          } else {
            rawBodyText = new TextDecoder().decode(bytes);
          }
        } catch (error) {
          if (!(error instanceof RequestBodyTimeoutError)) throw error;
          return withHookHeaders(
            await renderError(
              new HttpAbortError(408, error.message, { connection: "close" }),
              request,
              null,
              getLoginUrl,
              inertiaCfg,
              entry.group,
              undefined,
              errorHooks,
            ),
            headerHooks,
          );
        }
      }

      if (!isApi && session?.userId !== undefined && booted.definition.auth?.loadUserById) {
        currentUser = await booted.definition.auth.loadUserById(booted.db, session.userId);
      } else if (bearerHeader?.startsWith("Bearer ") && booted.definition.auth?.loadUserById) {
        const token = bearerHeader.slice("Bearer ".length).trim();
        const verified = await verifyApiToken(booted.appKey, booted.clock, token);
        if (verified) {
          currentUser = await booted.definition.auth.loadUserById(booted.db, verified.sub);
        }
      }

      const pendingSetCookies: string[] = [];
      const reqContext = new ContextStore({
        request_id: randomHex(8),
        "http.method": request.method.toUpperCase(),
        "http.path": url.pathname,
      });
      const appCtx = booted.createAppContext(request.signal, runtime?.scheduleBackground, reqContext);

      const getSessionOrThrow = (): SessionStore => {
        if (!session) {
          throw new Error("Session is not available on stateless API routes.");
        }
        return session;
      };

      const ctx: RequestContext<TEnv, TDb, TServices, TUser> = {
        ...appCtx,
        request,
        url,
        params,
        get session(): SessionStore {
          return getSessionOrThrow();
        },
        cookies: {
          get(name) {
            return incomingCookies?.get(name);
          },
          async getEncrypted(name) {
            const raw = incomingCookies?.get(name);
            if (!raw) return null;
            return unsealCookieValue(booted.appKey, name, raw);
          },
          async setEncrypted(name, value, maxAge) {
            const sealed = await sealCookieValue(booted.appKey, name, value);
            pendingSetCookies.push(serializeCookie(name, sealed, { maxAge }));
          },
        },
        auth: {
          user() {
            return currentUser;
          },
          userOrFail() {
            if (!currentUser) throw new AuthenticationError();
            return currentUser;
          },
          login(user) {
            currentUser = user;
            const id = (user as { id?: number | string }).id;
            if (id !== undefined && session) session.setUserId(id);
          },
          logout() {
            currentUser = null;
            if (session) session.setUserId(undefined);
          },
          async issueToken(user, tokenOptions) {
            const id = (user as { id?: number | string }).id;
            if (id === undefined) {
              throw new Error("Cannot issue API token for user without an id.");
            }
            return issueApiToken(booted.appKey, booted.clock, id, tokenOptions);
          },
        },
        csrfToken() {
          return createCsrfToken(booted.appKey, getSessionOrThrow());
        },
        route(name, routeParams) {
          return router.url(name, routeParams);
        },
        signedUrl(pathAndQuery, opts) {
          return createSignedUrl(booted.appKey, booted.clock, pathAndQuery, opts);
        },
        verifySignedUrl() {
          return verifySignedUrl(booted.appKey, booted.clock, url.toString());
        },
        async query(def) {
          const rawQuery: Record<string, unknown> = {};
          for (const [k, v] of url.searchParams.entries()) {
            rawQuery[k] = v;
          }
          try {
            return await validateWithStandardSchema(def.schema, rawQuery);
          } catch {
            return await validateWithStandardSchema(def.schema, {});
          }
        },
        async validate(def, target) {
          if (def.authorize === "authenticated") {
            if (!currentUser) throw new AuthenticationError();
          } else if (typeof def.authorize === "function") {
            if (!currentUser) throw new AuthenticationError();
            const res = await def.authorize(ctx, target as never);
            const access = typeof res === "boolean" ? allowIf(res) : res;
            if (!access.allowed) {
              throw access.status === 404
                ? new ModelNotFoundError()
                : new AuthorizationError(access.reason);
            }
          }

          const rawInput = multipartFields
            ? stripTokenField(multipartFields)
            : parseRequestBody(request, rawBodyText);
          const normalized = trimAndConvertEmptyToNull(rawInput, def.exceptTrim);
          return validateWithStandardSchema(def.schema, normalized);
        },
        async authorize(policy, target) {
          const user = ctx.auth.userOrFail();
          const res = await (policy as (u: TUser, t?: unknown) => Access | boolean | Promise<Access | boolean>)(
            user,
            target,
          );
          const access = typeof res === "boolean" ? allowIf(res) : res;
          if (!access.allowed) {
            throw access.status === 404
              ? new ModelNotFoundError()
              : new AuthorizationError(access.reason);
          }
        },
        async allows(ability, target) {
          const user = ctx.auth.user();
          if (!user) return false;
          return booted.gates.allows(ability, user, target);
        },
        async denies(ability, target) {
          return !(await ctx.allows(ability, target));
        },
        async authorizeGate(ability, target) {
          const user = ctx.auth.userOrFail();
          const access = await booted.gates.inspect(ability, user, target);
          if (!access.allowed) {
            throw access.status === 404
              ? new ModelNotFoundError()
              : new AuthorizationError(access.reason);
          }
        },
        async routeModel<TRecord = any>(resolver: RouteModelResolver<TDb>, paramName: string): Promise<TRecord> {
          const rawParam = params[paramName];
          if (!rawParam) {
            throw new ModelNotFoundError(resolver.name ?? "Record");
          }
          const found = await resolver.findByKey(booted.db, rawParam);
          if (!found) {
            throw new ModelNotFoundError(resolver.name ?? "Record");
          }
          return found as TRecord;
        },
        file(field: string): UploadedFile | null {
          return uploadedFiles.get(field)?.[0] ?? null;
        },
        files(field: string): UploadedFile[] {
          return [...(uploadedFiles.get(field) ?? [])];
        },
      };

      let activeTraceparent = "";
      try {
        const finalResponse = await ctx.tracer.withSpan(
          "http.request",
          async (span) => {
            activeTraceparent = formatTraceparent(span.traceId, span.spanId);
            const routeFns: MiddlewareFn<any>[] = [...(isApi ? apiGlobalFns : webGlobalFns)];
            if (!isApi && !options.skipCsrf && session) {
              routeFns.push(async (_c, next) => {
                await verifyCsrfRequest(booted.appKey, session, request, rawBodyText, multipartFields);
                return next();
              });
            }
            for (const name of entry.middleware) {
              const resolved = resolveBuiltInMiddleware(name, aliases);
              if (!resolved) {
                throw new Error(`Unknown middleware "${name}".`);
              }
              routeFns.push(resolved);
            }

            const result = await runMiddlewarePipeline(
              ctx,
              routeFns,
              (c) => entry.handler(c) as Promise<HandlerResponse> | HandlerResponse,
            );

            const response = await finalizeResponse(
              result,
              request,
              ctx,
              session,
              inertiaCfg,
              appEnv,
              entry.path,
              devtoolsHosts,
            );
            span.setAttribute("http.status_code", response.status);
            return response;
          },
          {
            parentTraceparent: request.headers.get("traceparent"),
            attributes: {
              "http.method": request.method.toUpperCase(),
              "http.route": entry.path,
            },
          },
        );

        const withTrace = withHookHeaders(attachTraceHeader(finalResponse, activeTraceparent), headerHooks, ctx.cspNonce);
        if (isApi && pendingSetCookies.length === 0) {
          return withTrace;
        }
        return await attachCookies(withTrace, session, booted.appKey, booted.clock.unixSeconds(), pendingSetCookies, {
          maxAge: sessionMaxAge,
          incoming: incomingCookies?.get(SESSION_COOKIE_NAME),
        });
      } catch (error) {
        const errorResponse = await renderError(
          error,
          request,
          isApi ? null : session,
          getLoginUrl,
          inertiaCfg,
          entry.group,
          ctx.cspNonce,
          errorHooks,
        );
        const withTrace = withHookHeaders(
          activeTraceparent ? attachTraceHeader(errorResponse, activeTraceparent) : errorResponse,
          headerHooks,
          ctx.cspNonce,
        );
        if (isApi && pendingSetCookies.length === 0) {
          return withTrace;
        }
        return await attachCookies(withTrace, session, booted.appKey, booted.clock.unixSeconds(), pendingSetCookies, {
          maxAge: sessionMaxAge,
          incoming: incomingCookies?.get(SESSION_COOKIE_NAME),
        });
      }
    },
  };

  return app;
}

function stripTokenField(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === "_token") continue;
    out[k] = v;
  }
  return out;
}

/** The decoded body: an object for forms and JSON objects, and whatever a JSON body holds otherwise (a list, a string). */
function parseRequestBody(request: Request, rawBodyText: string | null): unknown {
  if (!rawBodyText) return {};
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(rawBodyText) as unknown;
    } catch {
      return {};
    }
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const out: Record<string, unknown> = {};
    const form = new URLSearchParams(rawBodyText);
    for (const [key, value] of form.entries()) {
      if (key === "_token") continue;
      out[key] = value;
    }
    return out;
  }
  return {};
}

/**
 * Where `redirect.back()` and failed validation go: the request's `Referer` when it is a path on this host or a URL
 * on this request's origin, else `fallback`. Browsers read `//evil.example` and `/\evil.example` as another host
 * and drop tabs and newlines first (so `/<TAB>/evil.example` is one too), and no browser sends a backslash, tab,
 * CR or LF in a `Referer`, so any referer containing one is ignored.
 */
export function safeRedirectBack(request: Request, fallback = "/"): string {
  const raw = request.headers.get("referer") ?? "";
  if (/[\\\t\r\n]/.test(raw)) return fallback;
  const referer = raw.trim();
  if (!referer) return fallback;
  if (referer.startsWith("/") && !referer.startsWith("//")) {
    return referer;
  }
  try {
    const reqUrl = new URL(request.url);
    const refUrl = new URL(referer);
    if (refUrl.origin === reqUrl.origin) {
      return `${refUrl.pathname}${refUrl.search}${refUrl.hash}` || "/";
    }
  } catch {
    // Ignore malformed referer headers.
  }
  return fallback;
}

async function finalizeResponse(
  result: HandlerResponse,
  request: Request,
  ctx: RequestContext<any, any, any, any>,
  session: SessionStore | null,
  inertiaCfg?: InertiaMiddlewareConfig,
  appEnv = "production",
  routePath?: string,
  devtoolsHosts?: string | readonly string[],
): Promise<Response> {
  if (result instanceof Response) {
    return result;
  }

  if (result.kind === "json") {
    return new Response(JSON.stringify(result.data), {
      status: result.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...result.headers,
      },
    });
  }

  if (result.kind === "redirect") {
    if (result.flash && session) {
      for (const [k, v] of Object.entries(result.flash)) {
        session.flash(k, v);
      }
    }
    const method = request.method.toUpperCase();
    const isInertiaMutating =
      request.headers.get("x-inertia") === "true" &&
      (method === "PUT" || method === "PATCH" || method === "DELETE");
    const status = isInertiaMutating ? 303 : result.status;
    const location = result.isBack ? safeRedirectBack(request, result.location) : result.location;
    return new Response(null, {
      status,
      headers: { Location: location },
    });
  }

  if (result.kind === "inertia") {
    const shared = inertiaCfg?.share ? inertiaCfg.share(ctx) : {};
    return resolveInertiaResponse({
      payload: result,
      request,
      url: ctx.url,
      shared,
      errors: session?.getErrors(),
      config: inertiaCfg,
      session,
      appEnv,
      routePath,
      devtoolsHosts,
    });
  }

  return new Response("Internal Server Error", { status: 500 });
}

async function renderError(
  error: unknown,
  request: Request,
  session: SessionStore | null,
  getLoginUrl: () => string,
  inertiaCfg?: InertiaMiddlewareConfig,
  group: "web" | "api" = "web",
  cspNonce?: string,
  errorHooks?: HttpErrorOptions,
): Promise<Response> {
  if (errorHooks?.render) {
    const custom = await errorHooks.render(error, request, session);
    if (custom instanceof Response) {
      return custom;
    }
    if (custom && custom.kind === "redirect") {
      if (custom.flash && session) {
        for (const [k, v] of Object.entries(custom.flash)) {
          session.flash(k, v);
        }
      }
      const location = custom.isBack ? safeRedirectBack(request, custom.location) : custom.location;
      return new Response(null, {
        status: custom.status,
        headers: { Location: location },
      });
    }
  }

  const accept = request.headers.get("accept") ?? "";
  const wantsJson = group === "api" || accept.includes("application/json");
  const wantsHtmlPage = group === "web" && !wantsJson && accept.includes("text/html") && Boolean(cspNonce);

  if (error instanceof ValidationError) {
    if (!wantsJson && session && group === "web") {
      session.flashErrors(error.errors);
      const backTo = safeRedirectBack(request, "/");
      return new Response(null, { status: 303, headers: { Location: backTo } });
    }
    return new Response(JSON.stringify({ message: error.message, errors: error.errors }), {
      status: 422,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  if (error instanceof AuthenticationError) {
    if (!wantsJson && group === "web") {
      return new Response(null, { status: 302, headers: { Location: getLoginUrl() } });
    }
    return new Response(JSON.stringify({ message: error.message }), {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  if (error instanceof TokenMismatchError) {
    if (wantsHtmlPage) {
      return new Response(renderBuiltInErrorPage(403, error.message, cspNonce), {
        status: 403,
        headers: {
          "content-type": "text/html; charset=utf-8",
          ...error.headers,
        },
      });
    }
    return new Response(JSON.stringify({ message: error.message }), {
      status: 403,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...error.headers,
      },
    });
  }

  if (error instanceof AuthorizationError) {
    if (wantsHtmlPage) {
      return new Response(renderBuiltInErrorPage(403, error.message, cspNonce), {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(JSON.stringify({ message: error.message }), {
      status: 403,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  if (error instanceof ModelNotFoundError) {
    if (wantsHtmlPage) {
      return new Response(renderBuiltInErrorPage(404, error.message, cspNonce), {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    return new Response(JSON.stringify({ message: error.message }), {
      status: 404,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  if (error instanceof TooManyRequestsError) {
    return new Response(JSON.stringify({ message: error.message }), {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...error.headers,
      },
    });
  }

  if (error instanceof HttpAbortError) {
    if (wantsHtmlPage) {
      return new Response(renderBuiltInErrorPage(error.status, error.message, cspNonce), {
        status: error.status,
        headers: { "content-type": "text/html; charset=utf-8", ...error.headers },
      });
    }
    return new Response(JSON.stringify({ message: error.message }), {
      status: error.status,
      headers: { "content-type": "application/json; charset=utf-8", ...error.headers },
    });
  }

  console.error("[laravel-ts] unhandled error:", error);
  if (wantsHtmlPage) {
    return new Response(renderBuiltInErrorPage(500, "Internal Server Error", cspNonce), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  const errorComponent = inertiaCfg?.errorPage ?? "Error";
  return new Response(JSON.stringify({ message: "Internal Server Error", component: errorComponent }), {
    status: 500,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function attachTraceHeader(response: Response, traceparent: string): Response {
  if (!traceparent) return response;
  const headers = new Headers(response.headers);
  if (!headers.has("traceparent")) {
    headers.set("traceparent", traceparent);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function attachCookies(
  response: Response,
  session: SessionStore | null,
  appKey: string,
  nowUnixSeconds: number,
  extraCookies: readonly string[],
  sessionCookie: { readonly maxAge?: number; readonly incoming?: string } = {},
): Promise<Response> {
  const writeSession = session !== null && session.hasChanges();
  // An unchanged session that arrived in a valid cookie gets that same cookie back with a fresh `Max-Age`, so
  // the lifetime counts from the last request, not from the last change.
  const renewSession =
    !writeSession && session !== null && sessionCookie.maxAge !== undefined && sessionCookie.incoming !== undefined;
  if (!writeSession && !renewSession && extraCookies.length === 0) {
    return response;
  }

  const headers = new Headers(response.headers);
  if (writeSession) {
    headers.append("set-cookie", await session.toSetCookieHeader(appKey, nowUnixSeconds, sessionCookie.maxAge));
  } else if (renewSession) {
    headers.append(
      "set-cookie",
      serializeCookie(SESSION_COOKIE_NAME, sessionCookie.incoming!, {
        httpOnly: true,
        sameSite: "Lax",
        maxAge: sessionCookie.maxAge,
      }),
    );
  }
  for (const cookie of extraCookies) {
    headers.append("set-cookie", cookie);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
