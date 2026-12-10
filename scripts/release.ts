import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

interface PackageManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  repository?: unknown;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
}

interface PackageNode {
  dir: string;
  dirPath: string;
  manifestPath: string;
  manifest: PackageManifest;
}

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

function loadPackages(): Map<string, PackageNode> {
  const map = new Map<string, PackageNode>();
  for (const dir of readdirSync(PACKAGES_DIR).sort()) {
    const dirPath = path.join(PACKAGES_DIR, dir);
    const manifestPath = path.join(dirPath, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
    map.set(manifest.name, { dir, dirPath, manifestPath, manifest });
  }
  return map;
}

function topologicalOrder(packages: Map<string, PackageNode>): PackageNode[] {
  const remaining = new Map<string, Set<string>>();
  for (const [name, node] of packages) {
    const internalDeps = new Set<string>();
    for (const depName of Object.keys(node.manifest.dependencies ?? {})) {
      if (packages.has(depName)) {
        internalDeps.add(depName);
      }
    }
    remaining.set(name, internalDeps);
  }

  const ordered: PackageNode[] = [];
  const resolved = new Set<string>();

  while (remaining.size > 0) {
    const ready = [...remaining.entries()]
      .filter(([, deps]) => [...deps].every((d) => resolved.has(d)))
      .map(([name]) => name)
      .sort();

    if (ready.length === 0) {
      throw new Error(`Circular internal package dependency detected among: ${[...remaining.keys()].join(", ")}`);
    }

    for (const name of ready) {
      resolved.add(name);
      ordered.push(packages.get(name)!);
      remaining.delete(name);
    }
  }

  return ordered;
}

function runSync(cmd: string[], cwd = ROOT): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

// Only the first release of a minor line (X.Y.0) needs an upgrade-guide section. Patch releases
// and prereleases of that line (0.3.1, 0.4.0-beta.1) never require application migrations.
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
  const res = runSync(["npm", "view", `${name}@${version}`, "version"]);
  return res.exitCode === 0 && res.stdout.trim() === version;
}

/** Packs a package with `bun pm pack` (which rewrites "workspace:*" to the release version) and checks the result. */
function packPackage(node: PackageNode, version: string, outDir: string): string {
  const pack = runSync(["bun", "pm", "pack", "--destination", outDir], node.dirPath);
  if (pack.exitCode !== 0) {
    throw new Error(`Packing ${node.manifest.name} failed:\n${pack.stderr || pack.stdout}`);
  }
  const tarball = path.join(outDir, `${node.manifest.name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`);
  if (!existsSync(tarball)) {
    throw new Error(`Expected tarball ${tarball} after packing ${node.manifest.name}.`);
  }
  const extracted = runSync(["tar", "-xzOf", tarball, "package/package.json"]);
  if (extracted.exitCode !== 0) {
    throw new Error(`Cannot read package.json from ${tarball}:\n${extracted.stderr}`);
  }
  const packed = JSON.parse(extracted.stdout) as PackageManifest;
  if (packed.version !== version) {
    throw new Error(`${node.manifest.name}: tarball version is ${packed.version}, expected ${version}.`);
  }
  for (const [dep, range] of Object.entries(packed.dependencies ?? {})) {
    if (range.startsWith("workspace:")) {
      throw new Error(`${node.manifest.name}: tarball still depends on ${dep}@${range}.`);
    }
  }
  return tarball;
}

function publishAll(order: readonly PackageNode[], version: string, dryRun: boolean): void {
  const outDir = mkdtempSync(path.join(tmpdir(), "laravel-ts-release-"));
  try {
    for (let i = 0; i < order.length; i++) {
      const node = order[i]!;
      const label = `[${i + 1}/${order.length}]`;
      const tarball = packPackage(node, version, outDir);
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
      const pub = runSync(args);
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

  const packages = loadPackages();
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
    const status = runSync(["git", "status", "--porcelain"]);
    if (status.exitCode !== 0) {
      throw new Error("Not a git repository; pass --skip-git to run without git checks.");
    }
    if (status.stdout.trim().length > 0) {
      throw new Error("Working tree is not clean. Commit or stash changes before releasing.");
    }
  }

  if (!skipVerify && !dryRun) {
    for (const cmd of [["bun", "run", "typecheck"], ["bun", "test"], ["bun", "run", "test:node"]]) {
      const res = runSync(cmd);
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
    const postEditStatus = runSync(["git", "status", "--porcelain"]);
    if (postEditStatus.stdout.trim().length > 0) {
      const message = `Update version to v${version}`;
      const commitRes = runSync(["git", "commit", "--all", "--message", message]);
      if (commitRes.exitCode !== 0) {
        throw new Error(`Failed to commit release:\n${commitRes.stderr || commitRes.stdout}`);
      }
      console.log(`Committed "${message}".`);
    }
    if (shouldTag) {
      const tagRes = runSync(["git", "tag", "-a", `v${version}`, "-m", `v${version}`]);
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
