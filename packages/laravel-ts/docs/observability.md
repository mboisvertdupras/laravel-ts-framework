# Observability, OpenTelemetry & Context

- **Scoped Context (`ctx.context`):** Stores request metadata (`request_id`, `http.method`, `http.path`) and automatically propagates into queued jobs.
- **Request Memoization (`ctx.once`):** `await ctx.once("key", fn)` caches per-request expensive computations.
- **Structured JSON Logging (`ctx.logger`):** `ConsoleJsonLogger` (JSON lines stamped with `ctx.clock.now().toISOString()`) or `MemoryLogger` via `app.fakeLogger()`.
- **W3C Tracing & OTLP/HTTP Export (`ctx.tracer`):** `@tamarak/laravel-ts-http` parses incoming `traceparent`, wraps every request in an `"http.request"` span, and emits `traceparent` on the HTTP response. Use `OtlpHttpTracer` to export standard OTLP/HTTP JSON batches (`resourceSpans`) over `HttpClient`, or `MemoryTracer` (`app.fakeTracer()`) in tests.
