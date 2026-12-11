import type { Clock, Duration } from "./clock.js";

export interface HttpClientResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Headers;
  readonly url: string;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
  throw(): HttpClientResponse;
}

export class HttpClientRequestError extends Error {
  constructor(
    public readonly response: HttpClientResponse,
    message = `HTTP request failed with status ${response.status} (${response.url}).`,
  ) {
    super(message);
    this.name = "HttpClientRequestError";
  }
}

export interface HttpClient {
  baseUrl(url: string): HttpClient;
  withToken(token: string, type?: string): HttpClient;
  withHeaders(headers: Record<string, string>): HttpClient;
  acceptJson(): HttpClient;
  asForm(): HttpClient;
  redactUrl(): HttpClient;
  timeout(duration: Duration): HttpClient;
  retry(times: number, delay?: Duration): HttpClient;
  get(url: string, query?: Record<string, string | number | boolean | undefined>): Promise<HttpClientResponse>;
  post(url: string, body?: unknown): Promise<HttpClientResponse>;
  put(url: string, body?: unknown): Promise<HttpClientResponse>;
  patch(url: string, body?: unknown): Promise<HttpClientResponse>;
  delete(url: string, body?: unknown): Promise<HttpClientResponse>;
  send(method: string, url: string, body?: unknown): Promise<HttpClientResponse>;
}

export type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

interface ClientConfig {
  readonly clock: Clock;
  readonly fetchImpl: FetchLike;
  readonly base?: string;
  readonly headers: Record<string, string>;
  readonly contentType: "json" | "form";
  readonly shouldRedactUrl: boolean;
  readonly timeoutMs?: number;
  readonly retryTimes: number;
  readonly retryDelayMs: number;
}

/**
 * Strips userinfo, path, query, and fragment from a URL so webhook secrets are not leaked in errors or logs.
 */
export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}/[redacted]`;
  } catch {
    return "[redacted-url]";
  }
}

function wrapResponse(res: Response, displayUrl?: string): HttpClientResponse {
  const effectiveUrl = displayUrl ?? res.url;
  const wrapped: HttpClientResponse = {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    url: effectiveUrl,
    json<T = unknown>() {
      return res.json() as Promise<T>;
    },
    text() {
      return res.text();
    },
    throw() {
      if (!res.ok) {
        throw new HttpClientRequestError(wrapped);
      }
      return wrapped;
    },
  };
  return wrapped;
}

function buildTargetUrl(base: string | undefined, url: string, query?: Record<string, string | number | boolean | undefined>): string {
  const full = base && !/^https?:\/\//i.test(url)
    ? `${base.replace(/\/+$/, "")}/${url.replace(/^\/+/, "")}`
    : url;
  if (!query) return full;
  const parsed = new URL(full);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) {
      parsed.searchParams.set(k, String(v));
    }
  }
  return parsed.toString();
}

function buildClient(cfg: ClientConfig): HttpClient {
  const clone = (patch: Partial<ClientConfig>): HttpClient => buildClient({ ...cfg, ...patch });

  return {
    baseUrl(url) {
      return clone({ base: url });
    },
    withToken(token, type = "Bearer") {
      return clone({ headers: { ...cfg.headers, authorization: `${type} ${token}` } });
    },
    withHeaders(headers) {
      return clone({ headers: { ...cfg.headers, ...headers } });
    },
    acceptJson() {
      return clone({ headers: { ...cfg.headers, accept: "application/json" } });
    },
    asForm() {
      return clone({ contentType: "form" });
    },
    redactUrl() {
      return clone({ shouldRedactUrl: true });
    },
    timeout(duration) {
      return clone({ timeoutMs: duration.milliseconds });
    },
    retry(times, delay) {
      return clone({
        retryTimes: Math.max(0, times),
        retryDelayMs: delay?.milliseconds ?? 50,
      });
    },
    get(url, query) {
      return this.send("GET", buildTargetUrl(cfg.base, url, query));
    },
    post(url, body) {
      return this.send("POST", url, body);
    },
    put(url, body) {
      return this.send("PUT", url, body);
    },
    patch(url, body) {
      return this.send("PATCH", url, body);
    },
    delete(url, body) {
      return this.send("DELETE", url, body);
    },
    async send(method, url, body) {
      const targetUrl = buildTargetUrl(cfg.base, url);
      const headers = new Headers(cfg.headers);
      let serializedBody: string | undefined;

      if (body !== undefined && body !== null && method.toUpperCase() !== "GET") {
        if (typeof body === "string") {
          serializedBody = body;
        } else if (cfg.contentType === "form" && typeof body === "object") {
          const params = new URLSearchParams();
          for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
            if (v !== undefined && v !== null) params.set(k, String(v));
          }
          serializedBody = params.toString();
          if (!headers.has("content-type")) {
            headers.set("content-type", "application/x-www-form-urlencoded");
          }
        } else {
          serializedBody = JSON.stringify(body);
          if (!headers.has("content-type")) {
            headers.set("content-type", "application/json");
          }
        }
      }

      const maxAttempts = 1 + cfg.retryTimes;
      let lastError: unknown;
      let lastResponse: HttpClientResponse | null = null;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const controller = cfg.timeoutMs ? new AbortController() : null;
        const timer = controller && cfg.timeoutMs
          ? setTimeout(() => controller.abort(new Error(`Request timed out after ${cfg.timeoutMs}ms`)), cfg.timeoutMs)
          : null;

        try {
          const response = await cfg.fetchImpl(targetUrl, {
            method: method.toUpperCase(),
            headers,
            body: serializedBody,
            signal: controller?.signal,
          });
          if (timer !== null) clearTimeout(timer);
          const wrapped = wrapResponse(
            response,
            cfg.shouldRedactUrl ? redactUrl(response.url || targetUrl) : undefined,
          );
          if (wrapped.status < 500 || attempt === maxAttempts) {
            return wrapped;
          }
          lastResponse = wrapped;
        } catch (err) {
          if (timer !== null) clearTimeout(timer);
          lastError = err;
          if (attempt === maxAttempts) {
            throw err;
          }
        }

        if (cfg.retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, cfg.retryDelayMs));
        }
      }

      if (lastResponse) return lastResponse;
      throw lastError ?? new Error("HTTP request failed");
    },
  };
}

export function createHttpClient(options: {
  readonly clock: Clock;
  readonly fetchImpl?: FetchLike;
}): HttpClient {
  return buildClient({
    clock: options.clock,
    fetchImpl: options.fetchImpl ?? ((input, init) => fetch(input, init)),
    headers: {},
    contentType: "json",
    shouldRedactUrl: false,
    retryTimes: 0,
    retryDelayMs: 50,
  });
}

export interface RecordedHttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
  json<T = unknown>(): T | null;
}

export interface FakeHttpResponseSpec {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly body?: unknown;
}

type FakeHttpMatcher = string | RegExp | ((req: RecordedHttpRequest) => boolean);
type FakeHttpResponder =
  | FakeHttpResponseSpec
  | ((req: RecordedHttpRequest) => FakeHttpResponseSpec | Promise<FakeHttpResponseSpec>);

/**
 * Outbound HTTP fake for testing without touching the network.
 */
export class FakeHttp {
  readonly recorded: RecordedHttpRequest[] = [];
  private readonly stubs: Array<{ matcher: FakeHttpMatcher; responder: FakeHttpResponder }> = [];
  private strayBlocked = false;

  constructor(private readonly clock: Clock) {}

  stub(matcher: FakeHttpMatcher, responder: FakeHttpResponder): this {
    this.stubs.push({ matcher, responder });
    return this;
  }

  preventStrayRequests(enabled = true): this {
    this.strayBlocked = enabled;
    return this;
  }

  asClient(): HttpClient {
    return createHttpClient({
      clock: this.clock,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const rawHeaders = new Headers(init?.headers);
        const headerObj: Record<string, string> = {};
        rawHeaders.forEach((value, key) => {
          headerObj[key.toLowerCase()] = value;
        });
        const body = typeof init?.body === "string" ? init.body : null;
        const reqRecord: RecordedHttpRequest = {
          method,
          url,
          headers: headerObj,
          body,
          json<T = unknown>() {
            if (!body) return null;
            try {
              return JSON.parse(body) as T;
            } catch {
              return null;
            }
          },
        };
        this.recorded.push(reqRecord);

        const match = this.findMatch(reqRecord);
        if (!match) {
          if (this.strayBlocked) {
            throw new Error(`Stray HTTP request blocked by FakeHttp: ${method} ${url}`);
          }
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        const spec =
          typeof match.responder === "function" ? await match.responder(reqRecord) : match.responder;
        const status = spec.status ?? 200;
        const headers = new Headers(spec.headers);
        let responseBody: string | null = null;
        if (spec.body !== undefined) {
          if (typeof spec.body === "string") {
            responseBody = spec.body;
          } else {
            responseBody = JSON.stringify(spec.body);
            if (!headers.has("content-type")) {
              headers.set("content-type", "application/json; charset=utf-8");
            }
          }
        }
        return new Response(responseBody, { status, headers });
      },
    });
  }

  assertSent(predicate: (req: RecordedHttpRequest) => boolean): void {
    if (!this.recorded.some(predicate)) {
      throw new Error("Expected matching outbound HTTP request to be sent, but none was recorded.");
    }
  }

  assertSentCount(expected: number): void {
    if (this.recorded.length !== expected) {
      throw new Error(`Expected ${expected} outbound HTTP request(s), got ${this.recorded.length}.`);
    }
  }

  assertNothingSent(): void {
    if (this.recorded.length > 0) {
      throw new Error(
        `Expected no outbound HTTP requests, but found ${this.recorded.length}: ${this.recorded.map((r) => `${r.method} ${r.url}`).join(", ")}`,
      );
    }
  }

  private findMatch(req: RecordedHttpRequest) {
    for (let i = this.stubs.length - 1; i >= 0; i--) {
      const candidate = this.stubs[i]!;
      if (typeof candidate.matcher === "string") {
        const pattern = candidate.matcher;
        if (pattern === "*" || req.url === pattern || req.url.startsWith(pattern) || matchWildcard(pattern, req.url)) {
          return candidate;
        }
      } else if (candidate.matcher instanceof RegExp) {
        if (candidate.matcher.test(req.url)) return candidate;
      } else if (candidate.matcher(req)) {
        return candidate;
      }
    }
    return null;
  }
}

function matchWildcard(pattern: string, target: string): boolean {
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(target);
}
