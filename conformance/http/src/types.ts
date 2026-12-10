import type { AppName } from "./config";

/** One request script: a named sequence of requests replayed against every app with its own cookie jar. */
export interface ScriptFile {
  description: string;
  steps: Step[];
}

export interface Step {
  /** Unique within the script; differences are reported against it. */
  id: string;
  /** Why the step exists, for whoever reads the script or a report. */
  note?: string;
  /** Run the step only against these apps. A skipped step is recorded and takes no part in comparisons. */
  apps?: AppName[];
  /** Set to false for a step whose outcome depends on which route each app was given; it is traced but not compared. */
  compare?: boolean;
  request: RequestSpec;
  /** Per-app changes to the request, for routes that exist under another path in one app. Headers merge by name. */
  perApp?: Partial<Record<AppName, Partial<RequestSpec>>>;
  /** Variables to keep from the response for later steps, referenced as `{{name}}`. */
  extract?: Record<string, ExtractSpec>;
}

export interface RequestSpec {
  method: string;
  /** Path and query. `{{name}}` is replaced with an extracted variable. */
  path: string;
  /** A header set to `null` is removed from the defaults. */
  headers?: Record<string, string | null>;
  /** Cookies sent in addition to (and overriding) the jar's. */
  cookies?: Record<string, string>;
  /** Named cookie jar; each script starts with empty jars. Default `default`. */
  jar?: string;
  /** Send no jar cookies. */
  noJar?: boolean;
  body?: { json?: unknown; form?: Record<string, string>; raw?: string };
  /** Sign `path` the way the app under test signs URLs (see signers.ts), then optionally break the signature. */
  sign?: SignSpec;
}

export interface SignSpec {
  /** Seconds from now until the link expires. Negative values give a correctly signed but expired link. Omit for none. */
  expiresIn?: number;
  tamper?: "signature" | "query" | "drop-expires" | "path";
}

export type ExtractSpec =
  /** A cookie from the jar after the response. `plaintext` decrypts a Laravel-encrypted cookie first. */
  | { from: "cookie"; name: string; urlDecode?: boolean; jar?: string }
  | { from: "header"; name: string }
  /** Dot path into a JSON body (`props.errors.name`, `items.0.id`). */
  | { from: "json"; path: string }
  /** Dot path into the Inertia page object, read from an X-Inertia JSON body or the HTML `data-page` element. */
  | { from: "inertia"; path: string }
  | { from: "html"; regex: string; group?: number }
  /** The CSRF token for the current session: `header` is what X-XSRF-TOKEN carries, `field` what `_token` carries. */
  | { from: "csrf"; as: "header" | "field"; jar?: string };

export interface RawResponse {
  status: number;
  headers: Array<[string, string]>;
  setCookies: string[];
  bodyText: string;
}

export interface CookieInfo {
  value: string;
  path: string | null;
  domain: string | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
  maxAge: "absent" | "zero" | "positive" | "invalid";
  expires: "absent" | "past" | "future" | "invalid";
}

export type NormalizedBody =
  | { kind: "empty" }
  | { kind: "json"; json: unknown }
  | { kind: "html"; title: string | null; inertia: unknown | null; text: string; probes?: Record<string, string> }
  | { kind: "text"; text: string }
  | { kind: "other"; contentType: string };

export interface NormalizedResponse {
  status: number;
  headers: Record<string, string>;
  cookies: Record<string, CookieInfo>;
  body: NormalizedBody;
}

export interface TraceStep {
  id: string;
  skipped?: true;
  /** Present (false) when the script marks the step as traced only. */
  compare?: false;
  request?: {
    method: string;
    path: string;
    headers: Record<string, string | null>;
    cookies: string[];
    jar: string;
    body?: RequestSpec["body"];
    sign?: SignSpec;
  };
  response?: NormalizedResponse;
  extracted?: Record<string, string | null>;
  /** Template variables that were referenced but never extracted. */
  unresolved?: string[];
  /** The request could not be completed (connection refused, timeout). */
  error?: string;
}

export interface Trace {
  script: string;
  app: AppName;
  steps: TraceStep[];
}
