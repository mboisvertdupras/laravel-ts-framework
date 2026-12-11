import { AuthenticationError, AuthorizationError, TooManyRequestsError, minutes } from "@tamarak/laravel-ts-core";
import type { HandlerResponse } from "./responses.js";
import { redirect } from "./responses.js";

export type NextMiddleware = () => Promise<HandlerResponse>;

/**
 * Headers a middleware wants on every response of the groups it is registered in, including the answers the
 * kernel builds itself (Inertia pages, redirects, 404/405, CSRF failures, validation redirects).
 */
export interface ResponseHeadersHook {
  /** Headers for one response; `nonce` is that request's CSP nonce when `cspNonce` is configured. */
  readonly headers: (nonce?: string) => Record<string, string>;
  /** Creates a nonce for a response that no middleware ran for (an unmatched route). */
  readonly cspNonce?: () => string;
}

export type MiddlewareFn<TCtx = any> = ((
  ctx: TCtx,
  next: NextMiddleware,
) => Promise<HandlerResponse> | HandlerResponse) & {
  isCors?: boolean;
  /** Set by `securityHeadersMiddleware`: the kernel applies these headers to every response of the group. */
  responseHeaders?: ResponseHeadersHook;
};

export interface MiddlewareConfig<TCtx = any> {
  readonly aliases?: Record<string, MiddlewareFn<TCtx>>;
  readonly web?: readonly unknown[];
  readonly api?: readonly MiddlewareFn<TCtx>[];
}

export function withResponseHeaders(res: HandlerResponse, extra: Record<string, string>): HandlerResponse {
  if (Object.keys(extra).length === 0) return res;
  if (res instanceof Response) {
    return setResponseHeaders(res, Object.entries(extra));
  }
  if (res.kind === "json") {
    return {
      ...res,
      headers: {
        ...res.headers,
        ...extra,
      },
    };
  }
  return res;
}

/** Adds `extra` to a response without replacing a header the response already carries. */
export function withMissingResponseHeaders(res: Response, extra: Record<string, string>): Response {
  const missing = Object.entries(extra).filter(([name]) => !res.headers.has(name));
  if (missing.length === 0) return res;
  return setResponseHeaders(res, missing);
}

/**
 * Applies `edit` to the headers of `res` and returns the response to serve.
 *
 * The headers are edited on the response itself where they are mutable. Rebuilding it from its body would lose
 * what the runtime derives from the original body type: Bun adds `Content-Type: text/plain;charset=utf-8` to
 * `new Response("text")` only when it serializes it, `headers.get("content-type")` is `null` before that, and a
 * Response rebuilt from the stream is served as `application/octet-stream`. Only a response with immutable
 * headers (`fetch()` results, `Response.redirect()`) is rebuilt; those carry their content-type explicitly.
 */
export function editResponseHeaders(res: Response, edit: (headers: Headers) => void): Response {
  try {
    edit(res.headers);
    return res;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    const headers = new Headers(res.headers);
    edit(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

function setResponseHeaders(res: Response, entries: readonly (readonly [string, string])[]): Response {
  return editResponseHeaders(res, (headers) => {
    for (const [name, value] of entries) headers.set(name, value);
  });
}

export interface CorsOptions {
  readonly origins?: string | readonly string[];
  readonly methods?: readonly string[];
  readonly allowedHeaders?: readonly string[];
  readonly exposedHeaders?: readonly string[];
  readonly credentials?: boolean;
  readonly maxAge?: number;
}

/**
 * Web-Standard CORS middleware handling preflight `OPTIONS` requests and response headers.
 */
export function corsMiddleware<TCtx extends { request: Request } = any>(options: CorsOptions = {}): MiddlewareFn<TCtx> {
  const allowedOrigins = options.origins ?? "*";
  const methods = (options.methods ?? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).join(", ");
  const allowedHeaders = (options.allowedHeaders ?? ["Content-Type", "Authorization", "X-Requested-With", "X-CSRF-Token", "X-Inertia"]).join(", ");
  const exposedHeaders = options.exposedHeaders?.join(", ");
  const maxAge = options.maxAge ?? 86_400;

  const resolveOrigin = (reqOrigin: string | null): string | null => {
    if (allowedOrigins === "*") {
      return options.credentials && reqOrigin ? reqOrigin : "*";
    }
    const list = typeof allowedOrigins === "string" ? [allowedOrigins] : allowedOrigins;
    if (!reqOrigin) return list[0] ?? null;
    return list.includes(reqOrigin) ? reqOrigin : null;
  };

  const mw: MiddlewareFn<TCtx> = async (ctx, next) => {
    const reqOrigin = ctx.request.headers.get("origin");
    const allowOrigin = resolveOrigin(reqOrigin);

    const corsHeaders: Record<string, string> = {};
    if (allowOrigin) {
      corsHeaders["access-control-allow-origin"] = allowOrigin;
      if (allowOrigin !== "*") {
        corsHeaders["vary"] = "Origin";
      }
    }
    if (options.credentials) {
      corsHeaders["access-control-allow-credentials"] = "true";
    }
    if (exposedHeaders) {
      corsHeaders["access-control-expose-headers"] = exposedHeaders;
    }

    if (ctx.request.method.toUpperCase() === "OPTIONS") {
      corsHeaders["access-control-allow-methods"] = methods;
      corsHeaders["access-control-allow-headers"] = allowedHeaders;
      corsHeaders["access-control-max-age"] = String(maxAge);
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const res = await next();
    return withResponseHeaders(res, corsHeaders);
  };
  mw.isCors = true;
  return mw;
}

export interface SecurityHeadersOptions {
  readonly hsts?: boolean;
  readonly frameOptions?: string;
  readonly referrerPolicy?: string;
  readonly contentSecurityPolicy?: string;
  readonly cspNonce?: () => string;
}

/**
 * Adds standard hardening response headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, optional `HSTS` & `CSP`)
 * to every response of the group it is registered in: handler responses, Inertia pages, redirects, and the kernel's own
 * answers (404, 405, CSRF failures, validation redirects). A header a response already carries is kept.
 * When `cspNonce` is provided, substitutes `{nonce}` inside `contentSecurityPolicy` and attaches `ctx.cspNonce`.
 */
export function securityHeadersMiddleware<TCtx = any>(options: SecurityHeadersOptions = {}): MiddlewareFn<TCtx> {
  const headers = (nonce?: string): Record<string, string> => {
    const extra: Record<string, string> = {
      "x-content-type-options": "nosniff",
      "x-frame-options": options.frameOptions ?? "SAMEORIGIN",
      "referrer-policy": options.referrerPolicy ?? "strict-origin-when-cross-origin",
    };
    if (options.hsts) {
      extra["strict-transport-security"] = "max-age=31536000; includeSubDomains";
    }
    if (options.contentSecurityPolicy) {
      extra["content-security-policy"] = nonce
        ? options.contentSecurityPolicy.replaceAll("{nonce}", nonce)
        : options.contentSecurityPolicy;
    }
    return extra;
  };

  const mw: MiddlewareFn<TCtx> = async (ctx, next) => {
    const nonce = options.cspNonce?.();
    if (nonce && typeof ctx === "object" && ctx !== null) {
      (ctx as { cspNonce?: string }).cspNonce = nonce;
    }
    const res = await next();
    return withResponseHeaders(res, headers(nonce));
  };
  mw.responseHeaders = { headers, cspNonce: options.cspNonce };
  return mw;
}

/**
 * Detects browser prefetch hints in `Sec-Purpose` lists (e.g. `prefetch;anonymous-client-ip`, `navigate, prefetch`).
 */
export function isPrefetchRequest(request: Request): boolean {
  const secPurpose = request.headers.get("sec-purpose");
  if (secPurpose) {
    const items = secPurpose.split(",").map((entry) => entry.split(";")[0]?.trim().toLowerCase());
    if (items.includes("prefetch")) return true;
  }
  const purpose = request.headers.get("purpose");
  return purpose?.trim().toLowerCase() === "prefetch";
}

/**
 * Extracts client IP respecting configured trusted proxies (`"*"` trusts only the immediate proxy hop; explicit lists walk right-to-left).
 */
export function clientIp(
  request: Request,
  trustedProxies: readonly string[] | "*" = "*",
): string {
  const cfIp = request.headers.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (hops.length > 0) {
      if (trustedProxies === "*") {
        return hops[hops.length - 1]!;
      }
      if (trustedProxies.length > 0) {
        const trusted = new Set(trustedProxies);
        for (let i = hops.length - 1; i >= 0; i--) {
          if (!trusted.has(hops[i]!)) {
            return hops[i]!;
          }
        }
        return hops[0]!;
      }
    }
  }
  return request.headers.get("x-real-ip")?.trim() || "127.0.0.1";
}

export function resolveBuiltInMiddleware(
  spec: string,
  aliases: Record<string, MiddlewareFn<any>>,
): MiddlewareFn<any> | null {
  if (spec === "auth") {
    return async (ctx, next) => {
      if (!ctx.auth.user()) {
        throw new AuthenticationError();
      }
      return next();
    };
  }

  if (spec === "guest") {
    return async (ctx, next) => {
      if (ctx.auth.user()) {
        return redirect.to("/", 302);
      }
      return next();
    };
  }

  if (spec === "signed") {
    return async (ctx, next) => {
      if (!(await ctx.verifySignedUrl())) {
        throw new AuthorizationError("Invalid or expired signature.");
      }
      return next();
    };
  }

  if (spec.startsWith("throttle:")) {
    const arg = spec.slice("throttle:".length).trim();
    return async (ctx, next) => {
      const named = ctx.rateLimiter.getNamed(arg);
      const ipOrUser =
        ctx.request.headers.get("cf-connecting-ip") ??
        ctx.request.headers.get("x-forwarded-for") ??
        (ctx.auth.user()?.id ? `user:${ctx.auth.user().id}` : "ip:local");

      let limit = 60;
      let window = minutes(1);
      let bucketKey = `throttle:${arg}:${ipOrUser}`;

      if (named) {
        const rule = named(ctx);
        limit = rule.limit;
        window = rule.window;
        if (rule.key) bucketKey = `throttle:${arg}:${rule.key}`;
      } else {
        const [maxStr, minsStr] = arg.split(",");
        const parsedMax = Number(maxStr);
        const parsedMins = Number(minsStr ?? "1");
        if (Number.isFinite(parsedMax) && parsedMax > 0) limit = parsedMax;
        if (Number.isFinite(parsedMins) && parsedMins > 0) window = minutes(parsedMins);
      }

      const check = await ctx.rateLimiter.attemptAsync(bucketKey, limit, window);
      if (!check.allowed) {
        throw new TooManyRequestsError(
          check.retryAfterSeconds,
          check.limit,
          check.remaining,
          check.resetAtUnix,
        );
      }

      const res = await next();
      return withResponseHeaders(res, {
        "x-ratelimit-limit": String(check.limit),
        "x-ratelimit-remaining": String(check.remaining),
        "x-ratelimit-reset": String(check.resetAtUnix),
      });
    };
  }

  return aliases[spec] ?? null;
}

export async function runMiddlewarePipeline<TCtx>(
  ctx: TCtx,
  middlewares: readonly MiddlewareFn<TCtx>[],
  handler: (ctx: TCtx) => Promise<HandlerResponse> | HandlerResponse,
): Promise<HandlerResponse> {
  let index = -1;

  async function dispatch(i: number): Promise<HandlerResponse> {
    if (i <= index) {
      throw new Error("Middleware next() called multiple times.");
    }
    index = i;
    const fn = middlewares[i];
    if (!fn) {
      return handler(ctx);
    }
    return fn(ctx, () => dispatch(i + 1));
  }

  return dispatch(0);
}
