import { TokenMismatchError, hmacSign, hmacVerify } from "@tamarak/laravel-ts-core";
import type { SessionStore } from "./session.js";

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function createCsrfToken(appKey: string, session: SessionStore): Promise<string> {
  const sig = await hmacSign(appKey, session.csrfToken, "csrf");
  return `${session.csrfToken}.${sig}`;
}

export async function verifyCsrfRequest(
  appKey: string,
  session: SessionStore,
  request: Request,
  rawBodyText: string | null,
  parsedBody?: Record<string, unknown> | null,
): Promise<void> {
  if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
    return;
  }

  let candidate = request.headers.get("x-csrf-token") ?? request.headers.get("x-xsrf-token");

  if (!candidate && parsedBody && typeof parsedBody._token === "string") {
    candidate = parsedBody._token;
  }

  if (!candidate && rawBodyText) {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = new URLSearchParams(rawBodyText);
      candidate = form.get("_token");
    } else if (contentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(rawBodyText) as Record<string, unknown>;
        if (typeof parsed._token === "string") {
          candidate = parsed._token;
        }
      } catch {
        // Ignore malformed JSON here; body parser will handle it.
      }
    }
  }

  if (!candidate) {
    throw new TokenMismatchError();
  }

  const dot = candidate.indexOf(".");
  if (dot <= 0) {
    throw new TokenMismatchError();
  }

  const token = candidate.slice(0, dot);
  const sig = candidate.slice(dot + 1);
  if (token !== session.csrfToken) {
    throw new TokenMismatchError();
  }

  const valid = await hmacVerify(appKey, token, sig, "csrf");
  if (!valid) {
    throw new TokenMismatchError();
  }
}
