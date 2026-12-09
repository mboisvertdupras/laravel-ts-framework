# HTTP Routing, Middleware, Uploads & Views

- **Zero-dependency radix router:** `web.get/post/put/patch/delete`, `web.any(...)`, `web.group(...)`, `web.resource(...)`, `web.fallback(...)` (`GET`/`HEAD` only), automatic `/api/*fallback` JSON `404`, and `405` JSON/text responses + `Allow` headers.
- **Built-in middleware aliases:** `"auth"`, `"guest"`, `"signed"` (HMAC URL signature verification), `"throttle:<name>"` or `"throttle:<limit>,<minutes>"` (backed by `CacheStore` when configured for distributed limits).
- **Hardening middleware:** `corsMiddleware(options)` (handles `OPTIONS` preflight `204` + CORS headers) and `securityHeadersMiddleware(options)` (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, optional `HSTS` & `CSP`).
- **Multipart uploads:** `ctx.file("avatar")` / `ctx.files("attachments")` returns `UploadedFile` (`originalName`, `mimeType`, `size`, `extension()`, `.store(ctx.storage, dir)`).
- **Server views & `<head>`:** `view(template, data, { head, layout })` and `HeadManager` provide XSS-escaped HTML rendering (`{{ key }}`) and `rawHtml()` / `{{{ key }}}` opt-in.
