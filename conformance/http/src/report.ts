import type { AppName } from "./config";
import type { AllowEntry, Classified } from "./allowlist";
import type { Difference, TraceChange } from "./diff";
import type { Trace } from "./types";
import type { UpstreamShas } from "./upstream";
import type { UpstreamRepo } from "./config";

export interface ReportInput {
  shas: UpstreamShas;
  shaSources: Record<UpstreamRepo, string>;
  builds: Array<{ app: string; fromCache: boolean; seconds: number }>;
  tsLink: string;
  apps: AppName[];
  traces: Trace[];
  scriptNames: string[];
  classified: Classified;
  changes: TraceChange[];
  checkUnused: boolean;
  scriptErrors: string[];
}

function describeValues(diff: Difference): string[] {
  const groups = new Map<string, AppName[]>();
  for (const [app, value] of Object.entries(diff.values) as Array<[AppName, string]>) {
    groups.set(value, [...(groups.get(value) ?? []), app]);
  }
  const clip = (value: string) => (value.length > 180 ? `${value.slice(0, 177)}…` : value);
  return [...groups.entries()].map(([value, apps]) => `      ${apps.sort().join(",").padEnd(10)} ${clip(value)}`);
}

function entryLine(entry: AllowEntry, count: number): string {
  return `  [${entry.classification}] ${entry.id} (${count}×)\n      ${entry.reason}`;
}

export function formatReport(input: ReportInput): string {
  const lines: string[] = [];
  const { expected, unexpected, unused } = input.classified;

  lines.push("Upstream");
  for (const [repo, sha] of Object.entries(input.shas)) {
    lines.push(`  ${`laravel/${repo}`.padEnd(26)} ${sha}  (${input.shaSources[repo as UpstreamRepo]})`);
  }
  for (const build of input.builds) {
    lines.push(`  build ${build.app}: ${build.fromCache ? "cached" : `${build.seconds.toFixed(1)}s`}`);
  }
  lines.push(`  ts starter: ${input.tsLink}`);
  lines.push("");

  lines.push(`Scripts (${input.apps.join(", ")})`);
  for (const name of input.scriptNames) {
    const traces = input.traces.filter((t) => t.script === name);
    const steps = traces[0]?.steps.length ?? 0;
    const skipped = traces.reduce((n, t) => n + t.steps.filter((s) => s.skipped).length, 0);
    const exp = expected.filter((e) => e.diff.script === name).length;
    const unexp = unexpected.filter((u) => u.diff.script === name).length;
    lines.push(
      `  ${name.padEnd(22)} ${String(steps).padStart(3)} steps${skipped ? `, ${skipped} app-steps skipped` : ""}  ·  ${exp} expected, ${unexp} unexpected differences`,
    );
  }
  lines.push("");

  if (input.scriptErrors.length > 0) {
    lines.push(`Request errors (${input.scriptErrors.length})`);
    for (const error of input.scriptErrors) lines.push(`  ${error}`);
    lines.push("");
  }

  lines.push(`Unexpected differences (${unexpected.length})`);
  if (unexpected.length === 0) lines.push("  none");
  for (const { diff, nearMiss } of unexpected) {
    lines.push(`  ✗ ${diff.script} › ${diff.step} › ${diff.path}   [${diff.partition}]`);
    lines.push(...describeValues(diff));
    if (nearMiss) lines.push(`      (entry "${nearMiss.id}" covers this path but not these values)`);
  }
  lines.push("");

  const byClass = new Map<string, number>();
  const byEntry = new Map<string, { entry: AllowEntry; count: number }>();
  for (const { entry } of expected) {
    byClass.set(entry.classification, (byClass.get(entry.classification) ?? 0) + 1);
    const slot = byEntry.get(entry.id) ?? { entry, count: 0 };
    slot.count++;
    byEntry.set(entry.id, slot);
  }
  lines.push(`Expected differences (${expected.length}: ${[...byClass].map(([k, n]) => `${k} ${n}`).join(", ") || "none"})`);
  for (const { entry, count } of byEntry.values()) lines.push(entryLine(entry, count));
  lines.push("");

  if (input.checkUnused) {
    lines.push(`Allowlist entries that no longer occur (${unused.length})`);
    if (unused.length === 0) lines.push("  none");
    for (const entry of unused) lines.push(`  - ${entry.id}: ${entry.reason}`);
    lines.push("");
  }

  lines.push(`Trace changes since the previous run (${input.changes.length})`);
  if (input.changes.length === 0) lines.push("  none: traces are identical");
  for (const change of input.changes.slice(0, 60)) {
    const label = `${change.app}/${change.script}`;
    if (change.kind === "added" && !change.before && !change.after) lines.push(`  + ${label}: new trace`);
    else if (change.kind === "changed") lines.push(`  ~ ${label} ${change.location}: ${change.before} → ${change.after}`);
    else if (change.kind === "added") lines.push(`  + ${label} ${change.location}: ${change.after}`);
    else lines.push(`  - ${label} ${change.location}: ${change.before}`);
  }
  if (input.changes.length > 60) lines.push(`  … ${input.changes.length - 60} more`);

  return lines.join("\n");
}

export function summaryLine(input: ReportInput): string {
  const { expected, unexpected, unused } = input.classified;
  return `conformance:http — ${input.scriptNames.length} scripts, ${expected.length} expected differences, ${unexpected.length} unexpected, ${input.checkUnused ? unused.length : "n/a"} unused allowlist entries, ${input.changes.length} trace changes, ${input.scriptErrors.length} request errors`;
}
