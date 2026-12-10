import type { AppName } from "./config";
import { describeCookie, parseSetCookie, cookieIdentity } from "./cookies";
import type { CookieInfo, NormalizedBody, NormalizedResponse, RawResponse } from "./types";

/**
 * Replaces values that change from run to run with stable placeholders (`<session#1>`). The number says which values
 * were the same: a session id that stays the same across responses is always `<session#1>`, a rotated one `<session#2>`.
 */
export class Masker {
  private readonly seen = new Map<string, number>();
  private readonly counts = new Map<string, number>();
  private readonly lastIdentity = new Map<string, string>();

  /**
   * How a cookie's identity relates to the previous one set under the same key (`jar/cookie`): `<new>` the first time,
   * `<same>` when the server re-sent the same session or token, `<changed>` when it replaced it.
   */
  track(key: string, identity: string): "<new>" | "<same>" | "<changed>" {
    const previous = this.lastIdentity.get(key);
    this.lastIdentity.set(key, identity);
    return previous === undefined ? "<new>" : previous === identity ? "<same>" : "<changed>";
  }

  mask(kind: string, value: string): string {
    const key = `${kind}\0${value}`;
    let n = this.seen.get(key);
    if (n === undefined) {
      n = (this.counts.get(kind) ?? 0) + 1;
      this.counts.set(kind, n);
      this.seen.set(key, n);
    }
    return `<${kind}#${n}>`;
  }
}

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Mask volatile fragments inside free text: timestamps, uuids, the app's own origin, signature and expiry values. */
export function maskText(text: string): string {
  return text
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "<origin>")
    .replace(ISO_TIMESTAMP, "<timestamp>")
    .replace(UUID, "<uuid>")
    .replace(/([?&]signature=)[^&\s"']+/g, "$1<signature>")
    .replace(/([?&]expires=)\d+/g, "$1<expires>");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  if (typeof value === "string") return maskText(value);
  return value;
}

function isInertiaPage(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && "component" in (value as object) && "props" in (value as object);
}

function normalizeInertiaPage(page: Record<string, unknown>): unknown {
  const copy: Record<string, unknown> = { ...page };
  if (typeof copy.version === "string") copy.version = copy.version === "" ? "<empty>" : "<version>";
  // The order of the list of shared prop names carries no meaning.
  if (Array.isArray(copy.sharedProps)) copy.sharedProps = [...(copy.sharedProps as unknown[])].map(String).sort();
  return canonical(copy);
}

/** Decode the entities an HTML escaper may use for the same character: named, decimal (`&#34;`) or hex (`&#x22;`). */
function unescapeHtml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The Inertia page object of a response: the JSON body of an X-Inertia response, or the HTML `data-page` payload. */
export function readInertiaPage(response: RawResponse): Record<string, unknown> | null {
  const header = (name: string) => response.headers.find(([key]) => key === name)?.[1];
  const contentType = header("content-type") ?? "";
  if (contentType.includes("json")) {
    try {
      const parsed = JSON.parse(response.bodyText) as unknown;
      return isInertiaPage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  const script = /<script[^>]*\bdata-page="app"[^>]*>([\s\S]*?)<\/script>/i.exec(response.bodyText);
  const attribute = /\bdata-page=(?:'([^']*)'|"([^"]*)")/i.exec(response.bodyText);
  const raw = script?.[1] ?? (attribute ? unescapeHtml(attribute[1] ?? attribute[2] ?? "") : null);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isInertiaPage(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function visibleText(html: string): string {
  return unescapeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/** The text of every element that carries `data-probe="name"`, for pages written for the harness (see the overlays). */
function readProbes(html: string): Record<string, string> | null {
  const found: Record<string, string> = {};
  for (const match of html.matchAll(/<(\w+)[^>]*\bdata-probe="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g)) {
    found[match[2] ?? ""] = maskText(unescapeHtml((match[3] ?? "").replace(/<[^>]+>/g, "")).trim());
  }
  return Object.keys(found).length > 0 ? Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b))) : null;
}

function normalizeBody(response: RawResponse): NormalizedBody {
  const contentType = (response.headers.find(([key]) => key === "content-type")?.[1] ?? "").toLowerCase();
  const text = response.bodyText;
  if (text.length === 0) return { kind: "empty" };

  if (contentType.includes("json")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      return { kind: "json", json: isInertiaPage(parsed) ? normalizeInertiaPage(parsed) : canonical(parsed) };
    } catch {
      return { kind: "text", text: maskText(text.slice(0, 300)) };
    }
  }
  if (contentType.includes("html")) {
    const page = readInertiaPage(response);
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
    const probes = readProbes(text);
    return {
      kind: "html",
      title: title === undefined ? null : maskText(unescapeHtml(title).trim()),
      inertia: page ? normalizeInertiaPage(page) : null,
      // A page that marks values with `data-probe` is compared value by value, so a difference in one of them does not hide inside the page's text.
      text: page || probes ? "" : maskText(visibleText(text)).slice(0, 300),
      ...(probes ? { probes } : {}),
    };
  }
  if (contentType.startsWith("text/")) return { kind: "text", text: maskText(text.trim().slice(0, 300)) };
  return { kind: "other", contentType };
}

/** Headers the transport layer sets on its own; they say nothing about the framework. */
const DROPPED_HEADERS = new Set(["date", "server", "connection", "keep-alive", "transfer-encoding", "content-encoding", "set-cookie"]);
/** Headers whose presence is kept but whose value changes per request or per host. */
const MASKED_HEADERS = new Set(["x-request-id", "traceparent", "tracestate", "etag", "last-modified", "expires"]);
const SORTED_LIST_HEADERS = new Set(["allow", "vary", "access-control-allow-methods", "access-control-allow-headers", "access-control-expose-headers", "cache-control"]);

function relativeTarget(value: string): string {
  return maskText(value.replace(/^http:\/\/127\.0\.0\.1:\d+(?=\/|$)/, "") || "/");
}

function normalizeContentType(value: string): string {
  const [type, ...params] = value.split(";").map((part) => part.trim());
  const mediaType = type?.toLowerCase() ?? "";
  const isJson = mediaType === "application/json" || mediaType.endsWith("+json");
  const normalizedParams = params
    .filter(Boolean)
    .map((param) => param.toLowerCase().replace(/\s+/g, ""))
    // JSON is always UTF-8 (RFC 8259), so a charset parameter on it changes nothing for a client.
    .filter((param) => !(isJson && param === "charset=utf-8"))
    .sort();
  return [mediaType, ...normalizedParams].join("; ");
}

function normalizeHeaders(raw: RawResponse): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of raw.headers) {
    if (DROPPED_HEADERS.has(name)) continue;
    if (MASKED_HEADERS.has(name)) out[name] = "<masked>";
    else if (name === "content-length") out[name] = "<length>";
    else if (name === "content-type") out[name] = normalizeContentType(value);
    else if (name === "location" || name === "x-inertia-location") out[name] = relativeTarget(value);
    else if (name === "x-inertia-version") out[name] = value === "" ? "<empty>" : "<version>";
    else if (SORTED_LIST_HEADERS.has(name)) {
      out[name] = value
        .split(",")
        .map((token) => token.trim())
        .filter(Boolean)
        .map((token) => (name === "allow" ? token.toUpperCase() : token.toLowerCase()))
        .sort()
        .join(", ");
    } else out[name] = maskText(value);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

export async function normalizeResponse(
  app: AppName,
  raw: RawResponse,
  masker: Masker,
  responseTime: number,
  jar: string,
): Promise<NormalizedResponse> {
  const cookies: Record<string, CookieInfo> = {};
  for (const line of raw.setCookies) {
    const parsed = parseSetCookie(line);
    if (!parsed) continue;
    const identity = parsed.value === "" ? "<empty>" : masker.track(`${jar}/${parsed.name}`, await cookieIdentity(app, parsed.name, parsed.value));
    cookies[parsed.name] = describeCookie(parsed, identity, responseTime);
  }
  return {
    status: raw.status,
    headers: normalizeHeaders(raw),
    cookies: Object.fromEntries(Object.entries(cookies).sort(([a], [b]) => a.localeCompare(b))),
    body: normalizeBody(raw),
  };
}
