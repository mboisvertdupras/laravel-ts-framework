import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPackages, packAll, runSync, topologicalOrder, type PackageNode } from "./packages";

const USAGE = [
  "Usage: bun run scripts/release.ts <version> [options]",
  "",
  "  --dry-run       Change nothing public: validate, set versions, and (with --publish) pack and",
  "                  run `npm publish --dry-run` on every tarball. Version edits are reverted afterwards.",
  "  --publish       Pack every package and publish it to npm in dependency order (skips versions already on npm).",
  "  --tag           Create the annotated tag v<version> after committing (never pushed by this script).",
  "  --skip-git      Do not check for a clean tree and do not commit or tag.",
  "  --skip-verify   Do not run typecheck, bun test and the Node smoke test first.",
  "  --root <dir>    Release the workspace in <dir> instead of this checkout (used to publish an existing tag).",
].join("\n");

const rootFlag = process.argv.indexOf("--root");
const ROOT = rootFlag === -1 ? path.resolve(import.meta.dir, "..") : path.resolve(process.argv[rootFlag + 1] ?? ".");
const PACKAGES_DIR = path.join(ROOT, "packages");
const UPGRADE_MD = path.join(PACKAGES_DIR, "laravel-ts/docs/upgrade.md");
const DOCS_INDEX_MD = path.join(PACKAGES_DIR, "laravel-ts/docs/documentation.md");
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const run = (cmd: string[], cwd = ROOT) => runSync(cmd, cwd);

// Releases of a minor line (X.Y.*, e.g. 0.3.1 or 0.4.0-beta.1) need the `## vX.Y.0` section of that line
// in the upgrade guide. Patch sections (`## v0.3.1`) are optional and sit above it.
function assertUpgradeSection(version: string): void {
  const [major, minor] = version.split("-")[0]!.split(".");
  const heading = `## v${major}.${minor}.0`;
  const content = readFileSync(UPGRADE_MD, "utf8");
  if (!content.split("\n").some((line) => line.trim() === heading)) {
    throw new Error(`Missing "${heading}" section in ${path.relative(ROOT, UPGRADE_MD)}.`);
  }
}

function validateMetadata(nodes: readonly PackageNode[]): void {
  for (const node of nodes) {
    if (node.manifest.private) continue;
    // packages/laravel-ts is the umbrella; every other directory publishes as @tamarak/laravel-ts-<dir>.
    const expectedName = node.dir === "laravel-ts" ? "@tamarak/laravel-ts" : `@tamarak/laravel-ts-${node.dir}`;
    if (node.manifest.name !== expectedName) {
      throw new Error(`packages/${node.dir}: expected package name "${expectedName}", found "${node.manifest.name}"`);
    }
    // npm provenance requires repository.url to match the repository that runs the release workflow.
    const repoUrl = (node.manifest.repository as { url?: string } | undefined)?.url ?? "";
    if (!repoUrl.includes("github.com/mboisvertdupras/laravel-ts-framework")) {
      throw new Error(`${node.manifest.name}: repository.url must point at mboisvertdupras/laravel-ts-framework, found "${repoUrl}"`);
    }
    if (node.manifest.license !== "MIT") {
      throw new Error(`${node.manifest.name}: expected license "MIT", found "${node.manifest.license ?? ""}"`);
    }
    if (node.manifest.publishConfig?.access !== "public") {
      throw new Error(`${node.manifest.name}: expected publishConfig.access === "public"`);
    }
    if (!node.manifest.repository) {
      throw new Error(`${node.manifest.name}: missing repository metadata`);
    }
  }
}

/** Sets every package version (and the docs index heading). Returns the original file contents. */
function setVersion(nodes: readonly PackageNode[], version: string): Map<string, string> {
  const originals = new Map<string, string>();
  const write = (file: string, content: string) => {
    const current = readFileSync(file, "utf8");
    if (current === content) return;
    originals.set(file, current);
    writeFileSync(file, content);
  };
  for (const node of nodes) {
    node.manifest.version = version;
    write(node.manifestPath, `${JSON.stringify(node.manifest, null, 2)}\n`);
  }
  if (existsSync(DOCS_INDEX_MD)) {
    const doc = readFileSync(DOCS_INDEX_MD, "utf8");
    write(
      DOCS_INDEX_MD,
      doc.replace(
        /^# Laravel TypeScript Documentation \(`v[^`]+`\)/m,
        `# Laravel TypeScript Documentation (\`v${version}\`)`,
      ),
    );
  }
  return originals;
}

function isPublishedOnNpm(name: string, version: string): boolean {
  const res = run(["npm", "view", `${name}@${version}`, "version"]);
  return res.exitCode === 0 && res.stdout.trim() === version;
}

/** Builds and packs every package first, so a broken build stops the release before anything is published. */
function publishAll(order: readonly PackageNode[], version: string, dryRun: boolean): void {
  const outDir = mkdtempSync(path.join(tmpdir(), "laravel-ts-release-"));
  try {
    console.log(`Building and packing ${order.length} packages...`);
    const tarballs = packAll(order, version, outDir, ROOT);
    for (let i = 0; i < order.length; i++) {
      const node = order[i]!;
      const label = `[${i + 1}/${order.length}]`;
      const tarball = tarballs.get(node.manifest.name)!;
      if (!dryRun && isPublishedOnNpm(node.manifest.name, version)) {
        console.log(`${label} ${node.manifest.name}@${version} is already published on npm — skipping.`);
        continue;
      }
      const args = ["npm", "publish", tarball, "--access", "public"];
      // Prereleases must not take over the "latest" dist-tag.
      if (version.includes("-")) args.push("--tag", "next");
      // Trusted publishing (OIDC) attaches provenance by itself; the flag also covers the NPM_TOKEN fallback.
      if (!dryRun && process.env.GITHUB_ACTIONS === "true") args.push("--provenance");
      if (dryRun) args.push("--dry-run");
      console.log(`${label} ${dryRun ? "Dry-run publishing" : "Publishing"} ${node.manifest.name}@${version}...`);
      const pub = run(args);
      if (pub.exitCode !== 0) {
        throw new Error(`Publishing ${node.manifest.name}@${version} failed:\n${pub.stdout}\n${pub.stderr}`);
      }
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const version = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--root");
  const dryRun = args.includes("--dry-run");
  const shouldPublish = args.includes("--publish");
  const shouldTag = args.includes("--tag");
  const skipGit = args.includes("--skip-git");
  const skipVerify = args.includes("--skip-verify");

  if (!version || !SEMVER_RE.test(version)) {
    console.error(USAGE);
    process.exit(1);
  }

  const packages = loadPackages(PACKAGES_DIR);
  const order = topologicalOrder(packages);
  validateMetadata(order);
  assertUpgradeSection(version);

  console.log(`Topological publish order (${order.length} packages) for v${version}:`);
  order.forEach((node, idx) => {
    console.log(`  ${String(idx + 1).padStart(2, " ")}. ${node.manifest.name} (${node.manifest.version} -> ${version})`);
  });

  if (dryRun && !shouldPublish) {
    console.log("\nDry-run checks passed (upgrade guide, metadata, and DAG order valid).");
    return;
  }

  if (!skipGit && !dryRun) {
    const status = run(["git", "status", "--porcelain"]);
    if (status.exitCode !== 0) {
      throw new Error("Not a git repository; pass --skip-git to run without git checks.");
    }
    if (status.stdout.trim().length > 0) {
      throw new Error("Working tree is not clean. Commit or stash changes before releasing.");
    }
  }

  if (!skipVerify && !dryRun) {
    for (const cmd of [["bun", "run", "typecheck"], ["bun", "test"], ["bun", "run", "test:node"]]) {
      const res = run(cmd);
      if (res.exitCode !== 0) {
        throw new Error(`\`${cmd.join(" ")}\` failed:\n${res.stderr || res.stdout}`);
      }
    }
  }

  const originals = setVersion(order, version);

  if (dryRun) {
    // Nothing is committed, tagged, or published; the version edits only exist to pack the tarballs.
    try {
      publishAll(order, version, true);
    } finally {
      for (const [file, content] of originals) writeFileSync(file, content);
    }
    console.log(`\nDry-run complete: all ${order.length} packages packed and passed \`npm publish --dry-run\`.`);
    return;
  }

  if (!skipGit) {
    const postEditStatus = run(["git", "status", "--porcelain"]);
    if (postEditStatus.stdout.trim().length > 0) {
      const message = `Update version to v${version}`;
      const commitRes = run(["git", "commit", "--all", "--message", message]);
      if (commitRes.exitCode !== 0) {
        throw new Error(`Failed to commit release:\n${commitRes.stderr || commitRes.stdout}`);
      }
      console.log(`Committed "${message}".`);
    }
    if (shouldTag) {
      const tagRes = run(["git", "tag", "-a", `v${version}`, "-m", `v${version}`]);
      if (tagRes.exitCode !== 0) {
        throw new Error(`Failed to create tag v${version}:\n${tagRes.stderr || tagRes.stdout}`);
      }
      console.log(`Created tag v${version}. Push the branch and tag with: git push origin <branch> v${version}`);
    }
  }

  if (shouldPublish) {
    publishAll(order, version, false);
    console.log(`\nAll ${order.length} packages published at ${version}.`);
  }
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
