import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { createCsrfToken } from "../../../packages/http/src/csrf";
import { unsealCookieValue } from "../../../packages/http/src/cookies";
import { APP_KEY, APP_NAMES, SCRIPTS_DIR, type AppName } from "./config";
import { CookieJar, laravelDecrypt, safeDecodeURIComponent, stripCookiePrefix } from "./cookies";
import { Masker, normalizeResponse, readInertiaPage } from "./normalize";
import { signUrl } from "./signers";
import type { ExtractSpec, RawResponse, RequestSpec, ScriptFile, Step, Trace, TraceStep } from "./types";

export interface LoadedScript {
  name: string;
  file: ScriptFile;
}

export function loadScripts(only: string[] | null, dir = SCRIPTS_DIR): LoadedScript[] {
  if (!existsSync(dir)) throw new Error(`Script directory not found: ${dir}`);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const scripts: LoadedScript[] = [];
  for (const file of files) {
    const name = file.replace(/\.json$/, "");
    if (only && !only.includes(name)) continue;
    let parsed: ScriptFile;
    try {
      parsed = JSON.parse(readFileSync(path.join(dir, file), "utf8")) as ScriptFile;
    } catch (error) {
      throw new Error(`Script ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    validateScript(name, parsed);
    scripts.push({ name, file: parsed });
  }
  if (only) {
    const missing = only.filter((name) => !scripts.some((s) => s.name === name));
    if (missing.length > 0) throw new Error(`Unknown script(s): ${missing.join(", ")}`);
  }
  return scripts;
}

function validateScript(name: string, script: ScriptFile): void {
  if (!Array.isArray(script.steps) || script.steps.length === 0) throw new Error(`Script ${name}: "steps" must be a non-empty array.`);
  const ids = new Set<string>();
  for (const step of script.steps) {
    if (!step.id || typeof step.id !== "string") throw new Error(`Script ${name}: every step needs a string "id".`);
    if (ids.has(step.id)) throw new Error(`Script ${name}: duplicate step id "${step.id}".`);
    ids.add(step.id);
    if (!step.request?.method || !step.request?.path) throw new Error(`Script ${name}, step ${step.id}: "request.method" and "request.path" are required.`);
    for (const app of [...(step.apps ?? []), ...Object.keys(step.perApp ?? {})]) {
      if (!(APP_NAMES as readonly string[]).includes(app)) throw new Error(`Script ${name}, step ${step.id}: unknown app "${app}".`);
    }
  }
}

const DEFAULT_HEADERS: Record<string, string> = {
  accept: "*/*",
  "accept-encoding": "identity",
  "user-agent": "laravel-ts-conformance",
};

function mergeRequest(base: RequestSpec, patch: Partial<RequestSpec> | undefined): RequestSpec {
  if (!patch) return base;
  return { ...base, ...patch, headers: { ...base.headers, ...patch.headers }, cookies: { ...base.cookies, ...patch.cookies } };
}

function lowerKeys<T>(record: Record<string, T> | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(record ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

function dig(value: unknown, dotPath: string): unknown {
  let current: unknown = value;
  for (const segment of dotPath.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function asString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : JSON.stringify(value);
}

interface ExtractContext {
  app: AppName;
  jars: Map<string, CookieJar>;
  defaultJar: string;
  response: RawResponse;
}

async function extractValue(spec: ExtractSpec, ctx: ExtractContext): Promise<string | null> {
  const jar = ctx.jars.get(("jar" in spec && spec.jar) || ctx.defaultJar);
  switch (spec.from) {
    case "cookie": {
      const value = jar?.get(spec.name);
      if (value === undefined) return null;
      return spec.urlDecode ? safeDecodeURIComponent(value) : value;
    }
    case "header":
      return ctx.response.headers.find(([name]) => name === spec.name.toLowerCase())?.[1] ?? null;
    case "json": {
      try {
        return asString(dig(JSON.parse(ctx.response.bodyText), spec.path));
      } catch {
        return null;
      }
    }
    case "inertia": {
      const page = readInertiaPage(ctx.response);
      return page ? asString(dig(page, spec.path)) : null;
    }
    case "html": {
      const match = new RegExp(spec.regex).exec(ctx.response.bodyText);
      return match ? (match[spec.group ?? 1] ?? null) : null;
    }
    case "csrf": {
      if (ctx.app === "ts") {
        // The TS app keeps the token inside its sealed session cookie and offers no way to read it, so open the cookie
        // with the key this harness gave the app and build the token the way the framework itself would.
        const sealed = jar?.get("laravel_session");
        if (!sealed) return null;
        const unsealed = await unsealCookieValue(APP_KEY, "laravel_session", safeDecodeURIComponent(sealed));
        if (!unsealed) return null;
        try {
          const payload = JSON.parse(unsealed) as { csrfToken?: string };
          return payload.csrfToken ? await createCsrfToken(APP_KEY, { csrfToken: payload.csrfToken } as never) : null;
        } catch {
          return null;
        }
      }
      const cookie = jar?.get("XSRF-TOKEN");
      if (cookie === undefined) return null;
      if (spec.as === "header") return safeDecodeURIComponent(cookie);
      const plain = laravelDecrypt(cookie);
      return plain === null ? null : stripCookiePrefix(plain);
    }
  }
}

function buildBody(spec: RequestSpec, headers: Record<string, string>, sub: (s: string) => string): string | undefined {
  const body = spec.body;
  if (!body) return undefined;
  if (body.json !== undefined) {
    if (!("content-type" in headers)) headers["content-type"] = "application/json";
    return sub(JSON.stringify(body.json));
  }
  if (body.form) {
    if (!("content-type" in headers)) headers["content-type"] = "application/x-www-form-urlencoded";
    return new URLSearchParams(Object.entries(body.form).map(([k, v]) => [k, sub(v)])).toString();
  }
  return body.raw === undefined ? undefined : sub(body.raw);
}

export async function runScript(script: LoadedScript, app: AppName, origin: string): Promise<Trace> {
  const jars = new Map<string, CookieJar>();
  const jarFor = (name: string) => {
    let jar = jars.get(name);
    if (!jar) jars.set(name, (jar = new CookieJar()));
    return jar;
  };
  const vars = new Map<string, string>([["origin", origin]]);
  const masker = new Masker();
  const steps: TraceStep[] = [];

  for (const step of script.file.steps) {
    steps.push(await runStep(step, app, origin, { jarFor, jars, vars, masker }));
  }
  return { script: script.name, app, steps };
}

async function runStep(
  step: Step,
  app: AppName,
  origin: string,
  state: { jarFor: (name: string) => CookieJar; jars: Map<string, CookieJar>; vars: Map<string, string>; masker: Masker },
): Promise<TraceStep> {
  if (step.apps && !step.apps.includes(app)) return { id: step.id, skipped: true };

  const spec = mergeRequest(step.request, step.perApp?.[app]);
  const jarName = spec.jar ?? "default";
  const jar = state.jarFor(jarName);
  const unresolved = new Set<string>();
  const sub = (text: string) =>
    text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
      const value = state.vars.get(name);
      if (value === undefined) unresolved.add(name);
      return value ?? "";
    });

  const headers: Record<string, string> = { ...DEFAULT_HEADERS };
  for (const [name, value] of Object.entries(lowerKeys(spec.headers))) {
    if (value === null) delete headers[name];
    else headers[name] = sub(value);
  }
  const explicitCookies = Object.fromEntries(Object.entries(spec.cookies ?? {}).map(([k, v]) => [k, sub(v)]));
  const cookieHeader = (spec.noJar ? new CookieJar() : jar).header(explicitCookies);
  if (cookieHeader) headers.cookie = cookieHeader;
  const sentCookieNames = [...new Set([...(spec.noJar ? [] : jar.names()), ...Object.keys(explicitCookies)])].sort();

  let pathAndQuery = sub(spec.path);
  // A link the app handed out (a signed URL) is absolute for some apps and relative for others; request it the same way.
  if (pathAndQuery.startsWith(`${origin}/`)) pathAndQuery = pathAndQuery.slice(origin.length);
  if (spec.sign) pathAndQuery = await signUrl(app, origin, pathAndQuery, spec.sign);
  const method = spec.method.toUpperCase();
  const body = buildBody(spec, headers, sub);

  const traceRequest: TraceStep["request"] = {
    method,
    path: spec.path,
    headers: lowerKeys(spec.headers),
    cookies: sentCookieNames,
    jar: jarName,
    ...(spec.body ? { body: spec.body } : {}),
    ...(spec.sign ? { sign: spec.sign } : {}),
  };

  let raw: RawResponse;
  try {
    const res = await fetch(`${origin}${pathAndQuery}`, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const responseHeaders: Array<[string, string]> = [];
    res.headers.forEach((value, name) => responseHeaders.push([name.toLowerCase(), value]));
    raw = {
      status: res.status,
      headers: responseHeaders,
      setCookies: res.headers.getSetCookie(),
      bodyText: await res.text(),
    };
  } catch (error) {
    return { id: step.id, request: traceRequest, error: error instanceof Error ? error.message : String(error) };
  }

  const responseTime = Date.now();
  // A request that deliberately sent no jar cookies must not replace the jar's session with the one it was given.
  if (!spec.noJar) jar.apply(raw.setCookies, responseTime);

  const extracted: Record<string, string | null> = {};
  for (const [name, extractSpec] of Object.entries(step.extract ?? {})) {
    const value = await extractValue(extractSpec, { app, jars: state.jars, defaultJar: jarName, response: raw });
    state.vars.set(name, value ?? "");
    extracted[name] = value === null ? null : value === "" ? "<empty>" : state.masker.mask(name, value);
  }

  const response = await normalizeResponse(app, raw, state.masker, responseTime, spec.noJar ? "(no jar)" : jarName);
  return {
    id: step.id,
    ...(step.compare === false ? { compare: false as const } : {}),
    request: traceRequest,
    response,
    ...(Object.keys(extracted).length > 0 ? { extracted } : {}),
    ...(unresolved.size > 0 ? { unresolved: [...unresolved].sort() } : {}),
  };
}
