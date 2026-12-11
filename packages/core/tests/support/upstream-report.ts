/**
 * Evaluates every upstream validation case, classifies the ones that do not pass, and renders the
 * committed artefacts: known-gaps.json, policy-overrides.json, POLICY-OVERRIDES.md and baseline.json.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate, type Outcome } from "./upstream-adapter";
import { type Classification, classify, groupInfo } from "./upstream-classification";
import { UPSTREAM_DIR, type LoadedFixtures, type UpstreamCase, loadFixtures } from "./upstream-cases";

export interface Evaluated {
  readonly case: UpstreamCase;
  readonly outcome: Outcome;
  /** Undefined when the case passes. */
  readonly classification: Classification | undefined;
}

export interface Report {
  readonly fixtures: LoadedFixtures;
  readonly results: readonly Evaluated[];
}

export async function buildResults(): Promise<Report> {
  const fixtures = loadFixtures();
  const results: Evaluated[] = [];
  for (const testCase of fixtures.cases) {
    const outcome = await evaluate(testCase);
    results.push({ case: testCase, outcome, classification: classify(testCase, outcome) });
  }
  return { fixtures, results };
}

export interface FileCounts {
  cases: number;
  passing: number;
  overrides: number;
  gaps: number;
  unmappable: number;
}

export interface Baseline {
  upstream: Record<string, { repo: string; sha: string }>;
  totalCases: number;
  duplicateCases: number;
  distinctCases: number;
  passing: number;
  policyOverrides: number;
  knownGaps: number;
  unmappable: number;
  families: Record<string, { distinct: number; passing: number; policyOverrides: number; knownGaps: number; unmappable: number }>;
  files: Record<string, FileCounts>;
}

function statusOf(result: Evaluated): "passing" | "overrides" | "gaps" | "unmappable" | "unclassified" {
  const c = result.classification;
  if (!c) return "passing";
  if (c.class === "override") return "overrides";
  if (c.class === "gap") return "gaps";
  if (c.class === "unmappable") return "unmappable";
  return "unclassified";
}

export function computeBaseline(report: Report): Baseline {
  const manifest = JSON.parse(readFileSync(join(UPSTREAM_DIR, "SOURCE.json"), "utf8")) as {
    sources: Record<string, { repo: string; sha: string }>;
  };
  const byId = new Map(report.results.map((result) => [result.case.id, result]));
  const baseline: Baseline = {
    upstream: Object.fromEntries(Object.entries(manifest.sources).map(([id, s]) => [id, { repo: s.repo, sha: s.sha }])),
    totalCases: report.fixtures.totalCases,
    duplicateCases: report.fixtures.duplicateCases,
    distinctCases: report.fixtures.cases.length,
    passing: 0,
    policyOverrides: 0,
    knownGaps: 0,
    unmappable: 0,
    families: {},
    files: {},
  };
  for (const result of report.results) {
    const status = statusOf(result);
    if (status === "unclassified") throw new Error(`Unclassified case ${result.case.id}`);
    const family = (baseline.families[result.case.family] ??= {
      distinct: 0,
      passing: 0,
      policyOverrides: 0,
      knownGaps: 0,
      unmappable: 0,
    });
    family.distinct++;
    if (status === "passing") (baseline.passing++, family.passing++);
    else if (status === "overrides") (baseline.policyOverrides++, family.policyOverrides++);
    else if (status === "gaps") (baseline.knownGaps++, family.knownGaps++);
    else (baseline.unmappable++, family.unmappable++);
  }
  for (const [file, cases] of report.fixtures.perFile) {
    baseline.files[file] = { cases, passing: 0, overrides: 0, gaps: 0, unmappable: 0 };
  }
  for (const result of report.results) {
    const status = statusOf(result);
    for (const source of result.case.sources) {
      const counts = baseline.files[source.split("#")[0]!]!;
      counts[status as keyof FileCounts]++;
    }
  }
  return baseline;
}

export interface GroupList {
  group: string;
  count: number;
  cases: string[];
}

export function groupsOf(report: Report, classes: readonly string[]): GroupList[] {
  const groups = new Map<string, string[]>();
  for (const result of report.results) {
    const c = result.classification;
    if (!c || !classes.includes(c.class)) continue;
    const list = groups.get(c.group) ?? [];
    list.push(result.case.id);
    groups.set(c.group, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, cases]) => ({ group, count: cases.length, cases: cases.sort() }));
}

export function knownGapsJson(report: Report): string {
  const groups = groupsOf(report, ["gap"]).map((entry) => {
    const info = groupInfo(entry.group);
    return {
      group: entry.group,
      upstream: info.upstream,
      laravelTs: info.laravelTs,
      reason: info.reason,
      recommendation: info.recommendation,
      count: entry.count,
      cases: entry.cases,
    };
  });
  return `${JSON.stringify(
    {
      description:
        "Upstream validation cases laravel-ts should pass but does not yet. A case listed here that now passes fails the conformance test: remove it (run `bun run conformance:validation --write`).",
      total: groups.reduce((sum, entry) => sum + entry.count, 0),
      groups,
    },
    null,
    2,
  )}\n`;
}

export function policyOverridesJson(report: Report): string {
  const groups = groupsOf(report, ["override", "unmappable"]).map((entry) => {
    const info = groupInfo(entry.group);
    return {
      group: entry.group,
      kind: info.kind,
      upstream: info.upstream,
      laravelTs: info.laravelTs,
      reason: info.reason,
      count: entry.count,
      cases: entry.cases,
    };
  });
  return `${JSON.stringify(
    {
      description:
        "Upstream validation cases that differ from laravel-ts by intent (override) or test something laravel-ts has no concept of (unmappable). See POLICY-OVERRIDES.md.",
      total: groups.reduce((sum, entry) => sum + entry.count, 0),
      groups,
    },
    null,
    2,
  )}\n`;
}

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");

export function policyOverridesMarkdown(report: Report): string {
  const groups = groupsOf(report, ["override", "unmappable"]);
  const table = (kind: "override" | "unmappable"): string => {
    const rows = groups
      .filter((entry) => groupInfo(entry.group).kind === kind)
      .map((entry) => {
        const info = groupInfo(entry.group);
        return `| \`${entry.group}\` | ${entry.count} | ${cell(info.upstream)} | ${cell(info.laravelTs)} | ${cell(info.reason)} |`;
      });
    return ["| Group | Cases | Upstream behaviour | laravel-ts behaviour | Reason |", "| --- | ---: | --- | --- | --- |", ...rows].join("\n");
  };
  return `# Policy overrides and unmappable upstream cases

Generated by \`bun run conformance:validation --write\` from the classification in
\`packages/core/tests/support/upstream-classification.ts\`. Do not edit by hand: the conformance test fails
when this file differs from the generated output. Case ids per group are in \`policy-overrides.json\`.

Every upstream case that laravel-ts does not pass is exactly one of:

- a **policy override** below: an intentional, TS-native difference;
- an **unmappable** case below: it tests something laravel-ts has no concept of;
- a **known gap** in \`known-gaps.json\`: laravel-ts should match but does not yet.

## How cases are compared

- The fixture input is validated as submitted with \`validateWithStandardSchema\`, as the Rust and Go
  tests pass it to \`Rules::validate\` / \`validation.Validator\`. No input normalization runs first.
- The expected errors are \`expected_errors\` when the case has them (the upstream framework's own policy),
  otherwise \`errors\` (what Laravel Classic reports).
- Error keys always have to match. Message text has to match too when the case is expressed with a
  \`rules.*\` helper whose Laravel wording is part of laravel-ts's contract (\`email\`, \`url\`, \`uuid\`,
  \`inList\`, \`notInList\`, \`requiredString\`). Plain Zod primitives (\`z.number()\`, \`z.array()\`, \`z.string().regex()\`)
  and the date, datetime and decimal rules (own wording, see the \`override/message-wording\` row) are judged on
  behaviour: error keys, plus the number of messages per key for \`bail\`.
- \`same\`, \`different\` and \`confirmed\` are object-level refinements that name the field by its key, so only error keys are compared.
- A case that both frameworks ship is one case. The Go consumer skips some cases it cannot express
  (conditional rules, unordered objects, floats PHP reads differently); those still run here.

## Policy overrides

${table("override")}

## Unmappable cases

${table("unmappable")}
`;
}

export function baselineJson(report: Report): string {
  return `${JSON.stringify(computeBaseline(report), null, 2)}\n`;
}
