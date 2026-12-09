import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

const ROOT = path.resolve(import.meta.dir, "..");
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

function assertUpgradeSection(version: string): void {
  const baseVersion = version.split("-")[0]!;
  const content = readFileSync(UPGRADE_MD, "utf8");
  const hasExact = content.includes(`## v${version}`);
  const hasBase = content.includes(`## v${baseVersion}`);
  if (!hasExact && !hasBase) {
    throw new Error(`Missing "## v${version}" section in ${path.relative(ROOT, UPGRADE_MD)}.`);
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

function setVersion(nodes: readonly PackageNode[], version: string): void {
  for (const node of nodes) {
    node.manifest.version = version;
    writeFileSync(node.manifestPath, `${JSON.stringify(node.manifest, null, 2)}\n`);
  }
  if (existsSync(DOCS_INDEX_MD)) {
    const doc = readFileSync(DOCS_INDEX_MD, "utf8");
    const updated = doc.replace(
      /^# Laravel TypeScript Documentation \(`v[^`]+`\)/m,
      `# Laravel TypeScript Documentation (\`v${version}\`)`,
    );
    if (updated !== doc) {
      writeFileSync(DOCS_INDEX_MD, updated);
    }
  }
}

function isPublishedOnNpm(name: string, version: string): boolean {
  const res = runSync(["npm", "view", `${name}@${version}`, "version"]);
  return res.exitCode === 0 && res.stdout.trim() === version;
}

async function main() {
  const args = process.argv.slice(2);
  const version = args.find((a) => !a.startsWith("-"));
  const dryRun = args.includes("--dry-run");
  const shouldPublish = args.includes("--publish");
  const shouldTag = args.includes("--tag");
  const skipGit = args.includes("--skip-git");

  if (!version || !SEMVER_RE.test(version)) {
    console.error("Usage: bun run scripts/release.ts <version> [--dry-run] [--publish] [--tag] [--skip-git]");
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

  if (dryRun) {
    console.log("\nDry-run checks passed (upgrade guide, metadata, and DAG order valid).");
    return;
  }

  if (!skipGit) {
    const status = runSync(["git", "status", "--porcelain"]);
    if (status.exitCode !== 0) {
      throw new Error("Not a git repository; pass --skip-git to run without git checks.");
    }
    if (status.stdout.trim().length > 0) {
      throw new Error("Working tree is not clean. Commit or stash changes before releasing.");
    }
  }

  setVersion(order, version);

  const checkType = runSync(["bun", "run", "typecheck"]);
  if (checkType.exitCode !== 0) {
    throw new Error(`Typecheck failed:\n${checkType.stderr || checkType.stdout}`);
  }
  const checkTest = runSync(["bun", "test"]);
  if (checkTest.exitCode !== 0) {
    throw new Error(`Tests failed:\n${checkTest.stderr || checkTest.stdout}`);
  }

  if (!skipGit) {
    const postEditStatus = runSync(["git", "status", "--porcelain"]);
    if (postEditStatus.stdout.trim().length > 0) {
      const commitRes = runSync(["git", "commit", "--all", "--message", `Release ${version}`]);
      if (commitRes.exitCode !== 0) {
        throw new Error(`Failed to commit release:\n${commitRes.stderr || commitRes.stdout}`);
      }
      console.log(`Committed "Release ${version}".`);
    }
    if (shouldTag) {
      const tagRes = runSync(["git", "tag", "-a", `v${version}`, "-m", `Release v${version}`]);
      if (tagRes.exitCode !== 0) {
        throw new Error(`Failed to create tag v${version}:\n${tagRes.stderr || tagRes.stdout}`);
      }
      console.log(`Created tag v${version}. Push branch and tag with: git push origin 0.x && git push origin v${version}`);
    }
  }

  if (shouldPublish) {
    for (let i = 0; i < order.length; i++) {
      const node = order[i]!;
      const label = `[${i + 1}/${order.length}]`;
      if (isPublishedOnNpm(node.manifest.name, version)) {
        console.log(`${label} ${node.manifest.name}@${version} is already published on npm — skipping.`);
        continue;
      }
      console.log(`${label} Publishing ${node.manifest.name}@${version}...`);
      const pub = runSync(["bun", "publish", "--access", "public"], node.dirPath);
      const output = `${pub.stdout}\n${pub.stderr}`;
      if (pub.exitCode !== 0) {
        if (/previously published|already exists/i.test(output)) {
          console.log(`${label} ${node.manifest.name}@${version} already exists on npm — skipping.`);
          continue;
        }
        throw new Error(`Publishing ${node.manifest.name}@${version} failed:\n${output}`);
      }
    }
    console.log(`\nAll ${order.length} packages published cleanly at ${version}.`);
  }
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
