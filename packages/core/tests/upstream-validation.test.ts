/**
 * Conformance of laravel-ts's validation with the behaviour fixtures that Laravel's official Rust and Go
 * frameworks ship (copied verbatim into tests/fixtures/upstream/ by scripts/sync-upstream-fixtures.ts).
 *
 * The test is a ratchet. Every upstream case is evaluated and is exactly one of: passing, a policy override,
 * unmappable, or a known gap. It fails when
 *   (a) a case that is not listed as override/gap/unmappable fails, or
 *   (b) a listed case now passes (so the lists shrink as gaps are fixed), or
 *   (c) the committed artefacts or the baseline no longer match the live results.
 * Run `bun run conformance:validation` for the counts and `--write` to regenerate the artefacts.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { Decimal, rules, trimAndConvertEmptyToNull, validateWithStandardSchema, ValidationError } from "../src";
import { UPSTREAM_DIR } from "./support/upstream-cases";
import {
  baselineJson,
  buildResults,
  computeBaseline,
  knownGapsJson,
  policyOverridesJson,
  policyOverridesMarkdown,
  type Baseline,
} from "./support/upstream-report";

const read = (name: string) => readFileSync(join(UPSTREAM_DIR, name), "utf8");
const report = await buildResults();
const byId = new Map(report.results.map((result) => [result.case.id, result]));

interface ListedGroup {
  group: string;
  cases: string[];
  kind?: string;
}
const listed = new Map<string, { list: "gap" | "override" | "unmappable"; group: string }>();
for (const group of (JSON.parse(read("known-gaps.json")) as { groups: ListedGroup[] }).groups) {
  for (const id of group.cases) listed.set(id, { list: "gap", group: group.group });
}
for (const group of (JSON.parse(read("policy-overrides.json")) as { groups: ListedGroup[] }).groups) {
  for (const id of group.cases) listed.set(id, { list: group.kind === "unmappable" ? "unmappable" : "override", group: group.group });
}
const baseline = JSON.parse(read("baseline.json")) as Baseline;

function describeCase(id: string): string {
  const result = byId.get(id);
  if (!result) return id;
  const reason = result.outcome.status === "fail" ? ` — ${result.outcome.reason}` : "";
  return `${id} (${result.case.family}/${result.case.rule} ${JSON.stringify(result.case.raw.input)})${reason}`;
}

describe("Upstream validation conformance (laravel/rust-framework + laravel/go-framework fixtures)", () => {
  test("fixture copies are byte-identical to the synced upstream files", () => {
    const manifest = JSON.parse(read("SOURCE.json")) as {
      sources: Record<string, { sha: string }>;
      files: Array<{ destination: string; sha256: string; bytes: number }>;
    };
    expect(Object.keys(manifest.sources).sort()).toEqual(["go", "rust"]);
    expect(manifest.files.length).toBeGreaterThan(20);
    for (const file of manifest.files) {
      const bytes = readFileSync(join(UPSTREAM_DIR, file.destination.replace(/^.*upstream\//, "")));
      expect(bytes.length).toBe(file.bytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
    }
  });

  test("every non-passing case is classified by a rule, not left unclassified", () => {
    const unclassified = report.results.filter((result) => result.classification?.class === "unclassified");
    expect(unclassified.map((result) => describeCase(result.case.id))).toEqual([]);
  });

  test("(a) no case outside the override/gap/unmappable lists fails", () => {
    const unlisted = report.results.filter((result) => result.classification && !listed.has(result.case.id));
    expect(unlisted.map((result) => describeCase(result.case.id)).slice(0, 25)).toEqual([]);
  });

  test("(b) no listed case passes: a gap that now passes must be removed from the list", () => {
    const nowPassing = [...listed.entries()].filter(([id]) => byId.get(id)?.classification === undefined && byId.has(id));
    expect(nowPassing.map(([id, entry]) => `${entry.list} ${entry.group}: ${describeCase(id)}`).slice(0, 25)).toEqual([]);
  });

  test("listed ids exist in the fixtures and sit in the group the classification gives them", () => {
    const stale = [...listed.keys()].filter((id) => !byId.has(id));
    expect(stale.slice(0, 25)).toEqual([]);
    const moved = [...listed.entries()].filter(([id, entry]) => {
      const live = byId.get(id)?.classification;
      return live !== undefined && live.group !== entry.group;
    });
    expect(moved.map(([id, entry]) => `${id}: listed ${entry.group}, now ${byId.get(id)!.classification!.group}`).slice(0, 25)).toEqual([]);
  });

  test("ratchet: passing never falls below the committed baseline", () => {
    const current = computeBaseline(report);
    expect(current.passing).toBeGreaterThanOrEqual(baseline.passing);
    expect(current.passing + current.policyOverrides + current.unmappable + current.knownGaps).toBe(current.distinctCases);
  });

  test("baseline, known-gaps, policy-overrides and POLICY-OVERRIDES.md are up to date", () => {
    expect(read("baseline.json")).toBe(baselineJson(report));
    expect(read("known-gaps.json")).toBe(knownGapsJson(report));
    expect(read("policy-overrides.json")).toBe(policyOverridesJson(report));
    expect(read("POLICY-OVERRIDES.md")).toBe(policyOverridesMarkdown(report));
  });

  test("the headline counts are consistent with the fixture files", () => {
    expect(baseline.totalCases).toBe(report.fixtures.totalCases);
    expect(baseline.distinctCases).toBe(report.fixtures.cases.length);
    expect(baseline.totalCases - baseline.duplicateCases).toBe(baseline.distinctCases);
    const perFileTotal = Object.values(baseline.files).reduce((sum, file) => sum + file.cases, 0);
    expect(perFileTotal).toBe(baseline.totalCases);
  });
});

/**
 * laravel-ts equivalents of two go-framework fixes. Both guard against validation reading a different
 * value than the one the schema produced; Zod hands each refinement the value at its own position in the
 * pipeline, so the behaviour holds by construction. These tests keep it that way.
 */
describe("go-framework ec116631 and 1b753c80, rust-framework 340dab7d hold for Zod schemas", () => {
  test("ec116631: text rules read the transformed string, not the raw input", async () => {
    const schema = z.object({
      code: z
        .string()
        .transform((value) => value.trim())
        .pipe(rules.requiredString({ min: 3, field: "code" })),
    });
    // The raw input is four characters long; only the trimmed value is checked.
    await expect(validateWithStandardSchema(schema, { code: " ab " })).rejects.toBeInstanceOf(ValidationError);
    expect(await validateWithStandardSchema(schema, { code: " abc " })).toEqual({ code: "abc" });
  });

  test("1b753c80: an object refinement sees each list item's parsed value at its own index", async () => {
    const seen: unknown[] = [];
    const schema = z
      .object({
        lines: z.array(z.object({ quantity: rules.decimal(2, "quantity"), sku: z.string() })),
      })
      .superRefine((data) => {
        for (const line of data.lines) seen.push(line.quantity);
      });
    // Two items with two fields each: the case where the Go lookup missed (item field count == list length).
    const parsed = await validateWithStandardSchema(schema, {
      lines: [
        { quantity: "1.50", sku: "a" },
        { quantity: "2.00", sku: "b" },
      ],
    });
    expect(parsed.lines.map((line: { quantity: Decimal }) => line.quantity.toString())).toEqual(["1.50", "2.00"]);
    expect(seen.every((value) => value instanceof Decimal)).toBe(true);

    const error = await validateWithStandardSchema(schema, {
      lines: [
        { quantity: "1.50", sku: "a" },
        { quantity: "2.001", sku: "b" },
      ],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ValidationError);
    expect(Object.keys((error as ValidationError).errors)).toEqual(["lines.1.quantity"]);
  });

  test("rust-framework 340dab7d: input normalization also walks a top-level list body", () => {
    expect(trimAndConvertEmptyToNull(["  a ", "", { name: " x ", note: "   " }, ["  "]])).toEqual([
      "a",
      null,
      { name: "x", note: null },
      [null],
    ]);
  });
});
