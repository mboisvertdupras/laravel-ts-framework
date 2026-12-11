import { createHmac } from "node:crypto";
import { SystemClock, createSignedUrl, seconds } from "../../../packages/core/src/index";
import { APP_KEY, type AppName } from "./config";
import type { SignSpec } from "./types";

function splitPath(pathAndQuery: string): { path: string; query: string } {
  const i = pathAndQuery.indexOf("?");
  return i === -1 ? { path: pathAndQuery, query: "" } : { path: pathAndQuery.slice(0, i), query: pathAndQuery.slice(i + 1) };
}

function join(path: string, query: string): string {
  return query ? `${path}?${query}` : path;
}

/**
 * Rust and Go sign a URL as Laravel does: HMAC-SHA256, hex, over `origin + path + ?query` (without the signature),
 * keyed with the raw `APP_KEY` string, `base64:` prefix included. The signature goes last in the query.
 */
function signLaravelStyle(origin: string, pathAndQuery: string, expiresAt: number | null): string {
  const { path, query } = splitPath(pathAndQuery);
  const signedQuery = expiresAt === null ? query : [query, `expires=${expiresAt}`].filter(Boolean).join("&");
  const payload = `${origin}${path.replace(/\/+$/, "") || ""}${signedQuery ? `?${signedQuery}` : ""}`;
  const signature = createHmac("sha256", APP_KEY).update(payload).digest("hex");
  return join(path, `${signedQuery ? `${signedQuery}&` : ""}signature=${signature}`);
}

/** Sign with what the app under test itself uses: its own helper for TS, the documented algorithm for Rust and Go. */
export async function signUrl(app: AppName, origin: string, pathAndQuery: string, spec: SignSpec): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = spec.expiresIn === undefined ? null : now + spec.expiresIn;

  let signed: string;
  if (app === "ts") {
    signed = await createSignedUrl(APP_KEY, new SystemClock(), pathAndQuery, {
      expiresIn: spec.expiresIn === undefined ? undefined : seconds(spec.expiresIn),
    });
  } else {
    signed = signLaravelStyle(origin, pathAndQuery, expiresAt);
  }
  return tamper(app, signed, spec.tamper);
}

function changedFirstCharacter(app: AppName, first: string): string {
  if (app === "ts") return first === "A" ? "B" : "A";
  return ((Number.parseInt(first, 16) + 1) % 16).toString(16);
}

function tamper(app: AppName, signed: string, mode: SignSpec["tamper"]): string {
  if (!mode) return signed;
  const { path, query } = splitPath(signed);
  switch (mode) {
    case "signature":
      // The first character, so that the decoded bytes always change. Not the last: the last character of a base64url HMAC
      // carries two unused bits, so changing it can leave the decoded bytes (and the verdict) the same. And not a change of
      // case for the hex signatures of Rust and Go, which decode `a` and `A` to the same nibble.
      return join(path, query.replace(/signature=(.)/, (_, first: string) => `signature=${changedFirstCharacter(app, first)}`));
    case "query":
      return join(path, `${query}&tampered=1`);
    case "drop-expires":
      return join(path, query.split("&").filter((part) => !part.startsWith("expires=")).join("&"));
    case "path":
      return join(`${path}x`, query);
  }
}
