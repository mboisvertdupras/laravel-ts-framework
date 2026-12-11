import type { Clock } from "./clock.js";
import { randomHex } from "./crypto.js";
import type { HttpClient } from "./http-client.js";

/**
 * Request/job-scoped contextual metadata bag that flows across logs, spans, and queued jobs.
 */
export class ContextStore {
  private readonly store = new Map<string, unknown>();

  constructor(initial?: Record<string, unknown>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.store.set(k, v);
      }
    }
  }

  add(key: string, value: unknown): this {
    this.store.set(key, value);
    return this;
  }

  get<T = unknown>(key: string): T | undefined {
    return this.store.get(key) as T | undefined;
  }

  has(key: string): boolean {
    return this.store.has(key);
  }

  forget(key: string): boolean {
    return this.store.delete(key);
  }

  all(): Record<string, unknown> {
    return Object.fromEntries(this.store.entries());
  }

  clone(): ContextStore {
    return new ContextStore(this.all());
  }
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  readonly level: LogLevel;
  readonly message: string;
  readonly timestamp: string;
  readonly context: Record<string, unknown>;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  withContext(fields: Record<string, unknown>): Logger;
}

export class ConsoleJsonLogger implements Logger {
  constructor(
    private readonly clock: Clock,
    private readonly baseContext: Record<string, unknown> = {},
  ) {}

  debug(message: string, meta?: Record<string, unknown>): void {
    this.write("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write("error", message, meta);
  }

  withContext(fields: Record<string, unknown>): Logger {
    return new ConsoleJsonLogger(this.clock, { ...this.baseContext, ...fields });
  }

  private write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    const line = JSON.stringify({
      level,
      message,
      timestamp: this.clock.now().toISOString(),
      ...this.baseContext,
      ...meta,
    });
    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}

export class MemoryLogger implements Logger {
  readonly entries: LogEntry[];

  constructor(
    private readonly clock: Clock,
    private readonly baseContext: Record<string, unknown> = {},
    sharedEntries?: LogEntry[],
  ) {
    this.entries = sharedEntries ?? [];
  }

  debug(message: string, meta?: Record<string, unknown>): void {
    this.push("debug", message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.push("info", message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.push("warn", message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.push("error", message, meta);
  }

  withContext(fields: Record<string, unknown>): Logger {
    return new MemoryLogger(this.clock, { ...this.baseContext, ...fields }, this.entries);
  }

  assertLogged(level: LogLevel, predicate?: (entry: LogEntry) => boolean): void {
    const matches = this.entries.filter((e) => e.level === level && (!predicate || predicate(e)));
    if (matches.length === 0) {
      throw new Error(`Expected log entry at level [${level}] matching predicate.`);
    }
  }

  private push(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    this.entries.push({
      level,
      message,
      timestamp: this.clock.now().toISOString(),
      context: { ...this.baseContext, ...meta },
    });
  }
}

export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly status: "ok" | "error";
  readonly attributes: Record<string, unknown>;
  readonly errorMessage?: string;
}

export interface Span {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  setAttribute(key: string, value: unknown): void;
  recordException(err: unknown): void;
  end(status?: "ok" | "error"): void;
}

export interface Tracer {
  startSpan(name: string, options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> }): Span;
  withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T> | T,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Promise<T>;
}

export function parseTraceparent(header: string | null | undefined): { traceId: string; parentSpanId: string } | null {
  if (!header) return null;
  const parts = header.trim().split("-");
  if (parts.length !== 4) return null;
  const [version, traceId, spanId] = parts;
  if (!version || version.length !== 2 || !traceId || traceId.length !== 32 || !spanId || spanId.length !== 16) {
    return null;
  }
  return { traceId, parentSpanId: spanId };
}

export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

export class MemoryTracer implements Tracer {
  readonly spans: SpanRecord[] = [];

  constructor(
    private readonly clock: Clock,
    private readonly onSpanEnd?: (record: SpanRecord) => void,
  ) {}

  startSpan(
    name: string,
    options: { parentTraceparent?: string | null; attributes?: Record<string, unknown> } = {},
  ): Span {
    const parsed = parseTraceparent(options.parentTraceparent);
    const traceId = parsed?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const parentSpanId = parsed?.parentSpanId;
    const startTimeMs = this.clock.now().getTime();
    const attributes: Record<string, unknown> = { ...(options.attributes ?? {}) };
    let status: "ok" | "error" = "ok";
    let errorMessage: string | undefined;
    let ended = false;

    const recordList = this.spans;
    const clock = this.clock;
    const onSpanEnd = this.onSpanEnd;

    return {
      traceId,
      spanId,
      parentSpanId,
      name,
      setAttribute(key, value) {
        attributes[key] = value;
      },
      recordException(err) {
        status = "error";
        errorMessage = err instanceof Error ? err.message : String(err);
      },
      end(finalStatus) {
        if (ended) return;
        ended = true;
        if (finalStatus) status = finalStatus;
        const record: SpanRecord = {
          traceId,
          spanId,
          parentSpanId,
          name,
          startTimeMs,
          endTimeMs: clock.now().getTime(),
          status,
          attributes,
          ...(errorMessage ? { errorMessage } : {}),
        };
        recordList.push(record);
        onSpanEnd?.(record);
      },
    };
  }

  async withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T> | T,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Promise<T> {
    const span = this.startSpan(name, options);
    try {
      const result = await fn(span);
      span.end("ok");
      return result;
    } catch (err) {
      span.recordException(err);
      span.end("error");
      throw err;
    }
  }
}

export class NoopTracer implements Tracer {
  startSpan(
    name: string,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Span {
    const parsed = parseTraceparent(options?.parentTraceparent);
    return {
      traceId: parsed?.traceId ?? "00000000000000000000000000000000",
      spanId: "0000000000000000",
      parentSpanId: parsed?.parentSpanId,
      name,
      setAttribute() {},
      recordException() {},
      end() {},
    };
  }

  async withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T> | T,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Promise<T> {
    return fn(this.startSpan(name, options));
  }
}

export interface OtlpExporterOptions {
  readonly endpoint: string;
  readonly http: HttpClient;
  readonly clock: Clock;
  readonly serviceName?: string;
  readonly headers?: Record<string, string>;
  readonly batchSize?: number;
}

/**
 * OpenTelemetry OTLP/HTTP JSON tracer encoding finished spans into `resourceSpans`
 * and posting batches via `HttpClient`.
 */
export class OtlpHttpTracer implements Tracer {
  private readonly inner: MemoryTracer;
  private readonly pending: SpanRecord[] = [];
  private readonly batchSize: number;

  constructor(private readonly options: OtlpExporterOptions) {
    this.batchSize = Math.max(1, options.batchSize ?? 10);
    this.inner = new MemoryTracer(options.clock, (record) => {
      this.pending.push(record);
      if (this.pending.length >= this.batchSize) {
        void this.flush();
      }
    });
  }

  startSpan(
    name: string,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Span {
    return this.inner.startSpan(name, options);
  }

  withSpan<T>(
    name: string,
    fn: (span: Span) => Promise<T> | T,
    options?: { parentTraceparent?: string | null; attributes?: Record<string, unknown> },
  ): Promise<T> {
    return this.inner.withSpan(name, fn, options);
  }

  get recorded(): readonly SpanRecord[] {
    return this.inner.spans;
  }

  async flush(): Promise<number> {
    if (this.pending.length === 0) return 0;
    const batch = this.pending.splice(0, this.pending.length);
    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              {
                key: "service.name",
                value: { stringValue: this.options.serviceName ?? "laravel-ts-app" },
              },
            ],
          },
          scopeSpans: [
            {
              scope: { name: "@tamarak/laravel-ts-core", version: "1.0.0" },
              spans: batch.map((s) => ({
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: s.name,
                kind: 2,
                startTimeUnixNano: String(BigInt(Math.max(0, s.startTimeMs)) * 1_000_000n),
                endTimeUnixNano: String(BigInt(Math.max(0, s.endTimeMs)) * 1_000_000n),
                attributes: Object.entries(s.attributes).map(([key, val]) => ({
                  key,
                  value:
                    typeof val === "number"
                      ? Number.isInteger(val)
                        ? { intValue: String(val) }
                        : { doubleValue: val }
                      : typeof val === "boolean"
                        ? { boolValue: val }
                        : { stringValue: String(val) },
                })),
                status: {
                  code: s.status === "error" ? 2 : 1,
                  ...(s.errorMessage ? { message: s.errorMessage } : {}),
                },
              })),
            },
          ],
        },
      ],
    };

    let client = this.options.http.acceptJson();
    if (this.options.headers) {
      client = client.withHeaders(this.options.headers);
    }
    const res = await client.post(this.options.endpoint, payload);
    res.throw();
    return batch.length;
  }
}
