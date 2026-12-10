/**
 * Upstream validation conformance counts and ratchet.
 *
 *   bun run conformance:validation            print the counts; exit 1 if passing < baseline.json
 *   bun run conformance:validation --write    re-evaluate and rewrite baseline.json, known-gaps.json,
 *                                             policy-overrides.json and POLICY-OVERRIDES.md
 *   bun run conformance:validation --explain <case id>
 *
 * `--write` refuses to lower the passing count (pass --allow-regression to override) and refuses to
 * classify a failing case that no classification rule claims: that needs a human decision in
 * packages/core/tests/support/upstream-classification.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { UPSTREAM_DIR } from "../packages/core/tests/support/upstream-cases";
import {
  baselineJson,
  buildResults,
  computeBaseline,
  knownGapsJson,
  policyOverridesJson,
  policyOverridesMarkdown,
  type Baseline,
} from "../packages/core/tests/support/upstream-report";

const args = process.argv.slice(2);
const report = await buildResults();

const explainIndex = args.indexOf("--explain");
if (explainIndex !== -1) {
  const id = args[explainIndex + 1];
  const result = report.results.find((entry) => entry.case.id === id);
  if (!result) {
    console.error(`No case ${id}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ id, sources: result.case.sources, case: result.case.raw, outcome: result.outcome, classification: result.classification }, null, 2));
  process.exit(0);
}

const unclassified = report.results.filter((entry) => entry.classification?.class === "unclassified");
if (unclassified.length > 0) {
  const passing = report.results.filter((entry) => entry.classification === undefined).length;
  try {
    const before = (JSON.parse(readFileSync(join(UPSTREAM_DIR, "baseline.json"), "utf8")) as Baseline).passing;
    if (passing < before) console.error(`Ratchet failed: passing fell from ${before} (baseline) to ${passing}.`);
  } catch {
    // no baseline yet
  }
  console.error(`${unclassified.length} failing case(s) match no classification rule:`);
  for (const entry of unclassified.slice(0, 25)) {
    const reason = entry.outcome.status === "fail" ? entry.outcome.reason : "";
    console.error(`  ${entry.case.id}  ${entry.case.family}/${entry.case.rule}  ${reason}`);
  }
  console.error("Decide whether each is a policy override or a known gap, or fix laravel-ts, then re-run.");
  process.exit(1);
}

const current = computeBaseline(report);
const baselinePath = join(UPSTREAM_DIR, "baseline.json");
let committed: Baseline | undefined;
try {
  committed = JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline;
} catch {
  committed = undefined;
}

const pct = (part: number, whole: number) => `${((part / whole) * 100).toFixed(1)}%`;
console.log(`Upstream validation conformance`);
for (const [id, source] of Object.entries(current.upstream)) console.log(`  ${id.padEnd(5)} ${source.repo}@${source.sha.slice(0, 12)}`);
console.log(`  cases in fixture files : ${current.totalCases} (${current.duplicateCases} repeat an identical case)`);
console.log(`  distinct cases         : ${current.distinctCases}`);
console.log(`  passing                : ${current.passing} (${pct(current.passing, current.distinctCases)})`);
console.log(`  policy overrides       : ${current.policyOverrides}`);
console.log(`  unmappable             : ${current.unmappable}`);
console.log(`  known gaps             : ${current.knownGaps}`);
console.log("");
console.log("  family".padEnd(22) + "distinct".padStart(9) + "passing".padStart(9) + "override".padStart(10) + "unmappable".padStart(12) + "gaps".padStart(7));
for (const [family, counts] of Object.entries(current.families).sort(([a], [b]) => a.localeCompare(b))) {
  console.log(
    `  ${family}`.padEnd(22) +
      String(counts.distinct).padStart(9) +
      String(counts.passing).padStart(9) +
      String(counts.policyOverrides).padStart(10) +
      String(counts.unmappable).padStart(12) +
      String(counts.knownGaps).padStart(7),
  );
}

if (args.includes("--write")) {
  if (committed && current.passing < committed.passing && !args.includes("--allow-regression")) {
    console.error(`\nRefusing to write: passing fell from ${committed.passing} to ${current.passing}.`);
    process.exit(1);
  }
  const root = resolve(UPSTREAM_DIR);
  writeFileSync(join(root, "baseline.json"), baselineJson(report));
  writeFileSync(join(root, "known-gaps.json"), knownGapsJson(report));
  writeFileSync(join(root, "policy-overrides.json"), policyOverridesJson(report));
  writeFileSync(join(root, "POLICY-OVERRIDES.md"), policyOverridesMarkdown(report));
  console.log(`\nWrote baseline.json, known-gaps.json, policy-overrides.json and POLICY-OVERRIDES.md (passing ${current.passing}).`);
  process.exit(0);
}

if (!committed) {
  console.error("\nNo baseline.json yet: run with --write.");
  process.exit(1);
}
if (current.passing < committed.passing) {
  console.error(`\nRatchet failed: passing fell from ${committed.passing} (baseline) to ${current.passing}.`);
  process.exit(1);
}
if (current.passing > committed.passing) {
  console.log(`\nPassing rose from ${committed.passing} to ${current.passing}: run with --write to raise the baseline.`);
} else {
  console.log(`\nRatchet OK: passing ${current.passing} >= baseline ${committed.passing}.`);
}
