/**
 * Loads Laravel's upstream validation fixtures (copied verbatim by
 * scripts/sync-upstream-fixtures.ts) and gives every distinct case a stable id.
 *
 * Case identity is the canonical JSON of the case (sorted keys), so the same case
 * shipped by both the Rust and the Go framework is one case, and reordering or
 * inserting cases upstream does not renumber the ids.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const UPSTREAM_DIR = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/upstream");

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ErrorMap = Record<string, string[]>;

export interface SourceFile {
  /** `rust` or `go`. */
  readonly source: string;
  /** Path of the copy relative to the upstream fixtures directory, e.g. `rust/validation-dates.json`. */
  readonly file: string;
  /** Behaviour family shared by the Rust and Go copies, e.g. `dates`. */
  readonly family: string;
  readonly kind: "cases" | "default-messages" | "document";
}

export interface UpstreamCase {
  /** `<family>:<10 hex>`; stable while the case content is unchanged. */
  readonly id: string;
  readonly family: string;
  /** The rule or kind under test; `case` when the fixture names neither. */
  readonly rule: string;
  readonly label: string;
  readonly raw: Record<string, any>;
  /** `<file>#<index>` of every fixture file that carries this exact case. */
  readonly sources: readonly string[];
}

export interface LoadedFixtures {
  readonly files: readonly SourceFile[];
  /** Case count per fixture file, duplicates included. */
  readonly perFile: ReadonlyMap<string, number>;
  /** Total cases across all files, before deduplication. */
  readonly totalCases: number;
  /** Cases that repeat an earlier identical case, within one file or across files. */
  readonly duplicateCases: number;
  /** Distinct cases. */
  readonly cases: readonly UpstreamCase[];
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

export function expectedErrors(raw: Record<string, any>): ErrorMap {
  // Same rule as the upstream tests: an explicit `expected_errors` (the framework's own
  // policy) wins over `errors` (what Laravel Classic reports).
  return (raw.expected_errors ?? raw.errors ?? {}) as ErrorMap;
}

function familyOf(source: string, file: string): string {
  const base = file.replace(/\.json$/, "");
  if (source === "rust") return base === "validation" ? "validation" : base.replace(/^validation-/, "");
  return base;
}

function labelOf(raw: Record<string, any>): string {
  const rule = raw.rule ?? raw.kind ?? "case";
  return typeof raw.name === "string" ? raw.name : `${rule} ${JSON.stringify(raw.input)}`;
}

export function loadFixtures(): LoadedFixtures {
  const manifest = JSON.parse(readFileSync(join(UPSTREAM_DIR, "SOURCE.json"), "utf8")) as {
    files: Array<{ source: string; destination: string }>;
  };
  const files: SourceFile[] = [];
  for (const entry of manifest.files) {
    const file = entry.destination.replace(/^.*upstream\//, "");
    const name = file.split("/")[1]!;
    if (name.endsWith(".md")) {
      files.push({ source: entry.source, file, family: "coverage", kind: "document" });
    } else if (name === "validation-default-messages.json") {
      files.push({ source: entry.source, file, family: "default-messages", kind: "default-messages" });
    } else {
      files.push({ source: entry.source, file, family: familyOf(entry.source, name), kind: "cases" });
    }
  }

  const byId = new Map<string, { family: string; raw: Record<string, any>; sources: string[] }>();
  const perFile = new Map<string, number>();
  let total = 0;
  let duplicates = 0;

  for (const file of files) {
    if (file.kind === "document") continue;
    const parsed = JSON.parse(readFileSync(join(UPSTREAM_DIR, file.file), "utf8")) as unknown;
    const entries: Array<[string, Record<string, any>]> =
      file.kind === "default-messages"
        ? Object.entries(parsed as Record<string, string>).map(([key, template]) => [key, { rule: key, template }])
        : (parsed as Array<Record<string, any>>).map((raw, index) => [String(index), raw]);
    perFile.set(file.file, entries.length);
    for (const [index, raw] of entries) {
      total++;
      const hash = createHash("sha256")
        .update(`${file.family}\n${canonicalJson(raw)}`)
        .digest("hex")
        .slice(0, 10);
      // Default-message snapshots have a natural stable name: the rule key.
      const id = file.kind === "default-messages" ? `default-messages:${index}` : `${file.family}:${hash}`;
      const existing = byId.get(id);
      const reference = `${file.file}#${index}`;
      if (existing) {
        existing.sources.push(reference);
        duplicates++;
      } else {
        byId.set(id, { family: file.family, raw, sources: [reference] });
      }
    }
  }

  const cases: UpstreamCase[] = [...byId.entries()].map(([id, entry]) => ({
    id,
    family: entry.family,
    rule: String(entry.raw.rule ?? entry.raw.kind ?? "case"),
    label: labelOf(entry.raw),
    raw: entry.raw,
    sources: entry.sources,
  }));
  return { files, perFile, totalCases: total, duplicateCases: duplicates, cases };
}
