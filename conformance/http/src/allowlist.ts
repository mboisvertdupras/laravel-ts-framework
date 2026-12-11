import { existsSync, readFileSync } from "node:fs";
import type { AppName } from "./config";
import type { Difference } from "./diff";

export const CLASSIFICATIONS = ["rust-go-divergence", "ts-policy-override", "ts-gap"] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

export interface AllowEntry {
  id: string;
  classification: Classification;
  /** Why the apps differ, in terms of behaviour. */
  reason: string;
  /** How much a client would notice: cosmetic, client-visible, or security. Helps triage gaps for the sync ledger. */
  impact?: "cosmetic" | "client-visible" | "security";
  /** Where the sync ledger should pick this up, when it is a gap or a decision. */
  ledger?: string;
  match: {
    /** Glob (or list of globs) over the script name; default any. */
    script?: string | string[];
    /** Glob (or list of globs) over the step id; default any. */
    step?: string | string[];
    /** Glob (or list of globs) over the dot path inside the step. */
    path: string | string[];
    /** Exact partition (or list of them), such as `go,rust|ts`; default any. */
    partition?: string | string[];
  };
  /** When given, the entry only covers the difference while every listed app still has exactly this JSON value. */
  values?: Partial<Record<AppName, string>>;
}

export interface AllowlistFile {
  description?: string;
  entries: AllowEntry[];
}

export function loadAllowlist(file: string): AllowlistFile {
  if (!existsSync(file)) return { entries: [] };
  const parsed = JSON.parse(readFileSync(file, "utf8")) as AllowlistFile;
  const ids = new Set<string>();
  for (const entry of parsed.entries) {
    if (ids.has(entry.id)) throw new Error(`expected-differences.json: duplicate entry id "${entry.id}".`);
    ids.add(entry.id);
    if (!CLASSIFICATIONS.includes(entry.classification)) {
      throw new Error(`expected-differences.json: entry "${entry.id}" has unknown classification "${entry.classification}".`);
    }
    if (!entry.reason?.trim()) throw new Error(`expected-differences.json: entry "${entry.id}" needs a reason.`);
  }
  return parsed;
}

function glob(pattern: string | string[] | undefined, text: string): boolean {
  if (pattern === undefined) return true;
  return [pattern].flat().some((single) => {
    const source = single
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(`^${source}$`).test(text);
  });
}

function matchesLocation(entry: AllowEntry, diff: Difference): boolean {
  return (
    glob(entry.match.script, diff.script) &&
    glob(entry.match.step, diff.step) &&
    [entry.match.path].flat().some((pattern) => glob(pattern, diff.path)) &&
    (entry.match.partition === undefined || [entry.match.partition].flat().includes(diff.partition))
  );
}

function matchesValues(entry: AllowEntry, diff: Difference): boolean {
  if (!entry.values) return true;
  return (Object.entries(entry.values) as Array<[AppName, string]>).every(([app, value]) => diff.values[app] === value);
}

export interface Classified {
  expected: Array<{ diff: Difference; entry: AllowEntry }>;
  unexpected: Array<{ diff: Difference; nearMiss?: AllowEntry }>;
  unused: AllowEntry[];
}

export function classify(differences: Difference[], allowlist: AllowlistFile): Classified {
  const used = new Set<string>();
  const expected: Classified["expected"] = [];
  const unexpected: Classified["unexpected"] = [];

  for (const diff of differences) {
    const matching = allowlist.entries.filter((entry) => matchesLocation(entry, diff));
    const exact = matching.find((entry) => matchesValues(entry, diff));
    if (exact) {
      used.add(exact.id);
      expected.push({ diff, entry: exact });
    } else {
      unexpected.push({ diff, nearMiss: matching[0] });
    }
  }
  return { expected, unexpected, unused: allowlist.entries.filter((entry) => !used.has(entry.id)) };
}
