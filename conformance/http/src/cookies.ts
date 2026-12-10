import { createDecipheriv } from "node:crypto";
import { unsealCookieValue } from "../../../packages/http/src/cookies";
import { APP_KEY, type AppName } from "./config";
import type { CookieInfo } from "./types";

export interface ParsedSetCookie {
  name: string;
  value: string;
  attributes: Map<string, string>;
}

export function parseSetCookie(line: string): ParsedSetCookie | null {
  const parts = line.split(";").map((part) => part.trim());
  const first = parts.shift();
  if (!first) return null;
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const i = part.indexOf("=");
    const key = (i === -1 ? part : part.slice(0, i)).trim().toLowerCase();
    attributes.set(key, i === -1 ? "" : part.slice(i + 1).trim());
  }
  return { name: first.slice(0, eq), value: first.slice(eq + 1), attributes };
}

/** A minimal cookie jar. Every harness request goes to one origin, so cookies are matched by name only. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  names(): string[] {
    return [...this.cookies.keys()].sort();
  }

  get(name: string): string | undefined {
    return this.cookies.get(name);
  }

  apply(setCookies: string[], now: number): void {
    for (const line of setCookies) {
      const cookie = parseSetCookie(line);
      if (!cookie) continue;
      const maxAge = cookie.attributes.get("max-age");
      const expires = cookie.attributes.get("expires");
      const expired =
        (maxAge !== undefined && Number(maxAge) <= 0) ||
        (expires !== undefined && !Number.isNaN(Date.parse(expires)) && Date.parse(expires) <= now);
      if (expired || cookie.value === "") this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
  }

  header(extra: Record<string, string> = {}): string | undefined {
    const merged = new Map(this.cookies);
    for (const [name, value] of Object.entries(extra)) merged.set(name, value);
    if (merged.size === 0) return undefined;
    return [...merged.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

export function describeCookie(cookie: ParsedSetCookie, identity: string, responseTime: number): CookieInfo {
  const maxAgeRaw = cookie.attributes.get("max-age");
  let maxAge: CookieInfo["maxAge"] = "absent";
  if (maxAgeRaw !== undefined) {
    const n = Number(maxAgeRaw);
    maxAge = Number.isNaN(n) ? "invalid" : n > 0 ? "positive" : "zero";
  }
  const expiresRaw = cookie.attributes.get("expires");
  let expires: CookieInfo["expires"] = "absent";
  if (expiresRaw !== undefined) {
    const t = Date.parse(expiresRaw);
    expires = Number.isNaN(t) ? "invalid" : t <= responseTime ? "past" : "future";
  }
  return {
    value: identity,
    path: cookie.attributes.get("path") ?? null,
    domain: cookie.attributes.get("domain") ?? null,
    httpOnly: cookie.attributes.has("httponly"),
    secure: cookie.attributes.has("secure"),
    sameSite: cookie.attributes.get("samesite")?.toLowerCase() ?? null,
    maxAge,
    expires,
  };
}

const keyBytes = Buffer.from(APP_KEY.replace(/^base64:/, ""), "base64");

/** Decrypt a Laravel `{iv, value, mac}` payload (AES-256-CBC), as the Rust and Go apps write cookies. */
export function laravelDecrypt(encoded: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(safeDecodeURIComponent(encoded), "base64").toString("utf8")) as {
      iv: string;
      value: string;
    };
    const decipher = createDecipheriv("aes-256-cbc", keyBytes, Buffer.from(payload.iv, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(payload.value, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Laravel prefixes encrypted cookie values with an HMAC of the cookie name; drop it to reach the value itself. */
export function stripCookiePrefix(plaintext: string): string {
  return plaintext.replace(/^[0-9a-f]{40,64}\|/, "");
}

/**
 * What a cookie's value stands for, so masked traces can say "the same session" or "a new one" even though the
 * ciphertext changes on every response. Falls back to the raw value for cookies the harness cannot open.
 */
export async function cookieIdentity(app: AppName, name: string, value: string): Promise<string> {
  if (app === "ts" && name === "laravel_session") {
    const unsealed = await unsealCookieValue(APP_KEY, name, safeDecodeURIComponent(value));
    if (unsealed) {
      try {
        const payload = JSON.parse(unsealed) as { id?: string };
        if (payload.id) return payload.id;
      } catch {
        return unsealed;
      }
    }
    return value;
  }
  if (app !== "ts" && (name === "laravel_session" || name === "XSRF-TOKEN")) {
    const plain = laravelDecrypt(value);
    if (plain) return stripCookiePrefix(plain);
  }
  return value;
}
