import type { AppName } from "./config";
import type { Trace, TraceStep } from "./types";

export const ABSENT = "<absent>";

export interface Difference {
  script: string;
  step: string;
  /** Dot path inside the step, for example `response.headers.vary`. */
  path: string;
  /** JSON-encoded value per app that took part in the comparison. */
  values: Partial<Record<AppName, string>>;
  /** Which apps agree, for example `go,rust|ts`: groups of agreeing apps, separated by `|`. */
  partition: string;
}

/** Flatten a JSON value into `path -> JSON text` leaves. Arrays use `[i]`; empty containers are leaves. */
export function flatten(value: unknown, prefix = "", out: Map<string, string> = new Map()): Map<string, string> {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(prefix, "[]");
    value.forEach((item, i) => flatten(item, `${prefix}[${i}]`, out));
  } else if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) out.set(prefix, "{}");
    for (const [key, item] of entries) flatten(item, prefix ? `${prefix}.${key}` : key, out);
  } else {
    out.set(prefix, JSON.stringify(value ?? null));
  }
  return out;
}

/** The part of a step that is compared between apps: what the server answered, not what the script asked. */
function comparable(step: TraceStep): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (step.error !== undefined) out.error = step.error;
  if (step.response) out.response = step.response;
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Compare the same position in every app's answer. Reports the smallest position where they disagree, except that a
 * subtree one app lacks entirely (a cookie, a header) is reported once at its root, and a body whose `kind` differs
 * (JSON against HTML) is reported once at the body, not field by field.
 */
function compareNode(
  at: string,
  values: Partial<Record<AppName, unknown>>,
  report: (path: string, values: Partial<Record<AppName, unknown>>) => void,
): void {
  const apps = Object.keys(values) as AppName[];
  const list = apps.map((app) => values[app]);
  if (list.every((value) => same(value, list[0]))) return;

  const allObjects = list.every(isRecord);
  if (allObjects) {
    const kinds = list.map((value) => (value as Record<string, unknown>).kind);
    const hasKind = kinds.every((kind) => typeof kind === "string");
    if (hasKind && new Set(kinds).size > 1) return report(at, values);

    const keys = new Set(list.flatMap((value) => Object.keys(value as Record<string, unknown>)));
    for (const key of [...keys].sort()) {
      const childValues: Partial<Record<AppName, unknown>> = {};
      for (const app of apps) childValues[app] = (values[app] as Record<string, unknown>)[key];
      const present = apps.filter((app) => (values[app] as Record<string, unknown>)[key] !== undefined);
      const childPath = at ? `${at}.${key}` : key;
      if (present.length !== apps.length) report(childPath, childValues);
      else compareNode(childPath, childValues, report);
    }
    return;
  }

  const allArrays = list.every(Array.isArray);
  if (allArrays && new Set(list.map((value) => (value as unknown[]).length)).size === 1) {
    const length = (list[0] as unknown[]).length;
    for (let i = 0; i < length; i++) {
      const childValues: Partial<Record<AppName, unknown>> = {};
      for (const app of apps) childValues[app] = (values[app] as unknown[])[i];
      compareNode(`${at}[${i}]`, childValues, report);
    }
    return;
  }
  report(at, values);
}

export function partitionOf(values: Partial<Record<AppName, string>>): string {
  const groups = new Map<string, AppName[]>();
  for (const [app, value] of Object.entries(values) as Array<[AppName, string]>) {
    const bucket = groups.get(value) ?? [];
    bucket.push(app);
    groups.set(value, bucket);
  }
  return [...groups.values()]
    .map((apps) => apps.sort().join(","))
    .sort()
    .join("|");
}

export function diffTraces(script: string, traces: Trace[]): Difference[] {
  const differences: Difference[] = [];
  const stepIds = traces[0]?.steps.map((s) => s.id) ?? [];

  for (const id of stepIds) {
    const perApp: Partial<Record<AppName, unknown>> = {};
    for (const trace of traces) {
      const step = trace.steps.find((s) => s.id === id);
      if (!step || step.skipped || step.compare === false) continue;
      perApp[trace.app] = comparable(step);
    }
    if (Object.keys(perApp).length < 2) continue;

    compareNode("", perApp, (path, found) => {
      const values: Partial<Record<AppName, string>> = {};
      for (const app of Object.keys(perApp) as AppName[]) {
        values[app] = found[app] === undefined ? ABSENT : JSON.stringify(found[app]);
      }
      differences.push({ script, step: id, path, values, partition: partitionOf(values) });
    });
  }
  return differences;
}

export interface TraceChange {
  app: AppName;
  script: string;
  kind: "added" | "removed" | "changed";
  location: string;
  before?: string;
  after?: string;
}

/** Leaf-level changes between two runs of the same trace, for the "what moved since last week" section. */
export function diffAgainstPrevious(previous: Trace | null, current: Trace): TraceChange[] {
  if (!previous) {
    return [{ app: current.app, script: current.script, kind: "added", location: "(whole trace)" }];
  }
  const before = new Map<string, string>();
  const after = new Map<string, string>();
  for (const step of previous.steps) flatten(step, step.id, before);
  for (const step of current.steps) flatten(step, step.id, after);

  const changes: TraceChange[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(key);
    const a = after.get(key);
    if (b === a) continue;
    changes.push({
      app: current.app,
      script: current.script,
      kind: b === undefined ? "added" : a === undefined ? "removed" : "changed",
      location: key,
      before: b,
      after: a,
    });
  }
  return changes.sort((x, y) => x.location.localeCompare(y.location));
}
