import { readFileSync } from "node:fs";
import path from "node:path";

const rawArg = process.argv[2];
if (!rawArg) {
  console.error("Usage: bun run scripts/extract-release-notes.ts <tag-or-version>");
  process.exit(1);
}

const version = rawArg.replace(/^v/, "");
const upgradePath = path.resolve(import.meta.dir, "../packages/laravel-ts/docs/upgrade.md");
const content = readFileSync(upgradePath, "utf8");

const heading = `## v${version}`;
const startIdx = content.indexOf(heading);
if (startIdx === -1) {
  console.log(`# Laravel for TypeScript v${version}\n\nSee [upgrade.md](packages/laravel-ts/docs/upgrade.md) for details.`);
  process.exit(0);
}

const afterHeading = content.slice(startIdx + heading.length);
const nextSectionOffset = afterHeading.search(/\n---\s*\n## v|\n## v/);
const sectionBody =
  nextSectionOffset === -1 ? afterHeading.trim() : afterHeading.slice(0, nextSectionOffset).trim();

console.log(`# Laravel for TypeScript v${version}\n\n${sectionBody}`);
