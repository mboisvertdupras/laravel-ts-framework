import { addDuration, type Clock, type Duration } from "./clock.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function randomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function deriveKeyBytes(appKey: string, purpose: string): Promise<Uint8Array<ArrayBuffer>> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    toArrayBufferBytes(encoder.encode(`${appKey}:${purpose}`)),
  );
  return new Uint8Array(material);
}

export async function aesGcmEncrypt(appKey: string, plaintext: string, purpose = "aes-gcm"): Promise<string> {
  const rawKey = await deriveKeyBytes(appKey, purpose);
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    toArrayBufferBytes(encoder.encode(plaintext)),
  );
  const combined = new Uint8Array(iv.length + cipher.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipher), iv.length);
  return toBase64Url(combined);
}

export async function aesGcmDecrypt(appKey: string, token: string, purpose = "aes-gcm"): Promise<string | null> {
  try {
    const combined = fromBase64Url(token);
    if (combined.length < 13) return null;
    const iv = toArrayBufferBytes(combined.subarray(0, 12));
    const ciphertext = toArrayBufferBytes(combined.subarray(12));
    const rawKey = await deriveKeyBytes(appKey, purpose);
    const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
    return decoder.decode(plain);
  } catch {
    return null;
  }
}

export async function hmacSign(appKey: string, payload: string, purpose = "hmac"): Promise<string> {
  const rawKey = await deriveKeyBytes(appKey, purpose);
  const key = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, toArrayBufferBytes(encoder.encode(payload)));
  return toBase64Url(new Uint8Array(sig));
}

export async function hmacVerify(
  appKey: string,
  payload: string,
  signature: string,
  purpose = "hmac",
): Promise<boolean> {
  try {
    // Compare the canonical text, not decoded bytes. Base64 decoders such as `atob` drop the unused trailing
    // bits of the last character and accept `+`, `/`, `=` and whitespace, so many strings decode to the same
    // signature. Only the one string `hmacSign` produces is accepted here.
    const expected = encoder.encode(await hmacSign(appKey, payload, purpose));
    return timingSafeEqual(expected, encoder.encode(signature));
  } catch {
    return false;
  }
}

export interface SignedUrlOptions {
  expiresIn?: Duration;
  baseUrl?: string;
}

export async function createSignedUrl(
  appKey: string,
  clock: Clock,
  pathAndQuery: string,
  options: SignedUrlOptions = {},
): Promise<string> {
  const url = new URL(pathAndQuery, options.baseUrl ?? "http://localhost");
  url.searchParams.delete("signature");
  if (options.expiresIn) {
    const expiresAt = Math.floor(addDuration(clock.now(), options.expiresIn).getTime() / 1_000);
    url.searchParams.set("expires", String(expiresAt));
  }
  const canonical = canonicalizeUrl(url);
  const sig = await hmacSign(appKey, canonical, "signed-url");
  url.searchParams.set("signature", sig);
  return options.baseUrl ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
}

export async function verifySignedUrl(appKey: string, clock: Clock, requestUrl: string): Promise<boolean> {
  const url = new URL(requestUrl, "http://localhost");
  const signature = url.searchParams.get("signature");
  if (!signature) return false;

  const expiresRaw = url.searchParams.get("expires");
  if (expiresRaw !== null) {
    const expires = Number(expiresRaw);
    if (!Number.isFinite(expires) || clock.unixSeconds() > expires) {
      return false;
    }
  }

  url.searchParams.delete("signature");
  const canonical = canonicalizeUrl(url);
  return hmacVerify(appKey, canonical, signature, "signed-url");
}

export interface ApiTokenPayload {
  readonly sub: string;
  readonly iat: number;
  readonly exp?: number;
  readonly abilities?: readonly string[];
}

export interface IssueApiTokenOptions {
  readonly expiresIn?: Duration;
  readonly abilities?: readonly string[];
}

export async function issueApiToken(
  appKey: string,
  clock: Clock,
  subject: string | number,
  options: IssueApiTokenOptions = {},
): Promise<string> {
  const iat = clock.unixSeconds();
  const payload: ApiTokenPayload = {
    sub: String(subject),
    iat,
    ...(options.expiresIn
      ? { exp: Math.floor(addDuration(clock.now(), options.expiresIn).getTime() / 1_000) }
      : {}),
    ...(options.abilities ? { abilities: options.abilities } : {}),
  };
  return aesGcmEncrypt(appKey, JSON.stringify(payload), "bearer_token");
}

export async function verifyApiToken(
  appKey: string,
  clock: Clock,
  token: string,
): Promise<ApiTokenPayload | null> {
  const decrypted = await aesGcmDecrypt(appKey, token, "bearer_token");
  if (!decrypted) return null;
  try {
    const parsed = JSON.parse(decrypted) as ApiTokenPayload;
    if (!parsed || typeof parsed.sub !== "string") return null;
    if (parsed.exp !== undefined && clock.unixSeconds() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function canonicalizeUrl(url: URL): string {
  const entries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const sorted = new URLSearchParams(entries);
  const qs = sorted.toString();
  return qs ? `${url.pathname}?${qs}` : url.pathname;
}

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hashed: string): Promise<boolean>;
}

/**
 * 100% Web-Standard PBKDF2-SHA256 password hasher for portable/edge runtimes.
 * Runtime adapters (e.g. @tamarak/laravel-ts-runtime-bun) can supply native Argon2id.
 */
export class WebCryptoPasswordHasher implements PasswordHasher {
  constructor(private readonly iterations = 100_000) {}

  async hash(password: string): Promise<string> {
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const derived = await this.derive(password, salt, this.iterations);
    return `pbkdf2_sha256$${this.iterations}$${toBase64Url(salt)}$${toBase64Url(derived)}`;
  }

  async verify(password: string, hashed: string): Promise<boolean> {
    const parts = hashed.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations <= 0) return false;
    const salt = fromBase64Url(parts[2]!);
    const expected = fromBase64Url(parts[3]!);
    const actual = await this.derive(password, salt, iterations);
    return timingSafeEqual(actual, expected);
  }

  private async derive(
    password: string,
    salt: Uint8Array<ArrayBuffer>,
    iterations: number,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      toArrayBufferBytes(encoder.encode(password)),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      baseKey,
      256,
    );
    return new Uint8Array(bits);
  }
}
