import type { Clock, HttpClient } from "@tamarak/laravel-ts-core";
import type { S3FetchClientLike } from "./index.js";

const encoder = new TextEncoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = "";
  for (let i = 0; i < arr.length; i++) {
    out += arr[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
  return toHex(hash);
}

async function hmacSha256(key: string | Uint8Array, message: string): Promise<Uint8Array> {
  const keyBytes = typeof key === "string" ? encoder.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, toArrayBuffer(encoder.encode(message)));
  return new Uint8Array(sig);
}

export interface AwsSigV4Input {
  readonly method: string;
  readonly url: string;
  readonly region: string;
  readonly service?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly now: Date;
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array;
}

/**
 * Pure Web Crypto AWS Signature Version 4 request signer (`"types": []` portable across
 * Bun, Cloudflare Workers, Node.js, and Deno with zero AWS SDK dependencies).
 */
export async function signAwsV4Request(input: AwsSigV4Input): Promise<Record<string, string>> {
  const parsed = new URL(input.url);
  const service = input.service ?? "s3";
  const isoBasic = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = isoBasic.slice(0, 8);
  const payloadHash = await sha256Hex(input.body ?? "");

  const canonicalHeadersObj: Record<string, string> = {
    host: parsed.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": isoBasic,
  };
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    canonicalHeadersObj[k.toLowerCase()] = v.trim();
  }

  const sortedHeaderKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${canonicalHeadersObj[k]!}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const sortedParams = [...parsed.searchParams.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");

  const canonicalRequest = [
    input.method.toUpperCase(),
    parsed.pathname,
    sortedParams,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${input.region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", isoBasic, scope, await sha256Hex(canonicalRequest)].join("\n");

  const kDate = await hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, input.region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  return {
    ...canonicalHeadersObj,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/**
 * Creates a portable AWS S3 REST client implementing `S3FetchClientLike` with SigV4 auth.
 */
export function createAwsS3Client(options: {
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly clock: Clock;
  readonly http: HttpClient;
}): S3FetchClientLike {
  const baseEndpoint = options.endpoint.replace(/\/+$/, "");

  const objectUrl = (key: string) =>
    `${baseEndpoint}/${encodeURIComponent(options.bucket)}/${key.split("/").map(encodeURIComponent).join("/")}`;

  return {
    async putObject(key, body, contentType) {
      const url = objectUrl(key);
      const headers = await signAwsV4Request({
        method: "PUT",
        url,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.clock.now(),
        body,
        headers: contentType ? { "content-type": contentType } : undefined,
      });
      const res = await options.http.withHeaders(headers).send("PUT", url, new TextDecoder().decode(body));
      res.throw();
    },

    async getObject(key) {
      const url = objectUrl(key);
      const headers = await signAwsV4Request({
        method: "GET",
        url,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.clock.now(),
      });
      const res = await options.http.withHeaders(headers).get(url);
      if (res.status === 404) return null;
      res.throw();
      return encoder.encode(await res.text());
    },

    async headObject(key) {
      const url = objectUrl(key);
      const headers = await signAwsV4Request({
        method: "HEAD",
        url,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.clock.now(),
      });
      const res = await options.http.withHeaders(headers).send("HEAD", url);
      return res.ok;
    },

    async deleteObject(key) {
      const url = objectUrl(key);
      const headers = await signAwsV4Request({
        method: "DELETE",
        url,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.clock.now(),
      });
      const res = await options.http.withHeaders(headers).delete(url);
      if (res.status !== 404) res.throw();
    },

    async listObjects(prefix) {
      const qs = prefix ? `?list-type=2&prefix=${encodeURIComponent(prefix)}` : "?list-type=2";
      const url = `${baseEndpoint}/${encodeURIComponent(options.bucket)}${qs}`;
      const headers = await signAwsV4Request({
        method: "GET",
        url,
        region: options.region,
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
        now: options.clock.now(),
      });
      const res = await options.http.withHeaders(headers).get(url);
      res.throw();
      const xml = await res.text();
      const keys: string[] = [];
      const re = /<Key>([^<]+)<\/Key>/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(xml)) !== null) {
        if (match[1]) keys.push(match[1]);
      }
      return keys.sort();
    },
  };
}
